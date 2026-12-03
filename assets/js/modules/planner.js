/**
 * Consumption planner — author the N-day menu, or let the Rust planner fill it.
 *
 * Two modes share one persisted grid: the automatic mode previews what the
 * greedy + local-search planner would schedule without saving anything, while
 * the manual mode is a day × meal grid that persists through `setMenu` on a
 * debounce so typing stays fluid. Requirements and explanations always come
 * from a real engine run — this module never computes a figure itself.
 */

import { h, mount } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import {
  pageHead, card, badge, alert, emptyState, segmented, table,
  verdict, notesList, skeleton, meter, select, numberInput,
} from '../ui/components.js';
import { notify, confirmDialog } from '../ui/overlay.js';
import {
  session, getProfile, effectiveMeals, setMenu, clearMenu,
} from '../core/session.js';
import { runOptimize, errorEnvelope } from '../core/engine.js';
import { engineState } from '../core/wasm.js';
import { ingredientById } from '../data/dataset.js';
import { num, pct } from '../core/format.js';
import { navigate, refresh } from '../core/router.js';

export const route = 'planner';
export const title = 'Perencana Konsumsi';
export const iconName = 'planner';

/** Note codes that explain the consumption plan itself (not the budget). */
const PLANNER_NOTE_CODES = new Set([
  'EXPIRY_PRIORITY', 'PURCHASE_NECESSARY', 'WASTE_ESTIMATED', 'WASTE_NONE',
  'EXCLUSIONS_APPLIED',
]);

const MEAL_SLOTS_HINT = '— tidak dipilih —';

const STRATEGY_LABEL = {
  seimbang: 'Seimbang',
  hemat: 'Hemat ketat',
  stok: 'Selamatkan stok',
  variasi: 'Variasi menu',
  manual: 'Menu manual',
};

/** Engine-reported quality of the menu that was actually used. */
function planStatsRow(stats) {
  if (!stats) return null;
  const total = Number(stats.slots_total) || 0;
  const filled = Number(stats.slots_filled) || 0;
  return h('div.row', {},
    badge(STRATEGY_LABEL[stats.strategy] || stats.strategy || '—', 'dark'),
    badge(`${num(filled)}/${num(total)} slot terisi`, filled === total ? 'ok' : 'warn'),
    badge(`${num(stats.distinct_meals)} masakan berbeda`, 'info'),
    badge(`Maks. ${num(stats.max_repeats)}× pengulangan`),
    stats.budget_limited ? badge('Terbatas anggaran', 'warn') : null,
  );
}

/** 'auto' | 'manual'; reset by `cleanup` so a fresh visit starts predictable. */
let mode = 'auto';
/** The editable grid: grid[dayIndex][slotIndex] = { meal_id, servings }. */
let grid = null;
let gridDays = 0;
let gridSlots = 0;

let saveTimer = null;
let saveState = 'idle'; // idle | saving | saved | error
let savedLabel = null;

let reqTimer = null;
let reqEnvelope = null;
let reqLoading = false;
let reqBlocked = false;

let previewEnvelope = null;
let lastEnvelope = null;
let busy = false;

/** Hosts updated in place so an engine run never steals the grid's focus. */
let previewHost = null;
let reqHost = null;
let verdictHost = null;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function engineReady() {
  return engineState() === 'ready';
}

function setBusy(id, on) {
  const btn = document.getElementById(id);
  if (!btn) return;
  btn.disabled = on;
  btn.classList.toggle('is-loading', on);
}

/** Runs `work` behind one busy flag and one button's loading state. */
async function withBusy(btnId, work) {
  if (busy) return;
  busy = true;
  setBusy(btnId, true);
  try {
    await work();
  } finally {
    busy = false;
    setBusy(btnId, false);
  }
}

/** Re-renders one host node without rebuilding the whole view. */
function repaint(host, content) {
  if (host && host.isConnected) mount(host, content);
}

function violationsText(env) {
  const list = env.violations || [];
  if (!list.length) return env.message || 'Data input tidak valid.';
  return list.slice(0, 5).map((v) => `${v.field || 'data'}: ${v.message}`).join(' · ');
}

function excludedNames(profile) {
  const list = profile && Array.isArray(profile.exclusions) ? profile.exclusions : [];
  return list.map((id) => {
    const ing = ingredientById(id);
    return ing ? ing.name : id;
  });
}

