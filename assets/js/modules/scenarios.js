/**
 * Skenario — compare alternative household settings against the baseline.
 *
 * A scenario is a partial profile ("budget 400k instead of 500k") that can be
 * solved and compared without touching the active profile. Two rules shape
 * this module: scenarios never call `recordRun`, so experimenting here cannot
 * pollute History, and only the fields that actually differ from the profile
 * are written into `patch`, so "apply" changes nothing the user did not ask
 * for. Deltas are plain differences between two engine outputs, labelled
 * "vs basis" — no cost or coverage figure is ever invented in the browser.
 */

import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import {
  pageHead, card, badge, alert, emptyState, field, verdict,
  textInput, numberInput, statusBadge, kv,
} from '../ui/components.js';
import { notify, confirmDialog } from '../ui/overlay.js';
import {
  session, getProfile, saveScenario, removeScenario, updateProfile,
  SAMPLE_INGREDIENTS,
} from '../core/session.js';
import {
  runScenario, summarize, lastRun, isSuccess, errorEnvelope,
} from '../core/engine.js';
import { engineState } from '../core/wasm.js';
import { rupiah, pct, num } from '../core/format.js';
import { navigate } from '../core/router.js';
import { bus } from '../core/events.js';

export const route = 'scenarios';
export const title = 'Skenario';
export const iconName = 'scenarios';

/** Form draft; `null` while the form is closed. Reset by `cleanup()`. */
let draft = null;
let draftErrors = {};
/** Scenario being edited, or null when creating. */
let editingId = null;
let formOpen = false;
/** Scenarios with an engine call in flight. Cleared by `finally`, not by `cleanup()`. */
const runningIds = new Set();
/** Failed envelopes shown inline; never persisted as a result. */
const transient = new Map();
let unsubscribe = null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The route path currently in the address bar, without `#`, `/` or query. */
function currentPath() {
  return location.hash.replace(/^#\/?/, '').split('?')[0];
}

function rerender() {
  if (currentPath() === route) navigate(route, { replace: true });
}

/**
 * Focus helper. `navigate()` hands the view to the router, which appends it on
 * a microtask, so the target node does not exist yet when a click handler
 * returns — queueing the focus behind that append makes it reliable.
 */
function focusLater(fn) {
  queueMicrotask(fn);
}

function storageAlert() {
  return alert({
    tone: 'warn',
    title: 'Penyimpanan lokal tidak tersedia',
    body: 'Skenario hanya bertahan selama tab ini terbuka dan tidak dapat disimpan ke perangkat.',
  });
}

function engineAlert() {
  return alert({
    tone: 'warn',
    title: 'Mesin optimasi belum siap',
    body: 'Skenario tidak dapat dihitung sampai mesin Rust/WebAssembly selesai dimuat. Muat ulang halaman lalu coba lagi.',
  });
}

/** Display name for an ingredient id, falling back to the raw id. */
function ingredientName(id) {
  const stored = session.inventory.find((row) => row.ingredient_id === id);
  if (stored) return stored.name;
  const sample = SAMPLE_INGREDIENTS.find((row) => row.id === id);
  return sample ? sample.name : id;
}

/** Every ingredient id the household could reasonably include or exclude. */
function ingredientOptions() {
  const names = new Map();
  for (const row of SAMPLE_INGREDIENTS) names.set(row.id, row.name);
  for (const row of session.inventory) {
    if (!names.has(row.ingredient_id)) names.set(row.ingredient_id, row.name);
  }
  return Array.from(names, ([id, name]) => ({ id, name }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name), 'id'));
}

// ---------------------------------------------------------------------------
// Draft handling
// ---------------------------------------------------------------------------

const NUMERIC_KEYS = ['budget_idr', 'period_days', 'household_size', 'coverage_priority'];
const LIST_KEYS = ['exclusions', 'preferences'];

function blankDraft() {
  const p = getProfile();
  return {
    name: '',
    budget_idr: p ? String(p.budget_idr) : '',
    period_days: p ? String(p.period_days) : '',
    household_size: p ? String(p.household_size) : '',
    coverage_priority: p ? String(p.coverage_priority) : '',
    exclusions: p && Array.isArray(p.exclusions) ? p.exclusions.slice() : [],
    preferences: p && Array.isArray(p.preferences) ? p.preferences.slice() : [],
  };
}

