/**
 * Inventory — the stock lot register.
 *
 * This is the most important data-entry screen: every lot recorded here feeds
 * the FEFO allocation, the waste-risk estimate and the purchase optimizer.
 * The golden rule of this module is honesty about dates — only `expires_on`
 * (typed by the user) and the explicitly labelled `usable_days` estimate are
 * ever shown; the browser never invents an expiry date.
 */

import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import {
  pageHead, card, stat, kpi, badge, alert, emptyState, field,
  textInput, numberInput, select, checkbox, table, verdict, expiryChip,
  skeleton,
} from '../ui/components.js';
import { hbarChart } from '../ui/charts.js';
import { notify, modal, confirmDialog } from '../ui/overlay.js';
import {
  session, getProfile, addInventory, updateInventory,
  removeInventory, removeInventoryMany,
} from '../core/session.js';
import { runAnalyze, errorEnvelope } from '../core/engine.js';
import { CATEGORIES, SAMPLE_INGREDIENTS, sampleInventory } from '../data/dataset.js';
import {
  rupiah, num, dateOnly, parseISODate, shiftISO, todayISO, dayDelta,
} from '../core/format.js';
import { refresh } from '../core/router.js';

export const route = 'inventory';
export const title = 'Inventori Pintar';
export const iconName = 'inventory';