/** Meals whose `requires` never touch an excluded ingredient. */
function availableMeals(profile) {
  const excluded = new Set(profile && Array.isArray(profile.exclusions) ? profile.exclusions : []);
  return effectiveMeals().filter(
    (m) => !(m.requires || []).some((req) => excluded.has(req.ingredient_id)),
  );
}

// ---------------------------------------------------------------------------
// Grid model
// ---------------------------------------------------------------------------

/** Rebuilds the grid from the stored menu when the profile dimensions change. */
function syncGrid(force = false) {
  const profile = getProfile();
  const days = profile ? Math.max(0, Number(profile.period_days) || 0) : 0;
  const slots = profile ? Math.max(0, Number(profile.meals_per_day) || 0) : 0;
  if (!force && grid && gridDays === days && gridSlots === slots) return;

  gridDays = days;
  gridSlots = slots;
  grid = Array.from({ length: days }, () =>
    Array.from({ length: slots }, () => ({ meal_id: '', servings: 1 })));

  const byDay = new Map();
  for (const entry of session.menu) {
    const day = Number(entry.day);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(entry);
  }
  for (const [day, entries] of byDay) {
    const row = grid[day - 1];
    if (!row) continue;
    entries.sort((a, b) => Number(a.order || 0) - Number(b.order || 0));
    entries.forEach((entry, i) => {
      if (i >= row.length) return;
      row[i] = {
        meal_id: String(entry.meal_id),
        servings: Math.max(1, Number(entry.servings) || 1),
      };
    });
  }
}

function gridEntries() {
  const out = [];
  (grid || []).forEach((row, di) => {
    row.forEach((cell) => {
      if (cell.meal_id) out.push({ day: di + 1, meal_id: cell.meal_id, servings: cell.servings });
    });
  });
  return out;
}

function saveLabel() {
  if (saveState === 'saving') return 'Menyimpan…';
  if (saveState === 'saved') return 'Tersimpan';
  if (saveState === 'error') return 'Gagal menyimpan';
  return session.menu.length
    ? `${session.menu.length} entri tersimpan`
    : 'Belum ada menu tersimpan';
}

function updateSaveLabel() {
  if (savedLabel && savedLabel.isConnected) savedLabel.textContent = saveLabel();
}

async function persistGrid() {
  saveState = 'saving';
  updateSaveLabel();
  try {
    // `gridEntries()` runs before the first await, so `grid` is still valid
    // even if this call is fired from `cleanup`.
    await setMenu(gridEntries());
    saveState = 'saved';
    updateSaveLabel();
  } catch (err) {
    saveState = 'error';
    updateSaveLabel();
    throw err;
  }
}

/** Debounced whole-grid save (≈400 ms) plus a requirements refresh. */
function onGridEdited() {
  if (saveTimer) clearTimeout(saveTimer);
  saveState = 'saving';
  updateSaveLabel();
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persistGrid()
      .then(() => scheduleRequirements(400))
      .catch((err) => {
        console.error('[OPTIMUS] menu gagal disimpan', err);
        notify.err('Gagal menyimpan rencana', err.message);
      });
  }, 400);
}

// ---------------------------------------------------------------------------
// Requirements card
// ---------------------------------------------------------------------------