/** Prefills the form from a saved scenario, keeping profile values for the rest. */
function draftFromScenario(scenario) {
  const next = blankDraft();
  const patch = scenario.patch || {};
  next.name = scenario.name || '';
  for (const key of NUMERIC_KEYS) {
    if (patch[key] !== undefined && patch[key] !== null) next[key] = String(patch[key]);
  }
  for (const key of LIST_KEYS) {
    if (Array.isArray(patch[key])) next[key] = patch[key].slice();
  }
  return next;
}

function parseNumber(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return null; // empty means "keep the profile value"
  const value = Number(text);
  return Number.isFinite(value) ? value : NaN;
}

/**
 * Builds the patch as the set of fields that differ from the active profile,
 * so applying a scenario changes only what the user actually changed.
 */
function buildPatch(d) {
  const p = getProfile();
  const patch = {};
  if (!p) return patch;

  for (const key of NUMERIC_KEYS) {
    const value = parseNumber(d[key]);
    if (value === null || Number.isNaN(value)) continue;
    if (value !== Number(p[key])) patch[key] = value;
  }
  for (const key of LIST_KEYS) {
    const current = Array.isArray(p[key]) ? p[key] : [];
    if (!sameList(d[key] || [], current)) patch[key] = (d[key] || []).slice();
  }
  return patch;
}

function sameList(a, b) {
  if (a.length !== b.length) return false;
  const sa = [...a].map(String).sort();
  const sb = [...b].map(String).sort();
  return sa.every((value, i) => value === sb[i]);
}

function sameValue(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    return sameList(a, b);
  }
  if (a === undefined || a === null) return b === undefined || b === null;
  if (b === undefined || b === null) return false;
  return String(a) === String(b);
}

function samePatch(a, b) {
  const left = a || {};
  const right = b || {};
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (!sameValue(left[key], right[key])) return false;
  }
  return true;
}

function validateDraft(d) {
  const errors = {};
  if (!String(d.name || '').trim()) errors.name = 'Nama wajib diisi.';

  const check = (key, { min, max }) => {
    const value = parseNumber(d[key]);
    if (value === null) return;
    if (Number.isNaN(value)) { errors[key] = 'Harus berupa angka.'; return; }
    if (min !== undefined && value < min) { errors[key] = `Minimal ${min}.`; return; }
    if (max !== undefined && value > max) { errors[key] = `Maksimal ${max}.`; return; }
  };

  check('budget_idr', { min: 0 });
  check('period_days', { min: 1, max: 365 });
  check('household_size', { min: 1 });
  check('coverage_priority', { min: 0 });
  return errors;
}

/** Clears one field's error in place so typing never rebuilds the form. */
function clearFieldError(event) {
  const wrap = event.target.closest ? event.target.closest('.field') : null;
  if (!wrap) return;
  wrap.classList.remove('is-invalid');
  const slot = wrap.querySelector('.field__error');
  if (slot) slot.textContent = '—';
}

function onDraftInput(key) {
  return (event) => {
    draft[key] = event.target.value;
    delete draftErrors[key];
    clearFieldError(event);
  };
}

// ---------------------------------------------------------------------------
// Baseline
// ---------------------------------------------------------------------------

/**
 * The reference figures: the latest stored optimization. Without a run there
 * is nothing honest to diff against, so this returns null rather than zeros.
 */
function baselineFigures() {
  const run = lastRun();
  const env = run && run.envelope ? run.envelope : null;
  if (!env) return null;
  const summary = summarize(env);
  if (!summary.hasSolution || !summary.budget || !summary.coverage) return null;
  return {
    planned: summary.budget.planned_cost_idr,
    covered: summary.coverage.covered_pct,
    status: env.status,
  };
}

/**
 * Difference against the baseline. `data-dir` follows the sign of the
 * difference (up / down / flat), and the text always states the real number,
 * so colour never carries meaning on its own.
 */
function deltaNode(value, base, format) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  if (base === null || base === undefined || !Number.isFinite(Number(base))) return null;

  const diff = Number(value) - Number(base);
  if (Math.abs(diff) < 1e-9) {
    return h('span.delta', { dataset: { dir: 'flat' } }, 'sama dengan basis');
  }
  return h('span.delta', {
    dataset: { dir: diff > 0 ? 'up' : 'down' },
  }, `${format(diff)} vs basis`);
}