/** The route path currently in the address bar, without `#`, `/` or query. */
function currentPath() {
  return location.hash.replace(/^#\/?/, '').split('?')[0];
}

/** Result of the last "Analisis stok", kept across re-renders of this visit. */
let analyzeEnvelope = null;
let analyzeBusy = false;
/** Currently open add/edit dialog, closed by `cleanup`. */
let openDialog = null;
/** Bulk selection: ids of the checked rows. */
const selected = new Set();
/** Nodes updated in place so toggling a checkbox does not rebuild the table. */
let selCount = null;
let bulkBtn = null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Formats a stored `YYYY-MM-DD`; falls back to the stored string itself. */
function fmtDate(iso) {
  const d = parseISODate(iso);
  return d ? dateOnly(d) : String(iso);
}

function setFieldError(fieldNode, message) {
  if (!fieldNode) return;
  const slot = fieldNode.querySelector('.field__error');
  if (slot) slot.textContent = message || '—';
  fieldNode.classList.toggle('is-invalid', !!message);
}

function raw(node) {
  return String(node.value || '').trim();
}

/** Retail value of the recorded lots: a trivial sum of stored records. */
function inventoryValue() {
  return session.inventory.reduce(
    (sum, row) => sum + (Number(row.quantity) || 0) * (Number(row.unit_price_idr) || 0),
    0,
  );
}

function isLowStock(row) {
  return row.min_stock !== null && row.min_stock !== undefined
    && Number(row.quantity) <= Number(row.min_stock);
}

function setBusy(id, on) {
  const btn = document.getElementById(id);
  if (!btn) return;
  btn.disabled = on;
  btn.classList.toggle('is-loading', on);
}

// ---------------------------------------------------------------------------
// Table cells
// ---------------------------------------------------------------------------

/**
 * Expiry column: a stored date, a clearly labelled estimate derived from the
 * stored purchase date, or "no date" — never a guessed date.
 */
function expiryCell(row) {
  if (row.expires_on) return fmtDate(row.expires_on);
  if (row.purchased_on && row.usable_days !== null && row.usable_days !== undefined) {
    const estimated = shiftISO(row.purchased_on, Number(row.usable_days));
    if (estimated) return `Perkiraan: ${fmtDate(estimated)}`;
    return `Perkiraan: ${num(row.usable_days)} hari sejak pembelian`;
  }
  return 'Tanpa tanggal';
}

function statusCell(row) {
  const days = row.expires_on ? dayDelta(todayISO(), row.expires_on) : null;
  const chips = [expiryChip(days, row.expires_on)];
  if (isLowStock(row)) chips.push(badge('Stok menipis', 'warn'));
  return h('div.row', {}, ...chips);
}

function selectCell(row) {
  return h('label.check', {},
    h('input', {
      type: 'checkbox',
      checked: selected.has(row.id),
      on: { change: (e) => toggleSelected(row.id, e.target.checked) },
    }),
    h('span.sr-only', {}, `Pilih ${row.name}`),
  );
}

function actionCell(row) {
  return h('div.row-actions', {},
    h('button.iconbtn', {
      type: 'button',
      'aria-label': `Ubah stok ${row.name}`,
      title: 'Ubah',
      on: { click: () => openLotModal(row) },
    }, icon('edit', { size: 15 })),
    h('button.iconbtn', {
      type: 'button',
      'aria-label': `Hapus stok ${row.name}`,
      title: 'Hapus',
      on: { click: () => deleteLot(row) },
    }, icon('trash', { size: 15 })),
  );
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function statsCard() {
  const lots = session.inventory;
  const today = todayISO();
  const soon = lots.filter((row) => {
    if (!row.expires_on) return false;
    const days = dayDelta(today, row.expires_on);
    return days !== null && days <= 7;
  }).length;
  const low = lots.filter(isLowStock).length;
  const undated = lots.filter((row) => !row.expires_on).length;

  return card({
    title: 'Ringkasan stok',
    hint: 'Dihitung langsung dari catatan lot pada perangkat ini.',
    body: [kpi(
      stat('Jumlah lot', num(lots.length)),
      stat('Nilai stok (dari harga tercatat)', rupiah(inventoryValue()), {
        title: 'Jumlah dikalikan harga satuan tercatat — bukan harga pasar.',
      }),
      stat('Kedaluwarsa ≤ 7 hari', num(soon)),
      stat('Di bawah stok minimum', num(low)),
      stat('Tanpa tanggal kedaluwarsa', num(undated)),
    )],
  });
}

function toggleSelected(id, checked) {
  if (checked) selected.add(id);
  else selected.delete(id);
  if (selCount && selCount.isConnected) {
    selCount.textContent = selected.size
      ? `${selected.size} lot dipilih`
      : 'Pilih beberapa lot untuk menghapus sekaligus.';
  }
  if (bulkBtn && bulkBtn.isConnected) bulkBtn.disabled = selected.size === 0;
}

async function bulkDelete() {
  const ids = [...selected].filter((id) => session.inventory.some((r) => r.id === id));
  if (!ids.length) return;

  const ok = await confirmDialog({
    title: 'Hapus lot terpilih',
    message: `${ids.length} lot akan dihapus permanen beserta datanya.`,
    confirmLabel: 'Hapus',
    danger: true,
  });
  if (!ok) return;

  try {
    await removeInventoryMany(ids);
    selected.clear();
    notify.ok('Lot dihapus', `${ids.length} lot dihapus.`);
    refresh();
  } catch (err) {
    notify.err('Gagal menghapus lot', err.message);
  }
}

function listCard() {
  const lots = session.inventory;

  if (!lots.length) {
    return card({
      title: 'Daftar stok',
      body: [emptyState({
        iconName: 'inventory',
        title: 'Belum ada lot stok',
        text: 'Catat stok satu per satu, atau muat stok contoh yang sepenuhnya bisa diedit dan dihapus.',
        action: h('div.row', {},
          h('button.btn.btn--primary', {
            type: 'button',
            on: { click: seedSample },
          }, icon('layers', { size: 15 }), ' Muat stok contoh'),
          h('button.btn', {
            type: 'button',
            on: { click: () => openLotModal(null) },
          }, icon('plus', { size: 15 }), ' Tambah manual'),
        ),
      })],
    });
  }

  selCount = h('span.muted.tiny', {},
    selected.size ? `${selected.size} lot dipilih` : 'Pilih beberapa lot untuk menghapus sekaligus.');
  bulkBtn = h('button.btn.btn--danger.btn--sm', {
    type: 'button',
    disabled: selected.size === 0,
    on: { click: bulkDelete },
  }, icon('trash', { size: 14 }), ' Hapus terpilih');

  const columns = [
    { key: 'sel', label: 'Pilih', render: selectCell },
    { key: 'name', label: 'Bahan' },
    { key: 'category', label: 'Kategori' },
    { key: 'quantity', label: 'Jumlah', num: true, render: (r) => num(r.quantity) },
    { key: 'unit', label: 'Satuan' },
    { key: 'unit_price_idr', label: 'Harga satuan', num: true, render: (r) => rupiah(r.unit_price_idr) },
    { key: 'expires_on', label: 'Kedaluwarsa', render: expiryCell },
    { key: 'status', label: 'Status', render: statusCell },
    { key: 'aksi', label: 'Aksi', render: actionCell },
  ];

  return card({
    title: 'Daftar stok',
    hint: `${lots.length} lot tercatat pada profil aktif.`,
    body: [
      h('div.row.row--between', {}, selCount, bulkBtn),
      table({
        columns,
        rows: lots,
        empty: 'Belum ada lot.',
        compact: true,
        rowKey: (row) => row.id,
        caption: 'Daftar lot stok profil aktif',
      }),
    ],
  });
}

// ---------------------------------------------------------------------------
// Add / edit dialog
// ---------------------------------------------------------------------------

function openLotModal(existing) {
  const isEdit = !!existing;
  const uid = `lot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const ingListId = `${uid}-ing`;
  const unitListId = `${uid}-unit`;

  // Known ingredient ids: the sample dataset plus every id already in stock.
  const known = new Map();
  for (const ing of SAMPLE_INGREDIENTS) known.set(ing.id, ing);
  for (const row of session.inventory) {
    if (!known.has(row.ingredient_id)) {
      known.set(row.ingredient_id, {
        id: row.ingredient_id, name: row.name, category: row.category, unit: row.unit,
      });
    }
  }

  const blank = (v) => (v === null || v === undefined ? '' : v);

  const inputs = {
    ingredient_id: textInput({
      value: existing ? existing.ingredient_id : '',
      name: 'ingredient_id',
      placeholder: 'beras',
      attrs: { list: ingListId },
    }),
    name: textInput({ value: existing ? existing.name : '', name: 'name', placeholder: 'Beras' }),
    category: select({
      value: existing ? (existing.category || 'Lainnya') : 'Lainnya',
      options: CATEGORIES.map((c) => [c, c]),
      name: 'category',
    }),
    quantity: numberInput({ value: existing ? blank(existing.quantity) : '', min: 0, step: 'any', name: 'quantity' }),
    unit: textInput({
      value: existing ? blank(existing.unit) : '',
      name: 'unit',
      placeholder: 'kg',
      attrs: { list: unitListId },
    }),
    unit_price_idr: numberInput({
      value: existing ? blank(existing.unit_price_idr) : '',
      min: 0, step: 1, name: 'unit_price_idr',
    }),
    purchased_on: textInput({ type: 'date', value: existing ? blank(existing.purchased_on) : '', name: 'purchased_on' }),
    expires_on: textInput({ type: 'date', value: existing ? blank(existing.expires_on) : '', name: 'expires_on' }),
    usable_days: numberInput({ value: existing ? blank(existing.usable_days) : '', min: 0, step: 1, name: 'usable_days' }),
    min_stock: numberInput({ value: existing ? blank(existing.min_stock) : '', min: 0, step: 'any', name: 'min_stock' }),
  };

  // Picking a known id pre-fills the descriptive fields, but never overwrites
  // what the user already typed.
  inputs.ingredient_id.addEventListener('change', () => {
    const ing = known.get(raw(inputs.ingredient_id));
    if (!ing) return;
    if (!raw(inputs.name)) inputs.name.value = ing.name || '';
    if (ing.category && inputs.category.value === 'Lainnya') inputs.category.value = ing.category;
    if (ing.unit && !raw(inputs.unit)) inputs.unit.value = ing.unit;
  });

  const fields = {
    ingredient_id: field({
      label: 'Id bahan',
      hint: 'Pilih dari daftar atau ketik id baru. Id menghubungkan stok, harga dan masakan.',
      input: inputs.ingredient_id,
      required: true,
    }),
    name: field({
      label: 'Nama bahan',
      hint: 'Nama yang tampil pada daftar dan laporan.',
      input: inputs.name,
      required: true,
    }),
    category: field({ label: 'Kategori', input: inputs.category }),
    quantity: field({
      label: 'Jumlah',
      hint: 'Kuantitas fisik pada lot ini.',
      input: inputs.quantity,
      required: true,
    }),
    unit: field({
      label: 'Satuan',
      hint: 'mis. kg, liter, butir, ikat, pcs, bungkus.',
      input: inputs.unit,
    }),
    unit_price_idr: field({
      label: 'Harga satuan (Rp)',
      hint: 'Kosongkan jika belum tahu — dianggap Rp 0 dan tidak mengubah nilai stok.',
      input: inputs.unit_price_idr,
    }),
    purchased_on: field({ label: 'Tanggal beli', input: inputs.purchased_on }),
    expires_on: field({
      label: 'Tanggal kedaluwarsa (opsional)',
      hint: 'Kosongkan jika Anda tidak tahu tanggalnya — aplikasi tidak akan menebak.',
      input: inputs.expires_on,
    }),
    usable_days: field({
      label: 'Perkiraan masa simpan (hari sejak pembelian)',
      hint: 'Ini perkiraan, bukan tanggal kedaluwarsa nyata.',
      input: inputs.usable_days,
    }),
    min_stock: field({
      label: 'Stok minimum (opsional)',
      hint: 'Bila stok turun ke bawah angka ini, baris ditandai "Stok menipis".',
      input: inputs.min_stock,
    }),
  };

  // When both bases are filled the dated one wins; say so before saving.
  const bothWarn = alert({
    tone: 'warn',
    title: 'Dua dasar kedaluwarsa terisi',
    body: 'Tanggal kedaluwarsa yang Anda isi yang dipakai (dasar bertanggal); perkiraan masa simpan diabaikan untuk lot ini.',
  });
  bothWarn.classList.add('hidden');
  const syncBasis = () => {
    const both = raw(inputs.expires_on) !== '' && raw(inputs.usable_days) !== '';
    bothWarn.classList.toggle('hidden', !both);
  };
  inputs.expires_on.addEventListener('change', syncBasis);
  inputs.usable_days.addEventListener('input', syncBasis);

  const body = h('div.stack', {},
    h('div.grid.grid--2', {}, ...Object.values(fields)),
    bothWarn,
    h('datalist', { id: ingListId },
      ...[...known.values()].map((i) => h('option', { value: i.id, label: i.name || i.id }))),
    h('datalist', { id: unitListId },
      ...['kg', 'liter', 'butir', 'ikat', 'pcs', 'bungkus'].map((u) => h('option', { value: u }))),
  );

  let saving = false;

  async function save() {
    if (saving) return;
    const errors = {};

    if (raw(inputs.ingredient_id) === '') errors.ingredient_id = 'Id bahan wajib diisi — pilih dari daftar atau ketik sendiri.';
    if (raw(inputs.name) === '') errors.name = 'Nama bahan wajib diisi.';

    const qty = Number(inputs.quantity.value);
    if (raw(inputs.quantity) === '' || !Number.isFinite(qty) || qty < 0) {
      errors.quantity = 'Jumlah harus angka nol atau lebih.';
    }

    const priceRaw = raw(inputs.unit_price_idr);
    const price = Number(priceRaw);
    if (priceRaw !== '' && (!Number.isFinite(price) || price < 0)) {
      errors.unit_price_idr = 'Harga satuan harus angka nol atau lebih.';
    }

    const purchased = raw(inputs.purchased_on);
    if (purchased && !parseISODate(purchased)) {
      errors.purchased_on = 'Tanggal beli tidak valid (format YYYY-MM-DD).';
    }

    const expires = raw(inputs.expires_on);
    if (expires && !parseISODate(expires)) {
      errors.expires_on = 'Tanggal kedaluwarsa tidak valid (format YYYY-MM-DD).';
    }

    const usableRaw = raw(inputs.usable_days);
    if (usableRaw !== '' && (!Number.isFinite(Number(usableRaw)) || Number(usableRaw) < 0)) {
      errors.usable_days = 'Perkiraan masa simpan harus angka nol atau lebih.';
    }

    const minRaw = raw(inputs.min_stock);
    if (minRaw !== '' && (!Number.isFinite(Number(minRaw)) || Number(minRaw) < 0)) {
      errors.min_stock = 'Stok minimum harus angka nol atau lebih.';
    }

    for (const [key, node] of Object.entries(fields)) setFieldError(node, errors[key] || '');
    if (Object.keys(errors).length) {
      notify.err('Periksa kembali isian', 'Data belum disimpan.');
      const first = inputs[Object.keys(errors)[0]];
      if (first) first.focus();
      return;
    }

    const patch = {
      ingredient_id: raw(inputs.ingredient_id),
      name: raw(inputs.name),
      category: inputs.category.value || 'Lainnya',
      quantity: qty,
      unit: raw(inputs.unit),
      unit_price_idr: priceRaw === '' ? 0 : price,
      purchased_on: purchased || null,
      expires_on: expires || null,
      usable_days: usableRaw === '' ? null : Number(usableRaw),
      min_stock: minRaw === '' ? null : Number(minRaw),
    };

    saving = true;
    const saveBtn = document.getElementById(`${uid}-save`);
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.classList.add('is-loading');
    }

    try {
      if (isEdit) await updateInventory(existing.id, patch);
      else await addInventory(patch);
      notify.ok(isEdit ? 'Lot diperbarui' : 'Stok ditambahkan', `${patch.name} tersimpan.`);
      dlg.close();
      refresh();
      // The view was rebuilt: return focus to a stable control.
      requestAnimationFrame(() => {
        const btn = document.getElementById('inv-add');
        if (btn) btn.focus();
      });
    } catch (err) {
      // Never clear the dialog on failure — the user's typing stays intact.
      notify.err('Gagal menyimpan stok', err.message);
    } finally {
      saving = false;
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.classList.remove('is-loading');
      }
    }
  }

  const dlg = modal({
    title: isEdit ? 'Ubah lot stok' : 'Tambah stok',
    body,
    actions: [
      h('button.btn', { type: 'button', on: { click: () => dlg.close() } }, 'Batal'),
      h('button.btn.btn--primary', {
        type: 'button',
        id: `${uid}-save`,
        on: { click: save },
      }, isEdit ? 'Simpan perubahan' : 'Tambah stok'),
    ],
    onClose: () => { openDialog = null; },
  });
  openDialog = dlg;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function deleteLot(row) {
  const qty = `${num(row.quantity)}${row.unit ? ` ${row.unit}` : ''}`;
  const ok = await confirmDialog({
    title: 'Hapus lot stok?',
    message: `Lot "${row.name}" (${qty}) akan dihapus permanen.`,
    confirmLabel: 'Hapus',
    danger: true,
  });
  if (!ok) return;

  try {
    await removeInventory(row.id);
    selected.delete(row.id);
    notify.ok('Lot dihapus', row.name);
    refresh();
  } catch (err) {
    notify.err('Gagal menghapus lot', err.message);
  }
}

async function seedSample() {
  try {
    for (const row of sampleInventory()) {
      await addInventory({ ...row, ingredient_id: row.id, source: 'sample' });
    }
    notify.ok('Stok contoh dimuat', 'Semua baris bisa diedit atau dihapus.');
    refresh();
  } catch (err) {
    notify.err('Gagal memuat stok contoh', err.message);
  }
}

async function runStockAnalysis() {
  if (analyzeBusy) return;
  analyzeBusy = true;
  setBusy('inv-analyze', true);
  try {
    analyzeEnvelope = await runAnalyze({ label: 'Analisis stok' });
    if (analyzeEnvelope.status === 'error') {
      // Covers the engine-not-ready case: `runAnalyze` reports it as `error`.
      notify.err('Analisis tidak berjalan', analyzeEnvelope.explanation || analyzeEnvelope.message);
    } else {
      notify.ok('Analisis selesai', analyzeEnvelope.message);
    }
  } catch (err) {
    console.error('[OPTIMUS] analisis stok gagal', err);
    analyzeEnvelope = errorEnvelope('household_analyze', err);
    notify.err('Analisis gagal', err.message);
  } finally {
    analyzeBusy = false;
    setBusy('inv-analyze', false);
    refresh();
  }
}

// ---------------------------------------------------------------------------
// Analysis result
// ---------------------------------------------------------------------------

function basisBadge(basis) {
  if (basis === 'dated') return badge('Bertanggal', 'info');
  if (basis === 'estimated') return badge('Perkiraan', 'warn');
  return badge('Tanpa tanggal', '');
}

function dayKey(value) {
  return value === null || value === undefined ? Number.POSITIVE_INFINITY : Number(value);
}

function violationsText(env) {
  const list = env.violations || [];
  if (!list.length) return env.message || 'Data input tidak valid.';
  return list.slice(0, 5).map((v) => `${v.field || 'data'}: ${v.message}`).join(' · ');
}

function analyzeCard() {
  if (analyzeBusy) {
    return card({ title: 'Hasil analisis', body: [skeleton(5)] });
  }
  if (!analyzeEnvelope) return null;

  const env = analyzeEnvelope;
  const sol = env.solution;
  const body = [verdict(env)];

  if (env.status === 'error') {
    body.push(alert({
      tone: 'err',
      title: 'Analisis tidak dapat dijalankan',
      body: env.explanation || env.message || 'Kesalahan tidak diketahui.',
    }));
  } else if (env.status === 'invalid') {
    body.push(alert({
      tone: 'warn',
      title: `${(env.violations || []).length} masalah pada data stok`,
      body: violationsText(env),
    }));
  }

  if (sol) {
    const m = sol.metrics || {};
    body.push(card({
      title: 'Metrik analisis',
      sunk: true,
      body: [kpi(
        stat('Nilai inventori', rupiah(m.inventory_value_idr)),
        stat('Nilai kedaluwarsa', rupiah(m.expired_value_idr)),
        stat('Nilai berisiko', rupiah(m.at_risk_value_idr)),
        stat('Stok menipis', num(m.low_stock_count)),
        stat('Segera kedaluwarsa', num(m.expiring_count)),
        stat('Tanpa tanggal', num(m.undated_count)),
      )],
    }));

    const expiring = [...(sol.expiring || [])]
      .sort((a, b) => dayKey(a.days_to_expiry) - dayKey(b.days_to_expiry));
    body.push(card({
      title: 'Segera kedaluwarsa',
      hint: 'Diurutkan dari yang paling mendesak; dasar menunjukkan tanggal mana yang dipakai.',
      sunk: true,
      body: [table({
        columns: [
          { key: 'name', label: 'Bahan' },
          { key: 'qty', label: 'Jumlah', num: true, render: (r) => num(r.qty) },
          { key: 'unit', label: 'Satuan' },
          { key: 'value_idr', label: 'Nilai', num: true, render: (r) => rupiah(r.value_idr) },
          {
            key: 'expires_on',
            label: 'Kedaluwarsa',
            render: (r) => (r.expires_on ? fmtDate(r.expires_on) : 'Tanpa tanggal'),
          },
          {
            key: 'days_to_expiry',
            label: 'Hari',
            num: true,
            render: (r) => (r.days_to_expiry === null || r.days_to_expiry === undefined
              ? '—' : num(r.days_to_expiry)),
          },
          { key: 'basis', label: 'Dasar', render: (r) => basisBadge(r.basis) },
        ],
        rows: expiring,
        empty: 'Tidak ada lot bertanggal pada analisis ini.',
        compact: true,
        caption: 'Lot yang akan kedaluwarsa menurut analisis stok',
      })],
    }));

    body.push(card({
      title: 'Di bawah stok minimum',
      sunk: true,
      body: [table({
        columns: [
          { key: 'name', label: 'Bahan' },
          { key: 'qty', label: 'Stok', num: true, render: (r) => num(r.qty) },
          { key: 'unit', label: 'Satuan' },
          { key: 'min_stock', label: 'Minimum', num: true, render: (r) => num(r.min_stock) },
          {
            key: 'deficit',
            label: 'Kekurangan',
            num: true,
            render: (r) => (Number(r.deficit) > 0 ? badge(num(r.deficit), 'err') : num(r.deficit)),
          },
        ],
        rows: sol.low_stock || [],
        empty: 'Semua bahan berada di atas stok minimum.',
        compact: true,
        caption: 'Bahan di bawah stok minimum',
      })],
    }));

    const reorder = sol.reorder || [];
    body.push(card({
      title: 'Usulan penambahan stok',
      hint: 'Kekurangan terhadap batas minimum, dinilai dengan harga yang Anda catat',
      sunk: true,
      body: [
        table({
          columns: [
            { key: 'name', label: 'Bahan' },
            { key: 'qty', label: 'Usulan', num: true, render: (r) => num(r.qty) },
            { key: 'unit', label: 'Satuan' },
            { key: 'min_stock', label: 'Minimum', num: true, render: (r) => num(r.min_stock) },
            { key: 'estimated_cost_idr', label: 'Estimasi', num: true, render: (r) => rupiah(r.estimated_cost_idr) },
          ],
          rows: reorder,
          empty: 'Tidak ada bahan di bawah batas minimum yang perlu ditambah.',
          compact: true,
          caption: 'Usulan penambahan stok beserta estimasi pada harga tercatat',
        }),
        h('p.muted.tiny.mt-3', {},
          'Estimasi = kekurangan × harga satuan yang tercatat di profil ini. '
          + 'Jika harga belum dicatat, estimasi tampil Rp 0 — bukan harga pasar.'),
      ],
    }));

    const categories = (sol.by_category || []).map((c) => ({
      label: c.category,
      value: Number(c.value_idr) || 0,
    }));
    body.push(card({
      title: 'Nilai stok per kategori',
      sunk: true,
      body: [hbarChart({
        items: categories,
        caption: 'Nilai stok per kategori menurut analisis',
        format: rupiah,
      })],
    }));
  } else if (env.status !== 'error' && env.status !== 'invalid') {
    body.push(h('p.muted.tiny', {}, 'Mesin tidak menghasilkan solusi analisis.'));
  }

  return card({
    title: 'Hasil analisis',
    hint: 'Dihitung engine Rust dari catatan lot yang tersimpan.',
    body,
  });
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
        title: 'Inventori Pintar',
        sub: 'Stok selalu melekat pada satu profil rumah tangga.',
      }),
      emptyState({
        iconName: 'profile',
        title: 'Belum ada profil rumah tangga',
        text: 'Buat profil terlebih dahulu sebelum mencatat stok.',
        action: h('a.btn.btn--primary', { href: '#/profile' }, 'Buka Profil'),
      }),
    );
  }

  const analyzeBtn = h('button.btn', {
    type: 'button',
    id: 'inv-analyze',
    on: { click: runStockAnalysis },
  }, icon('flask', { size: 15 }), ' Analisis stok');
  analyzeBtn.disabled = analyzeBusy;
  if (analyzeBusy) analyzeBtn.classList.add('is-loading');

  return h('div.stack', {},
    pageHead({
      eyebrow: profile.name,
      title: 'Inventori Pintar',
      sub: 'Catat setiap lot stok: jumlah, harga tercatat, tanggal beli dan — bila tahu — tanggal '
        + 'kedaluwarsa. Aplikasi tidak pernah menebak tanggal yang tidak Anda isi.',
      actions: [
        h('button.btn.btn--primary', {
          type: 'button',
          id: 'inv-add',
          on: { click: () => openLotModal(null) },
        }, icon('plus', { size: 15 }), ' Tambah stok'),
        analyzeBtn,
      ],
    }),
    !session.storageOk
      ? alert({
        tone: 'err',
        title: 'Penyimpanan lokal tidak tersedia',
        body: session.storageError
          || 'Perubahan stok hanya bertahan selama tab ini terbuka.',
      })
      : null,
    statsCard(),
    listCard(),
    analyzeCard(),
  );
}

export function cleanup() {
  // `router.run()` calls `cleanup()` before every repaint, including the
  // repaint triggered by a finished analysis. Reset the result only when the
  // user really leaves the route; otherwise the analysis would vanish the
  // moment it completed.
  if (currentPath() !== route) {
    analyzeEnvelope = null;
    analyzeBusy = false;
    selected.clear();
    selCount = null;
    bulkBtn = null;
  }
  if (openDialog) {
    try { openDialog.close(); } catch { /* already gone */ }
    openDialog = null;
  }
}