function requirementsBody() {
  if (reqBlocked || !engineReady()) {
    return alert({
      tone: 'warn',
      title: 'Mesin optimasi belum siap',
      body: 'Muat ulang halaman setelah mesin selesai dimuat. Penyusunan menu manual tetap bisa dilakukan.',
    });
  }
  if (reqLoading && !reqEnvelope) return skeleton(5);
  if (!reqEnvelope) {
    return emptyState({
      iconName: 'layers',
      title: 'Belum ada perhitungan kebutuhan',
      text: 'Kebutuhan bahan dihitung dari rencana konsumsi, alokasi FEFO dan stok tercatat.',
      action: h('button.btn', {
        type: 'button',
        on: { click: () => scheduleRequirements(0) },
      }, 'Hitung sekarang'),
    });
  }

  const env = reqEnvelope;
  if (env.status === 'error') {
    return alert({
      tone: 'err',
      title: 'Perhitungan gagal',
      body: env.explanation || env.message,
    });
  }
  if (env.status === 'invalid') {
    return alert({ tone: 'warn', title: 'Data tidak valid', body: violationsText(env) });
  }

  const requirements = (env.solution && env.solution.requirements) || [];
  if (!requirements.length) {
    return h('p.muted.tiny', {}, 'Tidak ada kebutuhan bahan pada rencana ini.');
  }

  return h('div.stack.stack--tight', {},
    reqLoading ? h('p.muted.tiny', {}, 'Menghitung ulang…') : null,
    table({
      columns: [
        { key: 'name', label: 'Bahan' },
        { key: 'unit', label: 'Satuan' },
        { key: 'required', label: 'Dibutuhkan', num: true, render: (r) => num(r.required) },
        { key: 'from_stock', label: 'Dari stok', num: true, render: (r) => num(r.from_stock) },
        {
          key: 'deficit',
          label: 'Defisit',
          num: true,
          render: (r) => (Number(r.deficit) > 0 ? badge(num(r.deficit), 'err') : num(r.deficit)),
        },
        {
          key: 'covered_pct',
          label: 'Cakupan',
          render: (r) => meter({
            name: 'Cakupan',
            value: Number(r.covered_pct) || 0,
            max: 1,
            display: pct(Number(r.covered_pct) || 0),
            tone: Number(r.covered_pct) >= 1 ? '' : 'warn',
          }),
        },
        {
          key: 'dependents',
          label: 'Porsi tergantung',
          num: true,
          render: (r) => num(r.dependents),
        },
      ],
      rows: requirements,
      empty: 'Belum ada kebutuhan.',
      compact: true,
      caption: 'Kebutuhan bahan dari rencana konsumsi terakhir',
    }),
  );
}

function scheduleRequirements(delay = 400) {
  if (reqTimer) clearTimeout(reqTimer);
  reqLoading = true;
  repaint(reqHost, requirementsBody());
  reqTimer = setTimeout(() => {
    reqTimer = null;
    runRequirements();
  }, delay);
}

async function runRequirements() {
  if (!engineReady()) {
    reqBlocked = true;
    reqLoading = false;
    repaint(reqHost, requirementsBody());
    return;
  }
  reqBlocked = false;
  try {
    const env = await runOptimize({ persist: false, label: 'Kebutuhan bahan' });
    reqEnvelope = env;
    lastEnvelope = env;
    repaint(reqHost, requirementsBody());
    repaint(verdictHost, verdictBody());
  } catch (err) {
    console.error('[OPTIMUS] kebutuhan bahan gagal dihitung', err);
    reqEnvelope = errorEnvelope('household_optimize', err);
    repaint(reqHost, requirementsBody());
  } finally {
    reqLoading = false;
  }
}

function requirementsCard() {
  reqHost = h('div', {}, requirementsBody());
  return card({
    title: 'Kebutuhan bahan',
    hint: 'Dihitung dari rencana konsumsi dan stok tercatat; hasil tidak disimpan ke riwayat.',
    actions: [h('button.btn.btn--sm', {
      type: 'button',
      on: { click: () => scheduleRequirements(0) },
    }, icon('refresh', { size: 14 }), ' Hitung ulang')],
    body: [reqHost],
  });
}

// ---------------------------------------------------------------------------
// Verdict + notes
// ---------------------------------------------------------------------------

function verdictBody() {
  if (!lastEnvelope) return null;
  const body = [verdict(lastEnvelope)];
  if (lastEnvelope.status === 'invalid') {
    body.push(alert({
      tone: 'warn',
      title: 'Data tidak valid',
      body: violationsText(lastEnvelope),
    }));
  }
  return h('div.stack.stack--tight', {}, ...body);
}

function notesCard() {
  const notes = ((lastEnvelope && lastEnvelope.solution && lastEnvelope.solution.notes) || [])
    .filter((n) => PLANNER_NOTE_CODES.has(n.code));

  return card({
    title: 'Mengapa rencana ini',
    hint: 'Penjelasan engine untuk rencana terakhir pada halaman ini.',
    body: [notesList(notes, {
      emptyText: 'Belum ada catatan khusus. Jalankan optimasi atau pratinjau untuk melihat penjelasan engine.',
    })],
  });
}

// ---------------------------------------------------------------------------
// Automatic mode
// ---------------------------------------------------------------------------