function baselineCard(profile, base) {
  const exclusions = Array.isArray(profile.exclusions) ? profile.exclusions : [];
  const preferences = Array.isArray(profile.preferences) ? profile.preferences : [];

  return card({
    title: 'Rencana dasar (basis)',
    hint: 'Profil aktif dan hasil optimasi terakhir — semua selisih dihitung terhadap angka ini',
    body: [
      kv([
        ['Anggaran', rupiah(profile.budget_idr)],
        ['Periode', `${num(profile.period_days)} hari`],
        ['Jumlah anggota', `${num(profile.household_size)} orang`],
        ['Pantangan', exclusions.length ? exclusions.map(ingredientName).join(', ') : 'Tidak ada'],
        ['Pilihan', preferences.length ? preferences.map(ingredientName).join(', ') : 'Tidak ada'],
      ]),
      h('div.mt-3', {},
        kv([
          ['Belanja direncanakan dasar', base ? rupiah(base.planned) : '—'],
          ['Cakupan dasar', base ? pct(base.covered) : '—'],
        ])),
      base
        ? null
        : h('p.muted.tiny.mt-2', {},
            'Belum ada optimasi tersimpan. Jalankan optimasi di halaman Optimizer Anggaran agar selisih bisa dihitung.'),
    ],
  });
}

// ---------------------------------------------------------------------------
// Create / edit form
// ---------------------------------------------------------------------------

function numericField(key, label, hint, { min, max, step = '1' } = {}) {
  const input = numberInput({
    value: draft[key],
    min,
    max,
    step,
    name: key,
    attrs: { id: `scn-${key}` },
    on: { input: onDraftInput(key) },
  });
  return field({ label, hint, input, error: draftErrors[key] });
}

function chipToggle(kind, id, name) {
  const selected = (draft[kind] || []).includes(id);
  const btn = h('button.btn.btn--sm', {
    type: 'button',
    'aria-pressed': String(selected),
    on: {
      click: () => {
        const list = draft[kind];
        const index = list.indexOf(id);
        if (index >= 0) list.splice(index, 1);
        else list.push(id);
        const nowOn = list.includes(id);
        btn.setAttribute('aria-pressed', String(nowOn));
        // `classList`, never the `class` prop: assigning `class` would wipe
        // the `btn btn--sm` base classes the selector already set.
        btn.classList.toggle('btn--primary', nowOn);
      },
    },
  }, name);
  if (selected) btn.classList.add('btn--primary');
  return btn;
}

function chipsField(kind, label, hint) {
  const options = ingredientOptions();
  return h('div.field', {},
    h('span.field__label', {}, label),
    h('p.field__hint', {}, hint),
    options.length
      ? h('div.chips', { role: 'group', 'aria-label': label },
          ...options.map((o) => chipToggle(kind, o.id, o.name)))
      : h('p.tiny.muted', {}, 'Belum ada bahan pada profil ini.'));
}

