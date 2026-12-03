/**
 * Engine call helpers.
 *
 * Thin, typed wrappers around the WASM entry points. They validate the
 * envelope, convert engine-side failures into the same envelope shape the UI
 * already renders, and optionally persist the result so History and the
 * dashboard can read it back. No number shown to the user is produced here —
 * every figure comes from the Rust engine.
 */

import { callSolver, engineState } from './wasm.js';
import { buildInput, recordRun, session, getProfile } from './session.js';
import { todayISO } from './format.js';

/** Engine status values that represent a usable outcome. */
export const SUCCESS_STATUSES = new Set(['optimal', 'feasible']);

export function isSuccess(envelope) {
  return !!envelope && SUCCESS_STATUSES.has(envelope.status);
}

/**
 * Normalises anything thrown by the WASM boundary into an envelope-shaped
 * object so callers only ever branch on `status`.
 */
export function errorEnvelope(solver, err) {
  const message = err && err.message ? err.message : String(err);
  return {
    schema: 'optimus.solve.v1',
    solver,
    status: 'error',
    feasible: false,
    optimal: false,
    objective: null,
    sense: 'minimize',
    message: 'Perhitungan gagal dijalankan.',
    explanation: message,
    algorithm: {
      id: 'none',
      name: 'Tidak ada',
      description: 'Solver berhenti sebelum menghasilkan hasil.',
      complexity: '-',
      guarantees: '-',
    },
    stats: {
      time_ms: 0, iterations: 0, explored: 0,
      input_size: 0, steps_recorded: 0, steps_total: 0,
    },
    steps: [],
    violations: [{
      code: 'ENGINE_UNAVAILABLE',
      field: '',
      message,
      severity: 'error',
    }],
    conflicts: [],
    solution: null,
  };
}

/**
 * Runs the full household optimization pipeline.
 *
 * @param {{menu?: 'authored'|'auto'|object[], today?: string,
 *          recordSteps?: boolean, riskDays?: number,
 *          persist?: boolean, label?: string}} [opts]
 * @returns {Promise<object>} the engine envelope, never null
 */
export async function runOptimize(opts = {}) {
  const { persist = true, label = 'Optimasi', ...inputOpts } = opts;

  if (engineState() !== 'ready') {
    return errorEnvelope(
      'household_optimize',
      new Error('Mesin optimasi belum siap. Muat ulang halaman dan coba lagi.'),
    );
  }

  let input;
  try {
    input = buildInput({ today: todayISO(), ...inputOpts });
  } catch (err) {
    return errorEnvelope('household_optimize', err);
  }

  const envelope = callSolver('household_optimize', input, 'household_optimize');

  if (persist && getProfile()) {
    try {
      await recordRun({
        kind: 'optimize',
        label,
        status: envelope.status,
        message: envelope.message,
        objective: envelope.objective ?? null,
        menu_generated: !Array.isArray(input.menu) || input.menu.length === 0,
        input: {
          period_days: input.profile.period_days,
          budget_idr: input.profile.budget_idr,
          household_size: input.profile.household_size,
          inventory_rows: input.inventory.length,
          meals: input.meals.length,
          authored_menu: input.menu.length,
        },
        stats: envelope.stats,
        envelope,
      });
    } catch (err) {
      console.error('[OPTIMUS] hasil optimasi gagal disimpan', err);
    }
  }

  return envelope;
}

/**
 * Runs the inventory-only analysis (value, expiry priority, low stock).
 * @returns {Promise<object>} envelope with `solution` of type `HouseholdAnalysis`
 */
export async function runAnalyze(opts = {}) {
  if (engineState() !== 'ready') {
    return errorEnvelope(
      'household_analyze',
      new Error('Mesin optimasi belum siap. Muat ulang halaman dan coba lagi.'),
    );
  }

  let input;
  try {
    input = buildInput({ menu: 'auto', recordSteps: false, ...opts });
  } catch (err) {
    return errorEnvelope('household_analyze', err);
  }

  return callSolver('household_analyze', input, 'household_analyze');
}