function previewBody() {
  if (!previewEnvelope) {
    return emptyState({
      iconName: 'eye',
      title: 'Belum ada pratinjau',
      text: 'Tekan "Pratinjau rencana" untuk melihat rencana yang akan dibuat, tanpa menyimpannya.',
    });
  }

  const env = previewEnvelope;
  if (env.status === 'error') {
    return alert({ tone: 'err', title: 'Pratinjau gagal', body: env.explanation || env.message });
  }
  if (env.status === 'invalid') {
    return alert({ tone: 'warn', title: 'Data tidak valid', body: violationsText(env) });
  }

  const menu = (env.solution && env.solution.menu) || [];
  if (!menu.length) {
    return emptyState({
      iconName: 'planner',
      title: 'Tidak ada rencana',
      text: env.message || 'Engine tidak menghasilkan menu untuk periode ini.',
    });
  }

  const byDay = new Map();
  for (const line of menu) {
    const day = Number(line.day);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(line);
  }

  const items = Array.from(byDay.keys()).sort((a, b) => a - b).map((day) => {
    const lines = byDay.get(day);
    return h('div.list__item', {},
      h('div.list__main', {},
        h('div.list__title', {}, `Hari ${day}`),
        h('div.list__meta', {},
          h('span', {}, lines.map((l) => `${l.meal_name} × ${num(l.servings)}`).join(' · ')),
        ),
      ),
      h('div.list__end', {},
        ...lines.map((l) => badge(l.source === 'manual' ? 'Manual' : 'Otomatis',
          l.source === 'manual' ? '' : 'info')),
      ),
    );
  });

  return h('div.stack.stack--tight', {},
    verdict(env),
    planStatsRow(env.solution && env.solution.plan_stats),
    h('div.list', {}, ...items),
    h('div.row.mt-3', {},
      h('button.btn.btn--primary', {
        type: 'button',
        id: 'planner-apply',
        on: { click: applyPreview },
      }, icon('check', { size: 15 }), ' Terapkan ke menu saya'),
      h('span.muted.tiny', {},
        'Menu ini akan menjadi menu manual yang bisa Anda ubah per hari.'),
    ),
  );
}

async function previewPlan() {
  await withBusy('planner-preview', async () => {
    const env = await runOptimize({ menu: 'auto', persist: false, label: 'Pratinjau rencana' });
    previewEnvelope = env;
    lastEnvelope = env;
    if (env.status === 'optimal' || env.status === 'feasible') {
      notify.ok('Pratinjau siap', env.message);
    } else {
      notify.warn('Pratinjau tidak berhasil', env.message);
    }
    repaint(previewHost, previewBody());
    repaint(verdictHost, verdictBody());
  });
}

async function applyPreview() {
  await withBusy('planner-apply', async () => {
    const menu = (previewEnvelope && previewEnvelope.solution && previewEnvelope.solution.menu) || [];
    if (!menu.length) {
      notify.warn('Tidak ada pratinjau', 'Buat pratinjau terlebih dahulu sebelum menerapkannya.');
      return;
    }

    const ok = await confirmDialog({
      title: 'Terapkan pratinjau ke menu saya?',
      message: `Rencana ${menu.length} slot dari mesin akan disimpan sebagai menu manual. `
        + 'Menu manual bisa Anda ubah per hari, dan optimasi berikutnya memakai menu ini.',
      confirmLabel: 'Terapkan',
    });
    if (!ok) return;

    try {
      await setMenu(menu.map((line) => ({
        day: Number(line.day),
        meal_id: String(line.meal_id),
        servings: Number(line.servings) || 1,
      })));
      mode = 'manual';
      previewEnvelope = null;
      lastEnvelope = null;
      notify.ok('Pratinjau diterapkan', 'Rencana kini tersimpan sebagai menu manual.');
      refresh();
    } catch (err) {
      notify.err('Gagal menerapkan pratinjau', err.message);
    }
  });
}

// ---------------------------------------------------------------------------
// Manual mode
// ---------------------------------------------------------------------------

function scheduleSave() {
  onGridEdited();
}