function formCard() {
  const nameInput = textInput({
    value: draft.name,
    placeholder: 'mis. Anggaran longgar',
    name: 'name',
    attrs: { id: 'scn-name' },
    on: { input: onDraftInput('name') },
  });

  return card({
    title: editingId ? 'Ubah skenario' : 'Buat skenario',
    hint: 'Hanya field yang berbeda dari profil yang disimpan ke dalam patch.',
    body: [
      h('div.stack', {},
        field({
          label: 'Nama skenario',
          input: nameInput,
          error: draftErrors.name,
          required: true,
        }),
        h('div.grid.grid--2', {},
          numericField('budget_idr', 'Anggaran (Rp)', 'Kosongkan untuk memakai anggaran profil.', { min: '0', step: '1000' }),
          numericField('period_days', 'Periode (hari)', '1 sampai 365 hari.', { min: '1', max: '365' }),
          numericField('household_size', 'Jumlah anggota', 'Minimal 1 orang.', { min: '1' }),
          numericField('coverage_priority', 'Prioritas cakupan', 'Bobot mesin, minimal 0.', { min: '0', step: '0.05' }),
        ),
        chipsField('exclusions', 'Pantangan (exclusions)', 'Bahan yang tidak pernah direncanakan atau dibeli.'),
        chipsField('preferences', 'Pilihan (preferences)', 'Bahan yang lebih diprioritaskan mesin.'),
      ),
    ],
    foot: [
      h('button.btn', { type: 'button', on: { click: closeForm } }, 'Batal'),
      h('button.btn.btn--primary', {
        type: 'button',
        id: 'scn-submit',
        disabled: !session.storageOk,
        title: session.storageOk
          ? 'Simpan skenario ini.'
          : 'Penyimpanan lokal tidak tersedia, sehingga skenario tidak bisa disimpan.',
        on: { click: submitForm },
      }, icon('save', { size: 15 }), editingId ? ' Simpan perubahan' : ' Simpan skenario'),
    ],
  });
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

function compareRow(label, text, delta) {
  return h('div.row.row--between', {},
    h('span.tiny.muted', {}, label),
    h('span.mono', {}, text, delta ? [' ', delta] : null));
}

function compareCol(scenario, base) {
  const result = scenario.result || null;
  const failed = transient.get(scenario.id) || null;
  const running = runningIds.has(scenario.id);
  const budget = result && result.budget ? result.budget : null;
  const coverage = result && result.coverage ? result.coverage : null;
  const metrics = result && result.metrics ? result.metrics : null;

  return h('div.compare__col', {},
    h('div.compare__head', {},
      h('span', {}, scenario.name),
      result
        ? statusBadge({ status: result.status })
        : failed
          ? statusBadge(failed)
          : badge('Belum dijalankan', '')),

    h('div.compare__body', {},
      result ? h('p.tiny.muted', {}, result.message || '') : null,
      failed ? verdict(failed) : null,
      running
        ? h('div.row', {},
            h('span.spinner', { 'aria-hidden': 'true' }),
            h('span.tiny.muted', {}, 'Menghitung skenario…'))
        : null,
      !result && !failed && !running
        ? h('p.tiny.muted', {}, 'Belum dijalankan. Tekan "Jalankan" untuk menghitung pengaturan ini.')
        : null,

      compareRow(
        'Belanja direncanakan',
        budget ? rupiah(budget.planned_cost_idr) : '—',
        budget ? deltaNode(budget.planned_cost_idr, base && base.planned, rupiah) : null,
      ),
      compareRow('Sisa anggaran', budget ? rupiah(budget.headroom_idr) : '—'),
      compareRow(
        'Cakupan',
        coverage ? pct(coverage.covered_pct) : '—',
        coverage ? deltaNode(coverage.covered_pct, base && base.covered, pct) : null,
      ),
      compareRow('Perkiraan sampah', metrics ? rupiah(metrics.expired_value_idr) : '—'),
      compareRow('Jumlah baris belanja', result ? num(result.purchasesCount) : '—'),

      h('div.row', {},
        h('button.btn.btn--sm.btn--primary', {
          type: 'button',
          // Array form: assigning a plain string to `class` would replace the
          // `btn btn--sm btn--primary` classes instead of adding `is-loading`.
          class: running ? ['is-loading'] : null,
          disabled: running || !session.storageOk,
          title: !session.storageOk
            ? 'Penyimpanan lokal tidak tersedia, hasil skenario tidak bisa disimpan.'
            : 'Hitung pengaturan skenario ini.',
          on: { click: () => runOne(scenario) },
        }, 'Jalankan'),
        h('button.btn.btn--sm', {
          type: 'button',
          disabled: !session.storageOk,
          title: session.storageOk
            ? 'Salin pengaturan skenario ini ke profil aktif.'
            : 'Penyimpanan lokal tidak tersedia, profil tidak bisa diubah.',
          on: { click: () => applyScenario(scenario) },
        }, 'Terapkan'),
        h('button.btn.btn--sm', {
          type: 'button',
          on: { click: () => openEdit(scenario) },
        }, 'Ubah'),
        h('button.btn.btn--sm.btn--danger', {
          type: 'button',
          disabled: !session.storageOk,
          title: session.storageOk ? '' : 'Penyimpanan lokal tidak tersedia.',
          on: { click: () => deleteScenario(scenario) },
        }, 'Hapus')),
    ),
  );
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

export function render() {
  const profile = getProfile();

  if (!profile) {
    return h('div.stack', {},
      pageHead({
        eyebrow: 'OPTIMUS',
        title: 'Skenario',
        sub: 'Bandingkan alternatif pengaturan sebelum mengubah profil.',
      }),
      emptyState({
        iconName: 'profile',
        title: 'Belum ada profil rumah tangga',
        text: 'Skenario menyimpan alternatif dari profil rumah tangga Anda.',
        action: h('a.btn.btn--primary', { href: '#/profile' }, 'Buka Profil'),
      }),
    );
  }

  const scenarios = session.scenarios;
  const base = baselineFigures();

  const body = h('div.stack', {},
    session.storageOk ? null : storageAlert(),
    engineState() === 'ready' ? null : engineAlert(),
    base
      ? null
      : alert({
          tone: 'info',
          title: 'Belum ada rencana dasar',
          body: 'Jalankan optimasi di halaman Optimizer Anggaran agar setiap skenario bisa dibandingkan dengan angka dasar.',
        }),

    baselineCard(profile, base),
    formOpen && draft ? formCard() : null,

    scenarios.length
      ? h('div.stack.stack--tight', {},
          h('p.tiny.muted', {},
            'Selisih dihitung terhadap rencana dasar (vs basis). Hijau berarti angkanya lebih tinggi daripada basis, '
            + 'merah berarti lebih rendah — warna tidak menyiratkan lebih baik atau lebih buruk.'),
          h('div.compare', {}, ...scenarios.map((s) => compareCol(s, base))))
      : emptyState({
          iconName: 'scenarios',
          title: 'Belum ada skenario',
          text: 'Skenario adalah alternatif pengaturan yang dihitung tanpa mengubah profil dan tanpa menambah riwayat. '
            + 'Mis. bandingkan anggaran Rp 400.000 vs Rp 500.000 sebelum memutuskan.',
          action: h('button.btn.btn--primary', {
            type: 'button',
            on: { click: openCreate },
          }, 'Buat skenario'),
        }),
  );

  return h('div.stack', {},
    pageHead({
      eyebrow: `Profil ${profile.name}`,
      title: 'Skenario',
      sub: 'Bandingkan alternatif anggaran, periode dan pantangan terhadap rencana dasar — profil tidak berubah sampai Anda menekan Terapkan.',
      actions: [h('button.btn.btn--primary', {
        type: 'button',
        id: 'scn-new',
        on: { click: openCreate },
      }, icon('plus', { size: 15 }), ' Buat skenario')],
    }),
    body,
  );
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function focusName() {
  focusLater(() => {
    const node = document.getElementById('scn-name');
    if (node) node.focus();
  });
}

function openCreate() {
  draft = blankDraft();
  draftErrors = {};
  editingId = null;
  formOpen = true;
  rerender();
  focusName();
}

function openEdit(scenario) {
  draft = draftFromScenario(scenario);
  draftErrors = {};
  editingId = scenario.id;
  formOpen = true;
  rerender();
  focusName();
}

function closeForm() {
  draft = null;
  draftErrors = {};
  editingId = null;
  formOpen = false;
  rerender();
}

async function submitForm() {
  if (!draft) return;

  const errors = validateDraft(draft);
  draftErrors = errors;

  if (Object.keys(errors).length) {
    rerender();
    focusLater(() => {
      const firstInvalid = document.querySelector('.field.is-invalid .input, .field.is-invalid .select');
      if (firstInvalid) firstInvalid.focus();
    });
    notify.warn('Periksa isian', 'Beberapa kolom belum valid dan skenario belum disimpan.');
    return;
  }

  const patch = buildPatch(draft);
  const name = String(draft.name || '').trim();

  try {
    if (editingId) {
      const existing = session.scenarios.find((s) => s.id === editingId);
      if (!existing) throw new Error('Skenario tidak ditemukan lagi.');
      const changed = !samePatch(patch, existing.patch);
      await saveScenario({
        ...existing,
        name,
        patch,
        // A stale result would misrepresent the new patch, so it is dropped.
        result: changed ? null : existing.result,
      });
      notify.ok('Skenario diperbarui', changed
        ? 'Hasil lama dihapus karena pengaturan berubah — jalankan ulang.'
        : `"${name}" diperbarui.`);
    } else {
      await saveScenario({ name, patch });
      notify.ok('Skenario dibuat', 'Tekan "Jalankan" untuk menghitung hasilnya.');
    }
    closeForm();
  } catch (err) {
    console.error('[OPTIMUS] skenario gagal disimpan', err);
    notify.err('Gagal menyimpan skenario', err.message);
  }
}

/** Solves one scenario. Never records a run: scenarios stay out of History. */
async function runOne(scenario) {
  if (runningIds.has(scenario.id)) return;
  if (!session.storageOk) {
    // The result could not be stored, so comparing it would be misleading.
    notify.warn(
      'Skenario tidak dapat dihitung',
      'Penyimpanan lokal tidak tersedia sehingga hasil tidak bisa disimpan. Muat ulang halaman setelah izin penyimpanan diberikan.',
    );
    return;
  }

  runningIds.add(scenario.id);
  transient.delete(scenario.id);
  rerender();

  try {
    const env = await runScenario(scenario.patch || {}, { menu: 'auto' });

    if (isSuccess(env)) {
      const summary = summarize(env);
      await saveScenario({
        ...scenario,
        result: {
          status: env.status,
          message: env.message,
          budget: summary.budget,
          coverage: summary.coverage,
          metrics: summary.metrics,
          purchasesCount: summary.purchases.length,
          plannedCost: summary.budget ? summary.budget.planned_cost_idr : null,
        },
      });
      transient.delete(scenario.id);
      notify.ok('Skenario dihitung', env.message);
    } else {
      // An infeasible or failed envelope is shown, never stored as a result.
      transient.set(scenario.id, env);
      if (env.status === 'infeasible') notify.warn('Skenario tidak layak', env.message);
      else notify.err('Skenario gagal dihitung', env.message);
    }
  } catch (err) {
    console.error('[OPTIMUS] skenario gagal dihitung', err);
    transient.set(scenario.id, errorEnvelope('household_optimize', err));
    notify.err('Skenario gagal dihitung', err.message);
  } finally {
    runningIds.delete(scenario.id);
    rerender();
  }
}

async function applyScenario(scenario) {
  const ok = await confirmDialog({
    title: 'Terapkan skenario?',
    message: `Pengaturan "${scenario.name}" akan disimpan ke profil rumah tangga aktif. Anda bisa mengubahnya kembali kapan saja.`,
    confirmLabel: 'Terapkan',
  });
  if (!ok) return;

  try {
    await updateProfile(scenario.patch || {});
    notify.ok('Skenario diterapkan', `Pengaturan "${scenario.name}" kini aktif pada profil Anda.`);
    rerender();
  } catch (err) {
    console.error('[OPTIMUS] skenario gagal diterapkan', err);
    notify.err('Gagal menerapkan skenario', err.message);
  }
}

async function deleteScenario(scenario) {
  const ok = await confirmDialog({
    title: 'Hapus skenario?',
    message: `Skenario "${scenario.name}" akan dihapus permanen. Profil Anda tidak berubah.`,
    confirmLabel: 'Hapus',
    danger: true,
  });
  if (!ok) return;

  try {
    await removeScenario(scenario.id);
    transient.delete(scenario.id);
    notify.ok('Skenario dihapus', `"${scenario.name}" dihapus.`);
    rerender();
  } catch (err) {
    console.error('[OPTIMUS] skenario gagal dihapus', err);
    notify.err('Gagal menghapus skenario', err.message);
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export function onMount() {
  if (!unsubscribe) {
    unsubscribe = bus.on('session:changed', () => {
      if (currentPath() === route) navigate(route, { replace: true });
    });
  }
}

export function cleanup() {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  // The router runs `cleanup()` before *every* repaint — including a repaint
  // of this very route. Resetting the draft here would close the form the
  // instant it opened, so state is only discarded on a real navigation away.
  if (currentPath() !== route) {
    draft = null;
    draftErrors = {};
    editingId = null;
    formOpen = false;
    transient.clear();
  }
  // `runningIds` is intentionally untouched: it mirrors engine calls that are
  // still executing, and `runOne` clears its own entry in `finally`. Clearing
  // it here would let a returning visitor start a second concurrent solve.
}