/**
 * Runs a budget sensitivity sweep. Each point is a full optimizer run inside
 * Rust, so the browser never interpolates a result.
 * @param {number[]} [factors] budget multipliers relative to the active budget
 * @param {{menu?: 'authored'|'auto'|object[], today?: string}} [opts]
 * @returns {Promise<object>} envelope with `solution` of type `SensitivityReport`
 */
export async function runSensitivity(factors = [0.5, 0.75, 1, 1.25, 1.5], opts = {}) {
  if (engineState() !== 'ready') {
    return errorEnvelope(
      'household_sensitivity',
      new Error('Mesin optimasi belum siap. Muat ulang halaman dan coba lagi.'),
    );
  }

  let input;
  try {
    input = buildInput({ menu: 'auto', recordSteps: false, today: todayISO(), ...opts });
  } catch (err) {
    return errorEnvelope('household_sensitivity', err);
  }

  return callSolver(
    'household_sensitivity',
    { input, factors },
    'household_sensitivity',
  );
}

/**
 * Convenience: run the optimizer and return the solution, or null on failure.
 * @returns {Promise<{envelope: object, solution: object|null}>}
 */
export async function optimizeSolution(opts = {}) {
  const envelope = await runOptimize(opts);
  return { envelope, solution: envelope.solution || null };
}

/** Latest persisted run for the active profile, or null. */
export function lastRun() {
  return session.runs.find((r) => r.kind === 'optimize') || session.runs[0] || null;
}

/**
 * Builds a scenario payload without persisting it — used by the scenario
 * comparator so drafts never pollute History.
 * @param {Partial<import('./session.js').Profile>} profilePatch
 * @param {{menu?: 'authored'|'auto'|object[]}} [opts]
 */
export function buildScenarioInput(profilePatch = {}, opts = {}) {
  const profile = session.profile;
  if (!profile) throw new Error('Belum ada profil rumah tangga yang aktif.');

  const merged = { ...profile, ...profilePatch };
  const saved = session.profile;

  // buildInput reads the active profile; swap it briefly so the scenario sees
  // the patched values without touching storage.
  session.profile = merged;
  try {
    return buildInput({ today: todayISO(), recordSteps: false, ...opts });
  } finally {
    session.profile = saved;
  }
}

/**
 * Runs a scenario draft against the engine without saving anything.
 * @returns {Promise<object>} envelope
 */
export async function runScenario(profilePatch = {}, opts = {}) {
  if (engineState() !== 'ready') {
    return errorEnvelope(
      'household_optimize',
      new Error('Mesin optimasi belum siap. Muat ulang halaman dan coba lagi.'),
    );
  }
  try {
    const input = buildScenarioInput(profilePatch, opts);
    return callSolver('household_optimize', input, 'household_optimize');
  } catch (err) {
    return errorEnvelope('household_optimize', err);
  }
}

/**
 * Extracts the figures every result view needs, with safe defaults so a
 * failed run still renders a complete (empty) card instead of throwing.
 */
export function summarize(envelope) {
  const sol = envelope && envelope.solution;
  if (!sol) {
    return {
      hasSolution: false,
      budget: null,
      coverage: null,
      metrics: null,
      purchases: [],
      rejected: [],
      wasteRisk: [],
      remaining: [],
      requirements: [],
      menu: [],
      allocations: [],
      notes: [],
      planStats: null,
    };
  }
  return {
    hasSolution: true,
    budget: sol.budget,
    coverage: sol.coverage,
    metrics: sol.metrics,
    purchases: sol.purchases || [],
    rejected: sol.rejected || [],
    wasteRisk: sol.waste_risk || [],
    remaining: sol.remaining || [],
    requirements: sol.requirements || [],
    menu: sol.menu || [],
    allocations: sol.allocations || [],
    notes: sol.notes || [],
    lpLowerBound: sol.lp_lower_bound ?? null,
    integralityGap: sol.integrality_gap ?? 0,
    planGenerated: !!sol.plan_generated,
    planStats: sol.plan_stats || null,
    context: sol.context || null,
  };
}