function cellFor(day, slot, mealOptions) {
  const cell = grid[day - 1][slot];
  const mealSelect = select({
    value: cell.meal_id,
    options: mealOptions,
    attrs: { 'aria-label': `Masakan hari ${day} makan ke-${slot + 1}` },
    on: {
      change: (e) => {
        cell.meal_id = e.target.value;
        scheduleSave();
      },
    },
  });

  const servings = numberInput({
    value: cell.servings,
    min: 1,
    step: 1,
    attrs: { 'aria-label': `Porsi hari ${day} makan ke-${slot + 1}` },
    on: {
      // Keep the model in sync while typing; the persist stays debounced.
      input: (e) => {
        const v = Number(e.target.value);
        if (e.target.value !== '' && Number.isFinite(v) && v >= 1) {
          cell.servings = Math.floor(v);
          scheduleSave();
        }
      },
      change: (e) => {
        const v = Number(e.target.value);
        cell.servings = Number.isFinite(v) && v >= 1 ? Math.floor(v) : 1;
        e.target.value = String(cell.servings);
        scheduleSave();
      },
    },
  });

  return h('div.inputgroup', {}, mealSelect, servings);
}

function gridTable(profile, meals) {
  syncGrid();
  if (!gridDays || !gridSlots) {
    return h('p.muted.tiny', {}, 'Periode atau jumlah makan pada profil tidak valid — periksa halaman Profil.');
  }

  const mealOptions = [[ '', MEAL_SLOTS_HINT ], ...meals.map((m) => [m.id, m.name])];
  const known = new Set(meals.map((m) => m.id));
  // A stored meal that no longer exists stays visible instead of being dropped.
  for (const row of grid) {
    for (const cell of row) {
      if (cell.meal_id && !known.has(cell.meal_id)) {
        known.add(cell.meal_id);
        mealOptions.push([cell.meal_id, `${cell.meal_id} (tidak dikenal)`]);
      }
    }
  }

  const columns = [
    { key: 'day', label: 'Hari', render: (r) => h('span.mono', {}, `Hari ${r.day}`) },
  ];
  for (let slot = 0; slot < gridSlots; slot += 1) {
    columns.push({
      key: `m${slot}`,
      label: `Makan ${slot + 1}`,
      render: (r) => cellFor(r.day, slot, mealOptions),
    });
  }

  const rows = Array.from({ length: gridDays }, (_, i) => ({ day: i + 1 }));
  return table({
    columns,
    rows,
    empty: 'Tidak ada hari pada periode ini.',
    compact: true,
    caption: 'Grid menu per hari',
  });
}

function manualControls() {
  const filled = (grid || []).reduce(
    (n, row) => n + row.filter((cell) => cell.meal_id).length, 0,
  );
  const total = gridDays * gridSlots;
  savedLabel = h('span.muted.tiny', {}, saveLabel());

  return h('div.row.row--between', {},
    h('div.row', {},
      h('button.btn.btn--sm', {
        type: 'button',
        on: { click: copyDayOne },
      }, icon('copy', { size: 14 }), ' Salin ke semua hari'),
      h('button.btn.btn--sm.btn--danger', {
        type: 'button',
        on: { click: clearAll },
      }, icon('trash', { size: 14 }), ' Kosongkan'),
    ),
    h('div.row', {},
      h('span.muted.tiny', {}, `${filled} dari ${total} slot terisi`),
      savedLabel,
    ),
  );
}

async function copyDayOne() {
  if (!grid || !gridDays) return;
  if (!grid[0].some((cell) => cell.meal_id)) {
    notify.warn('Hari 1 masih kosong', 'Isi hari 1 terlebih dahulu sebelum menyalin.');
    return;
  }

  const ok = await confirmDialog({
    title: 'Salin hari 1 ke semua hari?',
    message: `Seluruh ${gridDays} hari akan memakai menu hari 1.`,
    confirmLabel: 'Salin',
  });
  if (!ok) return;

  for (let d = 1; d < gridDays; d += 1) grid[d] = grid[0].map((cell) => ({ ...cell }));

  try {
    await persistGrid();
    notify.ok('Menu disalin', `Hari 1 diterapkan ke ${gridDays} hari.`);
    refresh();
  } catch (err) {
    notify.err('Gagal menyimpan salinan', err.message);
  }
}

async function clearAll() {
  const ok = await confirmDialog({
    title: 'Kosongkan menu?',
    message: 'Seluruh menu yang Anda susun akan dihapus dari profil ini. Anda bisa menyusunnya lagi kapan saja.',
    confirmLabel: 'Kosongkan',
    danger: true,
  });
  if (!ok) return;

  try {
    await clearMenu();
    syncGrid(true);
    saveState = 'saved';
    updateSaveLabel();
    notify.ok('Menu dikosongkan', 'Rencana akan diisi ulang oleh perencana saat optimasi dijalankan.');
    refresh();
  } catch (err) {
    notify.err('Gagal mengosongkan menu', err.message);
  }
}

