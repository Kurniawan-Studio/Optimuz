/**
 * Analisis Sampah — engine estimates vs. measured reality.
 *
 * The whole point of this screen is the distinction between two numbers that
 * are easy to confuse: the *estimate* derived by the Rust engine from the
 * plan and the expiry dates, and the *recorded* waste the household actually
 * threw away and typed in here. They are never merged, never averaged and
 * never substituted for one another — an estimate is labelled as an estimate
 * everywhere, and a missing estimate says "no run yet" rather than showing a
 * zero that looks like a measurement.
 */

import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import {
  pageHead, card, stat, kpi, alert, emptyState, field, verdict,
  textInput, numberInput, select, table, badge, units, skeleton, statusBadge,
} from '../ui/components.js';
import { hbarChart, compareBars } from '../ui/charts.js';
import { notify, modal } from '../ui/overlay.js';
import { session, getProfile, recordActual, removeActual } from '../core/session.js';
import { runOptimize, summarize, lastRun, isSuccess, errorEnvelope } from '../core/engine.js';
import { engineState } from '../core/wasm.js';
import { rupiah, num, dateOnly, todayISO, parseISODate } from '../core/format.js';
import { navigate } from '../core/router.js';
import { bus } from '../core/events.js';

export const route = 'waste';
export const title = 'Analisis Sampah';
export const iconName = 'waste';

/**
 * Estimate produced by "Hitung ulang perkiraan" on this page. It is never
 * persisted (`persist:false`), so `cleanup()` drops it when the app really
 * navigates away and reads fall back to the newest stored run.
 */
