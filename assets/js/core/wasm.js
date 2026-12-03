/**
 * WebAssembly engine loader.
 *
 * The Rust engine is the only source of optimization numbers, so this module
 * treats loading as a first-class state machine rather than an implicit
 * import: the UI can show progress, surface a real failure reason and retry
 * without a full page reload.
 *
 * States: `idle` → `loading` → `ready` | `error`.
 */

// Resolved against this file (`assets/js/core/wasm.js`) → `assets/wasm/…`.
const MODULE_URL = '../../wasm/optimus_engine.js';

let mod = null;
let state = 'idle';
let lastError = null;
let pending = null;
const listeners = new Set();

function setState(next, error = null) {
  state = next;
  lastError = error;
  for (const fn of Array.from(listeners)) {
    try {
      fn({ state, error });
    } catch (err) {
      console.error('[OPTIMUS] listener status mesin gagal', err);
    }
  }
}

/** Subscribes to engine state changes. Returns an unsubscribe function. */
export function onEngineState(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function engineState() {
  return state;
}

export function engineError() {
  return lastError;
}

/**
 * Loads (or returns the already loaded) engine.
 *
 * Concurrent callers share one in-flight promise so a double click cannot
 * start two initialisations.
 *
 * @returns {Promise<object>} the wasm-bindgen export object
 */
export async function loadEngine() {
  if (state === 'ready' && mod) return mod;
  if (pending) return pending;

  setState('loading');
  pending = (async () => {
    try {
      const url = new URL(MODULE_URL, import.meta.url).href;
      const imported = await import(/* @vite-ignore */ url);
      if (typeof imported.default !== 'function') {
        throw new Error('Modul WASM tidak mengekspor fungsi init().');
      }
      await imported.default();
      mod = imported;

      // A missing export means the glue and the binary are out of sync.
      for (const required of ['household_optimize', 'household_analyze', 'household_sensitivity', 'engine_info']) {
        if (typeof mod[required] !== 'function') {
          throw new Error(`Ekspor engine "${required}" tidak ditemukan pada bundel WASM.`);
        }
      }

      setState('ready');
      return mod;
    } catch (err) {
      const wrapped = normalise(err);
      setState('error', wrapped);
      throw wrapped;
    } finally {
      pending = null;
    }
  })();

  return pending;
}

/** Turns a raw loader failure into something a person can act on. */
function normalise(err) {
  const message = String(err && err.message ? err.message : err);
  if (/Failed to fetch|NetworkError|error loading dynamically imported module/i.test(message)) {
    return new Error(
      'Berkas optimus_engine.wasm tidak dapat dimuat. Sajikan aplikasi lewat HTTP '
      + '(bukan membuka index.html langsung dari disk) agar peramban boleh mengambil modul WebAssembly.',
    );
  }
  if (/WebAssembly|instantiate/i.test(message)) {
    return new Error(
      `Peramban gagal menginstansiasi WebAssembly. Detail: ${message}`,
    );
  }
  return err instanceof Error ? err : new Error(message);
}

/**
 * Returns the loaded engine, throwing a clear message when it is not ready.
 * Modules call this at the point of use so a missing engine is reported as an
 * application error instead of `undefined is not a function`.
 */
export function requireEngine() {
  if (state !== 'ready' || !mod) {
    throw new Error(
      'Mesin optimasi belum siap. Muat ulang halaman atau tekan "Coba lagi" pada panel status mesin.',
    );
  }
  return mod;
}

/**
 * Runs a solver entry point and decodes the structured envelope.
 *
 * `serde-wasm-bindgen` yields plain objects, so the result is returned as-is;
 * any thrown value is converted into an `error` envelope with the same shape
 * the UI already renders, keeping a single failure path.
 */
export function callSolver(name, payload, fallbackSolver) {
  const engine = requireEngine();
  if (typeof engine[name] !== 'function') {
    throw new Error(`Fungsi solver "${name}" tidak tersedia pada mesin ini.`);
  }
  try {
    const raw = engine[name](payload);
    return raw && typeof raw === 'object' ? raw : JSON.parse(raw);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return {
      schema: 'optimus.solve.v1',
      solver: fallbackSolver || name,
      status: 'error',
      feasible: false,
      optimal: false,
      objective: null,
      sense: 'minimize',
      message: 'Mesin mengalami kegagalan internal.',
      explanation:
        'Rust engine melempar pengecualian saat menghitung. Ini bug pada mesin, '
        + 'bukan pada data Anda. Salin detail berikut saat melaporkannya.',
      algorithm: {
        id: 'none',
        name: 'Tidak ada',
        description: 'Solver berhenti sebelum selesai.',
        complexity: '-',
        guarantees: '-',
      },
      stats: { time_ms: 0, iterations: 0, explored: 0, input_size: 0, steps_recorded: 0, steps_total: 0 },
      steps: [],
      violations: [
        {
          code: 'ENGINE_CRASH',
          field: '',
          message,
          severity: 'error',
        },
      ],
      conflicts: [],
      solution: null,
    };
  }
}

/** Engine identity, cached after the first successful call. */
let cachedInfo = null;
export function engineInfo() {
  if (cachedInfo) return cachedInfo;
  const engine = requireEngine();
  cachedInfo = engine.engine_info();
  return cachedInfo;
}