// ---------------------------------------------------------------------------
// Mode card
// ---------------------------------------------------------------------------

function excludedNote(profile) {
  const names = excludedNames(profile);
  if (!names.length) return null;
  return h('p.muted.tiny', {},
    `Bahan berikut dipantang dan tidak akan pernah direncanakan maupun dibeli: ${names.join(', ')}. `
    + 'Masakan yang memakainya tidak ditawarkan pada pilihan di bawah.');
}

function modeCard(profile, meals) {
  const seg = segmented({
    items: [
      { value: 'auto', label: 'Rencana otomatis' },
      { value: 'manual', label: 'Menu saya sendiri' },
    ],
    value: mode,
    label: 'Mode perencanaan',
    onChange: (next) => {
      mode = next;
      refresh();
    },
  });

  const body = [seg];

  if (mode === 'auto') {
    const strategy = STRATEGY_LABEL[profile.planner_strategy] || 'Seimbang';
    const variety = Number(profile.planner_variety ?? 1);
    body.push(h('p.muted', {},
      `Perencana Rust memakai strategi ${strategy.toLowerCase()} dengan pengali variasi ${num(variety)}. `
      + 'Ia mengisi setiap slot makan dengan masakan yang muat di anggaran dan tidak memakai bahan pantang. '
      + 'Hasilnya layak (feasible), bukan optimum global.'));
    body.push(h('p.muted.tiny', {},
      'Ubah strategi dan variasi di halaman Profil. Pratinjau di bawah bisa langsung diterapkan menjadi menu manual.'));
    const previewBtn = h('button.btn', {
      type: 'button',
      id: 'planner-preview',
      on: { click: previewPlan },
    }, icon('eye', { size: 15 }), ' Pratinjau rencana');
    previewBtn.disabled = !engineReady() || busy;
    body.push(h('div.row', {}, previewBtn));
    previewHost = h('div', {}, previewBody());
    body.push(previewHost);
  } else {
    body.push(h('p.muted', {},
      'Susun menu sendiri per hari. Setiap perubahan tersimpan otomatis ke profil aktif.'));
    body.push(excludedNote(profile));
    if (!meals.length) {
      body.push(emptyState({
        iconName: 'book',
        title: 'Tidak ada masakan tersedia',
        text: excludedNames(profile).length
          ? 'Semua masakan mengandung bahan pantang Anda. Longgarkan daftar pantang pada halaman Profil.'
          : 'Aktifkan dataset masakan contoh pada halaman Profil atau tambah masakan sendiri.',
        action: h('a.btn', { href: '#/profile' }, 'Buka Profil'),
      }));
    } else {
      syncGrid();
      body.push(manualControls());
      body.push(gridTable(profile, meals));
    }
  }

  return card({
    title: 'Sumber rencana',
    hint: 'Pilih apakah mesin yang menyusun menu atau Anda sendiri.',
    body,
  });
}

// ---------------------------------------------------------------------------
// Page actions
// ---------------------------------------------------------------------------

async function useAutoPlan() {
  const ok = await confirmDialog({
    title: 'Gunakan rencana otomatis?',
    message: 'Menu yang Anda susun sendiri akan dihapus, lalu perencana mesin mengisi ulang seluruh periode. Lanjutkan?',
    confirmLabel: 'Gunakan otomatis',
  });
  if (!ok) return;

  await withBusy('planner-auto', async () => {
    try {
      await clearMenu();
      syncGrid(true);
      saveState = 'saved';
      updateSaveLabel();
      lastEnvelope = await runOptimize({ menu: 'auto', label: 'Rencana otomatis dari perencana' });
      if (lastEnvelope.status === 'optimal' || lastEnvelope.status === 'feasible') {
        notify.ok('Rencana otomatis dibuat', lastEnvelope.message);
      } else {
        notify.err('Rencana gagal dibuat', lastEnvelope.message);
      }
      scheduleRequirements(200);
    } catch (err) {
      console.error('[OPTIMUS] rencana otomatis gagal', err);
      notify.err('Rencana otomatis gagal', err.message);
    } finally {
      refresh();
    }
  });
}