let envelope = null;
/** In-flight guard; never cleared by `cleanup()` — see the note there. */
let busy = false;
let unsubscribe = null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The route path currently in the address bar, without `#`, `/` or query. */
function currentPath() {
  return location.hash.replace(/^#\/?/, '').split('?')[0];
}

/**
 * Re-renders only while this route is visible: a slow engine call may finish
 * after the user has already moved to another page.
 */
function rerender() {
  if (currentPath() === route) navigate(route, { replace: true });
}

/** The estimate on screen: this module's run, else the latest persisted one. */
function currentEnvelope() {
  if (envelope) return envelope;
  const run = lastRun();
  return run && run.envelope ? run.envelope : null;
}

/** Total of the user's own waste records — a measurement, never an estimate. */
function recordedTotal() {
  return session.waste.reduce((sum, row) => sum + (Number(row.value_idr) || 0), 0);
}

/**
 * `recorded_on` is a strict `YYYY-MM-DD`. Parsing it locally first keeps the
 * day from shifting backwards across the UTC boundary, and a malformed value
 * renders as an em dash rather than as some invented date.
 */
function wasteDate(value) {
  const d = parseISODate(value);
  return d ? dateOnly(d) : '—';
}

/** Lots with neither a real expiry date nor a labelled usable-days estimate. */
function undatedRows() {
  return session.inventory.filter((row) => !row.expires_on && !row.usable_days);
}

function storageAlert() {
  return alert({
    tone: 'warn',
    title: 'Penyimpanan lokal tidak tersedia',
    body: 'Catatan sampah nyata hanya bertahan selama tab ini terbuka dan tidak dapat disimpan ke perangkat.',
  });
}

function engineAlert() {
  return alert({
    tone: 'warn',
    title: 'Mesin optimasi belum siap',
    body: 'Perkiraan tidak dapat dihitung sampai mesin Rust/WebAssembly selesai dimuat. Muat ulang halaman lalu coba lagi.',
  });
}

function progressCard() {
  return card({
    title: 'Menghitung perkiraan',
    hint: 'Mesin sedang menilai risiko kedaluwarsa dari rencana dan stok Anda.',
    body: [
      h('div.stack.stack--tight', {},
        h('div.row', {},
          h('span.spinner', { 'aria-hidden': 'true' }),
          h('span', {}, 'Menghitung perkiraan…')),
        skeleton(3)),
    ],
  });
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function estimateCard() {
  const env = currentEnvelope();
  if (!env) {
    return card({
      title: 'Perkiraan dari rencana',
      hint: 'Angka mesin — bukan sampah yang terukur',
      body: [emptyState({
        iconName: 'flask',
        title: 'Belum ada perkiraan mesin',
        text: 'Tekan "Hitung ulang perkiraan" (atau jalankan optimasi) untuk menghitung risiko kedaluwarsa dari rencana belanja dan tanggal stok Anda.',
      })],
    });
  }

  const summary = summarize(env);
  const metrics = summary.metrics;
  const risk = summary.wasteRisk;

  // An envelope without a solution carries no honest estimate; showing zeroes
  // here would look like a measurement of "nothing at risk".
  if (!summary.hasSolution) {
    return card({
      title: 'Perkiraan dari rencana',
      hint: 'Mesin tidak menghasilkan rencana untuk data ini',
      actions: [statusBadge(env)],
      body: [
        verdict(env),
        alert({
          tone: 'info',
          title: 'Belum ada perkiraan untuk dihitung',
          body: 'Perkiraan sampah berasal dari rencana belanja, dan rencana ini tidak bisa dibuat. '
            + 'Perbaiki data yang disebutkan di atas, lalu tekan "Hitung ulang perkiraan" lagi.',
        }),
      ],
    });
  }

  const top = [...risk]
    .sort((a, b) => (Number(b.value_idr) || 0) - (Number(a.value_idr) || 0))
    .slice(0, 8);

  const kindBadge = (kind) => {
    if (kind === 'expired_unused') return badge('Kedaluwarsa tak terpakai', 'err');
    if (kind === 'expiring_soon') return badge('Akan kedaluwarsa', 'warn');
    return badge(String(kind || '—'), '');
  };

  return card({
    title: 'Perkiraan dari rencana',
    hint: 'Perkiraan mesin: dihitung dari rencana belanja dan tanggal kedaluwarsa stok',
    actions: [statusBadge(env)],
    body: [
      kpi(
        stat('Perkiraan kedaluwarsa', rupiah(metrics ? metrics.expired_value_idr : 0), {
          title: 'Nilai stok yang diperkirakan terbuang menurut rencana',
        }),
        stat('Berisiko kedaluwarsa', rupiah(metrics ? metrics.at_risk_value_idr : 0), {
          title: 'Nilai stok di dalam jendela risiko',
        }),
        stat('Lot berisiko', num(metrics ? metrics.expiring_count : 0)),
        stat('Lot tanpa tanggal', num(metrics ? metrics.undated_count : 0), {
          title: 'Tidak pernah dihitung sebagai sampah karena aplikasi tidak mengarang tanggal',
        }),
      ),
      table({
        caption: 'Lot yang berisiko menjadi sampah menurut rencana',
        columns: [
          { key: 'name', label: 'Bahan' },
          { key: 'qty', label: 'Jumlah', num: true, render: (r) => units(r.qty, r.unit) },
          { key: 'value_idr', label: 'Nilai', num: true, render: (r) => rupiah(r.value_idr) },
          { key: 'expires_on', label: 'Tanggal', render: (r) => r.expires_on || '—' },
          { key: 'kind', label: 'Jenis', render: (r) => kindBadge(r.kind) },
          { key: 'reason', label: 'Alasan' },
        ],
        rows: risk,
        empty: 'Rencana ini tidak memperkirakan adanya sampah.',
        rowKey: (r) => `${r.ingredient_id}-${r.lot_index}`,
      }),
      top.length
        ? hbarChart({
            items: top.map((r) => ({
              label: r.name,
              value: Number(r.value_idr) || 0,
              tone: r.kind === 'expired_unused' ? 'err' : 'warn',
            })),
            caption: 'Delapan nilai perkiraan sampah terbesar pada rencana ini',
            format: rupiah,
          })
        : null,
      alert({
        tone: 'info',
        title: 'Semua angka di kartini adalah perkiraan',
        body: 'Perkiraan berasal dari rencana belanja dan tanggal kedaluwarsa yang tercatat — bukan dari kejadian nyata. '
          + 'Isi kartu "Catat sampah nyata" dengan apa yang benar-benar terbuang agar keduanya bisa dibandingkan.',
      }),
    ],
  });
}

function undatedCard() {
  const rows = undatedRows();

  return card({
    title: 'Bahan tanpa tanggal kedaluwarsa',
    hint: `${num(rows.length)} lot stok tanpa tanggal dan tanpa perkiraan umur simpan`,
    body: [
      rows.length
        ? h('div.stack.stack--tight', {},
            h('p.muted.tiny', {},
              'Bahan tanpa tanggal tidak pernah dihitung sebagai sampah — aplikasi tidak mengarang tanggal kedaluwarsa untuk Anda.'),
            h('div.list', {},
              ...rows.map((row) => h('div.list__item', {},
                h('div.list__main', {},
                  h('div.list__title', {}, row.name),
                  h('div.list__meta', {},
                    h('span', {}, `${num(row.quantity)} ${row.unit}`),
                    h('span', {}, row.category || 'Tanpa kategori')),
                ),
                h('div.list__end', {},
                  h('a.btn.btn--sm', { href: '#/inventory' }, 'Ubah'))))))
        : alert({
            tone: 'ok',
            title: 'Semua stok punya tanggal',
            body: 'Setiap lot punya tanggal kedaluwarsa atau perkiraan umur simpan, sehingga bisa dinilai oleh mesin.',
          }),
    ],
  });
}

function actualCard() {
  const rows = session.waste;
  const canRecord = session.storageOk;

  const tbl = table({
    caption: 'Catatan sampah yang benar-benar terjadi',
    columns: [
      { key: 'recorded_on', label: 'Tanggal', render: (r) => wasteDate(r.recorded_on) },
      { key: 'name', label: 'Bahan' },
      { key: 'qty', label: 'Jumlah', num: true, render: (r) => units(r.qty, r.unit) },
      { key: 'value_idr', label: 'Nilai', num: true, render: (r) => rupiah(r.value_idr) },
      { key: 'reason', label: 'Alasan' },
      {
        key: 'id',
        label: 'Aksi',
        render: (r) => h('div.row-actions', {},
          h('button.iconbtn.iconbtn--bordered', {
            type: 'button',
            'aria-label': `Hapus catatan sampah ${r.name}`,
            on: { click: () => deleteRecord(r.id, r.name) },
          }, icon('trash', { size: 15 }))),
      },
    ],
    rows,
    empty: 'Belum ada sampah yang dicatat. Data ini adalah kenyataan, bukan perkiraan mesin.',
    rowKey: (r) => r.id,
  });

  return card({
    title: 'Catatan sampah nyata',
    hint: `${num(rows.length)} catatan · total tercatat ${rupiah(recordedTotal())}`,
    actions: [h('button.btn.btn--sm', {
      type: 'button',
      disabled: !canRecord,
      title: canRecord ? '' : 'Penyimpanan lokal tidak tersedia.',
      on: { click: openRecordModal },
    }, icon('plus', { size: 14 }), ' Catat sampah')],
    body: [
      rows.length
        ? tbl
        : emptyState({
            iconName: 'waste',
            title: 'Belum ada catatan sampah nyata',
            text: canRecord
              ? 'Catat bahan yang benar-benar terbuang agar bisa dibandingkan dengan perkiraan mesin.'
              : 'Penyimpanan lokal tidak tersedia, sehingga catatan tidak dapat disimpan pada perangkat ini.',
            action: canRecord
              ? h('button.btn.btn--primary', {
                  type: 'button',
                  on: { click: openRecordModal },
                }, 'Catat sampah nyata')
              : null,
          }),
    ],
  });
}

function recordedByCategory() {
  const categoryOf = new Map();
  for (const row of session.inventory) {
    if (!categoryOf.has(row.ingredient_id)) {
      categoryOf.set(row.ingredient_id, row.category || 'Lainnya');
    }
  }

  const totals = new Map();
  for (const w of session.waste) {
    const category = (w.ingredient_id && categoryOf.get(w.ingredient_id)) || 'Lainnya';
    totals.set(category, (totals.get(category) || 0) + (Number(w.value_idr) || 0));
  }

  return Array.from(totals, ([label, value]) => ({ label, value }))
    .filter((item) => item.value > 0)
    .sort((a, b) => b.value - a.value);
}

function summaryCard() {
  const env = currentEnvelope();
  const summary = env ? summarize(env) : null;
  const estimated = summary && summary.metrics ? summary.metrics.expired_value_idr : null;
  const recorded = recordedTotal();
  const items = recordedByCategory();

  return card({
    title: 'Ringkasan',
    hint: 'Perkiraan mesin dan catatan nyata sengaja dipisah',
    body: [
      env && estimated !== null
        ? compareBars({
            pairs: [{
              label: 'Nilai bahan',
              a: estimated,
              b: recorded,
              aLabel: 'Perkiraan',
              bLabel: 'Tercatat',
              format: rupiah,
            }],
            caption: 'Perkiraan mesin dibandingkan sampah yang tercatat nyata',
          })
        : alert({
            tone: 'info',
            title: 'Belum ada perkiraan mesin',
            body: 'Tidak ada hasil optimasi tersimpan, sehingga tidak ada angka perkiraan untuk dibandingkan. '
              + `Catatan nyata Anda saat ini: ${num(session.waste.length)} baris, total ${rupiah(recorded)}.`,
          }),
      h('p.tiny.muted', {},
        `Perkiraan = angka mesin dari rencana dan tanggal kedaluwarsa${env ? '' : ' (belum ada)'}; `
        + `Tercatat = jumlah nilai yang Anda catat sendiri (${num(session.waste.length)} catatan, ${rupiah(recorded)}). `
        + 'Angka ini berbeda sifatnya dan tidak boleh dipertukarkan.'),
      items.length
        ? hbarChart({
            items: items.map((i) => ({ label: i.label, value: i.value })),
            caption: 'Nilai sampah tercatat per kategori bahan',
            format: rupiah,
          })
        : null,
    ],
  });
}

// ---------------------------------------------------------------------------
// Record modal
// ---------------------------------------------------------------------------

/** Marks one `field()` wrapper invalid and fills its error slot. */
function setFieldError(fieldNode, message) {
  if (!fieldNode) return;
  const slot = fieldNode.querySelector('.field__error');
  if (slot) slot.textContent = message || '—';
  fieldNode.classList.toggle('is-invalid', !!message);
}

function inventoryOptions() {
  const seen = new Map();
  for (const row of session.inventory) {
    if (!seen.has(row.ingredient_id)) seen.set(row.ingredient_id, row.name);
  }
  const options = Array.from(seen, ([value, name]) => [value, name]);
  options.push(['', session.inventory.length ? 'Bahan lain (tulis manual di bawah)' : 'Stok kosong — tulis nama manual']);
  return options;
}

function openRecordModal() {
  const recordedOn = textInput({ type: 'date', value: todayISO(), name: 'recorded_on' });
  const ingredient = select({ value: '', options: inventoryOptions(), name: 'ingredient_id' });
  const name = textInput({ placeholder: 'mis. Bayam layu', name: 'name' });
  const qty = numberInput({ min: '0', step: 'any', placeholder: '0', name: 'qty' });
  const unit = textInput({ placeholder: 'mis. kg', name: 'unit' });
  const value = numberInput({ min: '0', step: 'any', placeholder: '0', name: 'value_idr' });
  const reason = textInput({ placeholder: 'opsional', name: 'reason' });

  const fName = field({ label: 'Nama bahan', input: name, required: true });
  const fQty = field({ label: 'Jumlah', hint: 'Harus lebih dari 0.', input: qty, required: true });
  const fUnit = field({ label: 'Satuan', input: unit, required: true });
  const fValue = field({
    label: 'Nilai (Rp)',
    hint: 'Nilai bahan yang terbuang; isi 0 bila tidak diketahui.',
    input: value,
    required: true,
  });
  const fDate = field({ label: 'Tanggal catatan', input: recordedOn, required: true });
  const fIngredient = field({
    label: 'Bahan dari stok',
    hint: 'Pilih bahan yang ada di stok, atau kosongkan dan tulis namanya sendiri.',
    input: ingredient,
  });
  const fReason = field({ label: 'Alasan', hint: 'Opsional.', input: reason });

  // Selecting a stocked ingredient pre-fills the name; the user can still edit it.
  ingredient.addEventListener('change', () => {
    const row = session.inventory.find((r) => r.ingredient_id === ingredient.value);
    if (row) name.value = row.name;
  });

  const body = h('div.stack', {},
    h('div.grid.grid--2', {}, fDate, fIngredient),
    fName,
    h('div.grid.grid--2', {}, fQty, fUnit),
    fValue,
    fReason,
  );

  async function submit() {
    const errors = {};
    const qtyRaw = String(qty.value || '').trim();
    const qtyNum = Number(qtyRaw);
    const valueRaw = String(value.value || '').trim();
    const valueNum = valueRaw === '' ? NaN : Number(valueRaw);

    if (!String(recordedOn.value || '').trim()) errors.date = 'Tanggal wajib diisi.';
    if (!String(name.value || '').trim()) errors.name = 'Nama bahan wajib diisi.';
    if (!qtyRaw || !Number.isFinite(qtyNum) || qtyNum <= 0) {
      errors.qty = 'Jumlah harus berupa angka lebih dari 0.';
    }
    if (!String(unit.value || '').trim()) errors.unit = 'Satuan wajib diisi.';
    if (!Number.isFinite(valueNum) || valueNum < 0) {
      errors.value = 'Nilai harus berupa angka 0 atau lebih.';
    }

    setFieldError(fDate, errors.date);
    setFieldError(fName, errors.name);
    setFieldError(fQty, errors.qty);
    setFieldError(fUnit, errors.unit);
    setFieldError(fValue, errors.value);

    const firstInvalid = body.querySelector('.field.is-invalid .input, .field.is-invalid .select');
    if (firstInvalid) {
      firstInvalid.focus();
      return;
    }

    try {
      await recordActual('waste', {
        recorded_on: String(recordedOn.value).trim(),
        ingredient_id: ingredient.value || null,
        name: String(name.value).trim(),
        qty: qtyNum,
        unit: String(unit.value).trim(),
        value_idr: valueNum,
        reason: String(reason.value || '').trim() || null,
      });
      dlg.close();
      notify.ok('Sampah dicatat', 'Tersimpan sebagai catatan nyata, bukan perkiraan mesin.');
    } catch (err) {
      console.error('[OPTIMUS] catatan sampah gagal disimpan', err);
      notify.err('Gagal menyimpan catatan', err.message);
    }
  }

  const dlg = modal({
    title: 'Catat sampah nyata',
    body,
    actions: [
      h('button.btn', { type: 'button', on: { click: () => dlg.close() } }, 'Batal'),
      h('button.btn.btn--primary', {
        type: 'button',
        id: 'waste-save',
        on: { click: submit },
      }, icon('save', { size: 15 }), ' Simpan catatan'),
    ],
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
        title: 'Analisis Sampah',
        sub: 'Perkiraan mesin dan catatan sampah nyata, terpisah tegas.',
      }),
      emptyState({
        iconName: 'profile',
        title: 'Belum ada profil rumah tangga',
        text: 'Sampah dinilai dari stok dan rencana pada profil rumah tangga Anda.',
        action: h('a.btn.btn--primary', { href: '#/profile' }, 'Buka Profil'),
      }),
    );
  }

  const canRecord = session.storageOk;

  const actions = [
    h('button.btn', {
      type: 'button',
      id: 'waste-recalc',
      // `h` assigns `class` over the selector's classes, so it has to be an
      // array to *add* `is-loading` rather than replace `btn`.
      class: busy ? ['is-loading'] : null,
      disabled: busy,
      on: { click: recalc },
    }, icon('refresh', { size: 15 }), ' Hitung ulang perkiraan'),
    h('button.btn.btn--primary', {
      type: 'button',
      id: 'waste-new',
      disabled: !canRecord,
      title: canRecord
        ? 'Catat bahan yang benar-benar terbuang.'
        : 'Penyimpanan lokal tidak tersedia, sehingga catatan tidak bisa disimpan.',
      on: { click: openRecordModal },
    }, icon('plus', { size: 15 }), ' Catat sampah nyata'),
  ];

  return h('div.stack', {},
    pageHead({
      eyebrow: `Profil ${profile.name}`,
      title: 'Analisis Sampah',
      sub: 'Pisahkan perkiraan mesin dari sampah yang benar-benar terbuang, lalu catat kenyataannya sendiri.',
      actions,
    }),
    alert({
      tone: 'info',
      title: 'Perkiraan mesin berbeda dengan catatan nyata',
      body: 'Perkiraan dihitung mesin dari rencana belanja dan tanggal kedaluwarsa stok: itu potensi sampah, bukan kejadian. '
        + 'Catatan nyata adalah baris yang Anda isi sendiri pada "Catat sampah nyata" — itulah yang benar-benar terjadi. '
        + 'Keduanya ditampilkan terpisah agar tidak tertukar.',
    }),
    session.storageOk ? null : storageAlert(),
    engineState() === 'ready' ? null : engineAlert(),
    busy ? progressCard() : estimateCard(),
    undatedCard(),
    actualCard(),
    summaryCard(),
  );
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function recalc() {
  if (busy) return;
  if (engineState() !== 'ready') {
    notify.warn('Mesin optimasi belum siap', 'Muat ulang halaman, lalu coba lagi.');
    return;
  }

  busy = true;
  rerender();

  try {
    // `persist:false` keeps the recalculation out of History: it is a view
    // refresh, not a decision the household made.
    const env = await runOptimize({ persist: false, label: 'Perkiraan sampah' });
    envelope = env;

    if (isSuccess(env)) notify.ok('Perkiraan diperbarui', env.message);
    else notify.err('Perkiraan gagal dihitung', env.message);
  } catch (err) {
    console.error('[OPTIMUS] perkiraan sampah gagal', err);
    envelope = errorEnvelope('household_optimize', err);
    notify.err('Perkiraan gagal dihitung', err.message);
  } finally {
    busy = false;
    rerender();
  }
}

async function deleteRecord(id, name) {
  try {
    await removeActual('waste', id);
    notify.ok('Catatan dihapus', `${name} dihapus dari catatan sampah nyata.`);
  } catch (err) {
    console.error('[OPTIMUS] catatan sampah gagal dihapus', err);
    notify.err('Gagal menghapus catatan', err.message);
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
  // of this very route — so the estimate may only be dropped when the app has
  // really navigated away; otherwise a recalculation would vanish the moment
  // its own re-render landed. Reads then fall back to the latest stored run.
  if (currentPath() !== route) envelope = null;
  // `busy` stays: it is the in-flight guard, and clearing it mid-solve would
  // allow a second concurrent estimate. `recalc` always clears it in `finally`.
}