async function runIt() {
  await withBusy('planner-run', async () => {
    const env = await runOptimize({
      menu: mode === 'manual' ? 'authored' : 'auto',
      label: 'Optimasi dari perencana',
    });
    lastEnvelope = env;
    if (env.status === 'optimal' || env.status === 'feasible') {
      notify.ok('Optimasi selesai', env.message);
    } else if (env.status === 'infeasible') {
      notify.warn('Tidak ada rencana yang layak', env.message);
    } else {
      notify.err('Optimasi gagal', env.message);
    }
    navigate('budget');
  });
}

async function flushSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    await persistGrid();
    notify.ok('Rencana tersimpan', `${gridEntries().length} entri menu tersimpan pada profil aktif.`);
  } catch (err) {
    notify.err('Gagal menyimpan', err.message);
  }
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
        title: 'Perencana Konsumsi',
        sub: 'Rencana konsumsi selalu menempel pada satu profil rumah tangga.',
      }),
      emptyState({
        iconName: 'profile',
        title: 'Belum ada profil rumah tangga',
        text: 'Buat profil terlebih dahulu sebelum menyusun rencana makan.',
        action: h('a.btn.btn--primary', { href: '#/profile' }, 'Buka Profil'),
      }),
    );
  }

  const engineOk = engineReady();

  const autoBtn = h('button.btn', {
    type: 'button',
    id: 'planner-auto',
    on: { click: useAutoPlan },
  }, icon('spark', { size: 15 }), ' Gunakan rencana otomatis');
  autoBtn.disabled = !engineOk || busy;

  const runBtn = h('button.btn.btn--primary', {
    type: 'button',
    id: 'planner-run',
    on: { click: runIt },
  }, icon('play', { size: 15 }), ' Jalankan optimasi');
  runBtn.disabled = !engineOk || busy;

  const saveBtn = h('button.btn', {
    type: 'button',
    on: { click: flushSave },
  }, icon('save', { size: 15 }), ' Simpan rencana');

  verdictHost = h('div', {}, verdictBody());

  return h('div.stack', {},
    pageHead({
      eyebrow: `${profile.period_days} hari · ${profile.meals_per_day} makan/hari`,
      title: 'Perencana Konsumsi',
      sub: 'Susun rencana makan per hari, atau biarkan perencana mesin mengisi seluruh slot. '
        + 'Kebutuhan bahan dihitung ulang dari rencana terakhir.',
      actions: [
        autoBtn,
        saveBtn,
        h('span.muted.tiny', {}, 'Tersimpan otomatis setiap perubahan.'),
        runBtn,
      ],
    }),
    !session.storageOk
      ? alert({
        tone: 'err',
        title: 'Penyimpanan lokal tidak tersedia',
        body: session.storageError || 'Menu tidak dapat disimpan sampai tab ini ditutup.',
      })
      : null,
    !engineOk
      ? alert({
        tone: 'warn',
        title: 'Mesin optimasi belum siap',
        body: 'Muat ulang halaman setelah mesin selesai dimuat. Menyusun menu manual tetap bisa dilakukan.',
      })
      : null,
    verdictHost,
    modeCard(profile, availableMeals(profile)),
    requirementsCard(),
    notesCard(),
  );
}

export function onMount() {
  // One debounced first computation; the guard keeps re-renders from looping.
  if (reqBlocked || reqEnvelope || reqLoading || reqTimer) return;
  if (!engineReady()) {
    reqBlocked = true;
    repaint(reqHost, requirementsBody());
    return;
  }
  scheduleRequirements(300);
}

export function cleanup() {
  // A pending edit must not be lost to a route change: flush it, then reset.
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
    persistGrid().catch(() => { /* view is gone; the toast already fired */ });
  }
  if (reqTimer) {
    clearTimeout(reqTimer);
    reqTimer = null;
  }

  mode = 'auto';
  grid = null;
  gridDays = 0;
  gridSlots = 0;
  saveState = 'idle';
  savedLabel = null;
  reqEnvelope = null;
  reqLoading = false;
  reqBlocked = false;
  previewEnvelope = null;
  lastEnvelope = null;
  busy = false;
  previewHost = null;
  reqHost = null;
  verdictHost = null;
}
