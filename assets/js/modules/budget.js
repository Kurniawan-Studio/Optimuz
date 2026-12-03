/**
 * Optimizer Anggaran — the main result screen.
 *
 * Runs the Rust optimizer and presents the outcome: what will be bought, what
 * is left of the budget, how much of the period is covered and how much food
 * is estimated to go to waste. Status honesty is deliberate here: only the
 * engine may claim `optimal`, heuristic plans render as `feasible` ("Layak"),
 * and an infeasible envelope shows its explanation and conflicts instead of a
 * made-up plan. Every figure comes from the envelope or from stored records;
 * the only browser-side arithmetic allowed is a trivial sum of stored rows,
 * and those are labelled as recorded actuals.
 */

import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import {
  pageHead, card, stat, kpi, verdict, badge, alert, emptyState,
  segmented, table, notesList, algorithmPanel, statusBadge, statusLabel, meter,
  expiryChip, units, skeleton, kv,
} from '../ui/components.js';
import { stackedBar } from '../ui/charts.js';
import { notify, announce, promptDialog } from '../ui/overlay.js';
import { session, getProfile, saveScenario, removeRun } from '../core/session.js';
import { runOptimize, runSensitivity, summarize, lastRun, isSuccess, errorEnvelope } from '../core/engine.js';
import { engineState } from '../core/wasm.js';
import { rupiah, pct, num, ago } from '../core/format.js';
import { navigate } from '../core/router.js';
import { bus } from '../core/events.js';

export const route = 'budget';
export const title = 'Optimizer Anggaran';
export const iconName = 'budget';

/**
 * Envelope of a run started in this page. Kept across same-route repaints and
 * dropped by `cleanup()` only when the app really navigates away; reads fall
 * back to the latest stored run so a return visit never shows a blank screen.
 */
let envelope = null;
/** Menu mode for the next run: 'auto' generates a plan, 'authored' uses yours. */
let menuMode = 'auto';
/** Last budget sensitivity sweep, kept alongside the main result. */
let sensitivity = null;
let sensitivityBusy = false;
/** In-flight guard. Never cleared by `cleanup()` — see the note there. */
let busy = false;
let unsubscribe = null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The route path currently in the address bar, without `#`, `/` or query. */
function currentPath() {
  return location.hash.replace(/^#\/?/, '').split('?')[0];
}

/** Sum of the user's own purchase records — a measurement, never an estimate. */
function actualSpendTotal() {
  return session.purchases.reduce((sum, row) => sum + (Number(row.amount_idr) || 0), 0);
}

/**
 * The envelope on screen: this page's run, else the newest persisted one.
 * Persisting a run is what makes the fallback honest — `lastRun()` only ever
 * returns a result the engine actually produced and History recorded.
 */
function currentEnvelope() {
  if (envelope) return envelope;
  const run = lastRun();
  return run && run.envelope ? run.envelope : null;
}

/**
 * Re-renders the current route, but only while this module is still visible.
 * An async run can finish after the user navigated away; yanking them back
 * would be hostile, so the route is checked first.
 */
function rerender() {
  if (currentPath() === route) navigate(route, { replace: true });
}

/** The stable subset of a result the Skenario page stores and compares. */
function resultOf(env) {
  const s = summarize(env);
  return {
    status: env.status,
    message: env.message,
    budget: s.budget,
    coverage: s.coverage,
    metrics: s.metrics,
    purchasesCount: s.purchases.length,
    plannedCost: s.budget ? s.budget.planned_cost_idr : null,
  };
}

// ---------------------------------------------------------------------------
// Notices
// ---------------------------------------------------------------------------

function storageAlert() {
  return alert({
    tone: 'warn',
    title: 'Penyimpanan lokal tidak tersedia',
    body: 'Hasil optimasi dan riwayat hanya bertahan selama tab ini terbuka karena perangkat Anda menolak penyimpanan lokal.',
  });
}

function engineAlert() {
  return alert({
    tone: 'warn',
    title: 'Mesin optimasi belum siap',
    body: 'Perhitungan tidak dapat dijalankan sampai mesin Rust/WebAssembly selesai dimuat. Muat ulang halaman lalu coba lagi.',
  });
}

function progressCard() {
  return card({
    title: 'Menghitung optimasi',
    hint: 'Mesin sedang menyusun rencana belanja, alokasi stok dan perkiraan sampah.',
    body: [
      h('div.stack.stack--tight', {},
        h('div.row', {},
          h('span.spinner', { 'aria-hidden': 'true' }),
          h('span', {}, 'Menghitung optimasi…')),
        skeleton(3)),
    ],
  });
}

function initialNotice() {
  if (engineState() !== 'ready') return engineAlert();
  return alert({
    tone: 'info',
    title: 'Optimasi belum dijalankan',
    body: 'Tekan "Jalankan optimasi" untuk menghitung rencana belanja, sisa anggaran dan perkiraan sampah dari stok, harga dan anggaran Anda.',
  });
}

// ---------------------------------------------------------------------------
// Result sections
// ---------------------------------------------------------------------------

function kpiRow(summary, profile) {
  const budget = summary.budget;
  const coverage = summary.coverage;
  const metrics = summary.metrics;

  return kpi(
    stat('Anggaran', rupiah(budget ? budget.budget_idr : profile.budget_idr)),
    stat('Belanja direncanakan', rupiah(budget ? budget.planned_cost_idr : 0), {
      delta: budget
        ? (budget.binding ? 'Anggaran mengikat' : `Utilisasi ${pct(budget.utilization)}`)
        : '',
      title: 'Keputusan mesin untuk periode ini',
    }),
    stat('Sisa anggaran', rupiah(budget ? budget.headroom_idr : 0), {
      delta: budget && budget.shortfall_idr > 0
        ? `Kurang ${rupiah(budget.shortfall_idr)}`
        : 'Tidak ada kekurangan',
    }),
    stat('Kecukupan', pct(coverage ? coverage.covered_pct : 0), {
      delta: coverage
        ? `${coverage.servings_covered}/${coverage.servings_total} porsi tercukupi`
        : '',
    }),
    stat('Perkiraan sampah', rupiah(metrics ? metrics.expired_value_idr : 0), {
      delta: metrics ? `${num(metrics.expiring_count)} lot berisiko` : '',
      title: 'Perkiraan dari rencana dan tanggal kedaluwarsa — bukan sampah terukur',
    }),
    stat('Belanja tercatat', rupiah(actualSpendTotal()), {
      delta: `${num(session.purchases.length)} catatan aktual`,
      title: 'Jumlah nyata dari catatan belanja Anda sendiri, bukan angka mesin',
    }),
  );
}

function budgetCard(summary) {
  const b = summary.budget;
  if (!b) return null;

  const segments = [
    { label: 'Direncanakan', value: b.planned_cost_idr, tone: '' },
    { label: 'Sisa anggaran', value: b.headroom_idr, tone: 'surface' },
  ];
  if (b.shortfall_idr > 0) {
    segments.push({ label: 'Belum tercukupi', value: b.shortfall_idr, tone: 'err' });
  }

  // The engine reports the shadow price per rupiah of budget; scaling it to a
  // round Rp 1.000 keeps the sentence readable without inventing a figure —
  // it is the same conversion the engine's own BUDGET_BINDING note performs.
  const shadowLine = b.binding
    ? h('div.stack.stack--tight.mt-3', {},
        h('p', {},
          `Anggaran mengikat: menambah Rp 1.000 akan menurunkan gangguan sebesar ${rupiah(b.budget_shadow_price * 1000)}.`),
        h('p.tiny.muted', {},
          `Nilai batas bayang-bayang: ${num(b.budget_shadow_price, 6)} satuan gangguan per rupiah (angka mesin).`))
    : h('p.tiny.muted.mt-3', {},
        `Anggaran belum mengikat — masih ada sisa ${rupiah(b.headroom_idr)}.`);

  return card({
    title: 'Penggunaan anggaran',
    hint: `Total rencana dari mesin: ${rupiah(b.planned_cost_idr)} dari anggaran ${rupiah(b.budget_idr)}`,
    body: [
      stackedBar({
        segments,
        caption: `Pembagian anggaran: terpakai ${rupiah(b.planned_cost_idr)}, sisa ${rupiah(b.headroom_idr)}`
          + (b.shortfall_idr > 0 ? `, belum tercukupi ${rupiah(b.shortfall_idr)}` : ''),
        format: rupiah,
      }),
      h('div.mt-3', {},
        meter({
          name: 'Utilisasi anggaran',
          value: b.utilization,
          max: 1,
          display: `${pct(b.utilization)} · ${rupiah(b.planned_cost_idr)}`,
          tone: b.utilization > 0.95 ? 'warn' : '',
        })),
      shadowLine,
    ],
  });
}

function purchasesCard(summary) {
  const rows = summary.purchases;
  const budget = summary.budget;

  const tbl = table({
    caption: 'Daftar belanja yang direkomendasikan mesin',
    columns: [
      { key: 'name', label: 'Bahan' },
      { key: 'qty', label: 'Jumlah', num: true, render: (r) => units(r.qty, r.unit) },
      { key: 'unit_price_idr', label: 'Harga satuan', num: true, render: (r) => rupiah(r.unit_price_idr) },
      { key: 'cost_idr', label: 'Total', num: true, render: (r) => rupiah(r.cost_idr) },
      { key: 'priority', label: 'Prioritas', num: true, render: (r) => num(r.priority, 2) },
      { key: 'reason', label: 'Alasan' },
    ],
    rows,
    empty: 'Rencana ini tidak membutuhkan pembelian baru.',
    rowKey: (r) => `${r.ingredient_id}-${r.name}`,
  });

  // The footer is a trivial sum of the rows above; the engine's own total is
  // shown next to it so the two can be checked against each other.
  if (rows.length) {
    const sum = rows.reduce((acc, r) => acc + (Number(r.cost_idr) || 0), 0);
    const tbody = tbl.querySelector('tbody');
    if (tbody) {
      tbody.appendChild(h('tr', {},
        h('td', { colspan: '3' }, h('strong', {}, 'Jumlah baris')),
        h('td.num', {}, h('strong', {}, rupiah(sum))),
        h('td', { colspan: '2' }, budget
          ? `Total mesin ${rupiah(budget.planned_cost_idr)}`
          : '')));
    }
  }

  return card({
    title: 'Daftar belanja',
    hint: 'Baris yang dibeli sesuai prioritas bahan dan sisa anggaran',
    body: [tbl],
  });
}

function rejectedCard(summary) {
  const rows = summary.rejected;

  if (!rows.length) {
    return card({
      title: 'Belum tercukupi',
      body: [alert({
        tone: 'ok',
        title: 'Semua kebutuhan terdanai',
        body: 'Tidak ada bahan yang tertinggal karena anggaran pada rencana ini.',
      })],
    });
  }

  return card({
    title: 'Belum tercukupi',
    hint: `${num(rows.length)} bahan tidak terdanai oleh anggaran periode ini`,
    body: [table({
      caption: 'Kebutuhan yang belum terdanai',
      columns: [
        { key: 'name', label: 'Bahan' },
        { key: 'unfunded_qty', label: 'Jumlah kurang', num: true, render: (r) => units(r.unfunded_qty, r.unit) },
        { key: 'cost_idr', label: 'Biaya', num: true, render: (r) => rupiah(r.cost_idr) },
        { key: 'priority', label: 'Prioritas', num: true, render: (r) => num(r.priority, 2) },
        { key: 'reason', label: 'Alasan' },
      ],
      rows,
      empty: 'Tidak ada kekurangan.',
      rowKey: (r) => r.ingredient_id,
    })],
  });
}

function requirementsCard(summary) {
  const rows = summary.requirements;
  if (!rows.length) return null;

  return card({
    title: 'Kebutuhan vs stok',
    hint: 'Kebutuhan rencana dibandingkan stok yang tersedia (alokasi FEFO)',
    body: [table({
      caption: 'Kebutuhan bahan dan tingkat kecukupan dari stok',
      columns: [
        { key: 'name', label: 'Bahan' },
        { key: 'required', label: 'Dibutuhkan', num: true, render: (r) => units(r.required, r.unit) },
        { key: 'from_stock', label: 'Dari stok', num: true, render: (r) => units(r.from_stock, r.unit) },
        {
          key: 'deficit',
          label: 'Kekurangan',
          num: true,
          render: (r) => (Number(r.deficit) > 0
            ? badge(`${num(r.deficit)} ${r.unit}`, 'err')
            : badge('Terpenuhi', 'ok')),
        },
        {
          key: 'covered_pct',
          label: 'Cakupan',
          render: (r) => meter({
            name: 'Cakupan',
            value: Number(r.covered_pct) || 0,
            max: 1,
            display: pct(r.covered_pct),
            tone: Number(r.covered_pct) >= 0.999 ? '' : 'warn',
          }),
        },
      ],
      rows,
      empty: 'Tidak ada kebutuhan bahan pada rencana ini.',
      rowKey: (r) => r.ingredient_id,
    })],
  });
}

function planQualityCard(summary) {
  const stats = summary.planStats;
  if (!stats) return null;

  const total = Number(stats.slots_total) || 0;
  const filled = Number(stats.slots_filled) || 0;
  const label = {
    seimbang: 'Seimbang',
    hemat: 'Hemat ketat',
    stok: 'Selamatkan stok',
    variasi: 'Variasi menu',
    manual: 'Menu manual',
  }[stats.strategy] || stats.strategy || '—';

  return card({
    title: 'Kualitas rencana konsumsi',
    hint: 'Angka yang diukur mesin dari menu yang benar-benar dipakai',
    body: [
      h('div.row', {},
        badge(`Strategi ${label}`, 'dark'),
        badge(`${num(filled)}/${num(total)} slot terisi`, filled === total ? 'ok' : 'warn'),
        badge(`${num(stats.distinct_meals)} masakan berbeda`, 'info'),
        badge(`Maks. ${num(stats.max_repeats)}× pengulangan`),
      ),
      h('div.mt-3', {},
        meter({
          name: 'Slot makan terisi',
          value: total ? filled / total : 0,
          max: 1,
          display: `${num(filled)} dari ${num(total)}`,
          tone: filled === total ? '' : 'warn',
        })),
      h('p.tiny.muted.mt-3', {},
        summary.planGenerated
          ? 'Menu ini dibuat perencana heuristik (greedy + pencarian lokal). Status keseluruhan '
            + '"Layak": rencana valid dan muat anggaran, tetapi bukan bukti optimum global.'
          : 'Menu ini berasal dari pilihan Anda dan dipakai apa adanya. Optimasi hanya memilih '
            + 'pembelian yang didanai di dalam anggaran.'),
      stats.budget_limited
        ? alert({
            tone: 'warn',
            title: 'Perencana sempat kehabisan ruang anggaran',
            body: 'Ada slot yang tidak terisi karena anggaran tidak cukup untuk masakan kandidat. '
              + 'Naikkan anggaran, longgarkan pantangan, atau tambah bahan murah untuk menutup slot.',
          })
        : null,
    ],
  });
}

function allocationsCard(summary) {
  const rows = summary.allocations;
  if (!rows.length) return null;

  return card({
    title: 'Urutan pakai stok (FEFO)',
    hint: `${num(rows.length)} keputusan alokasi dari mesin — lot paling cepat kedaluwarsa dipakai lebih dulu`,
    body: [
      h('details', {},
        h('summary', {}, `Tampilkan ${num(rows.length)} baris alokasi`),
        h('div.mt-3', {}, table({
          caption: 'Alokasi stok per lot dan hari konsumsi',
          columns: [
            { key: 'ingredient_id', label: 'Bahan' },
            { key: 'lot_index', label: 'Lot', num: true, render: (r) => num(Number(r.lot_index) + 1) },
            { key: 'qty', label: 'Jumlah', num: true, render: (r) => num(r.qty) },
            { key: 'day', label: 'Hari', num: true, render: (r) => num(r.day) },
            { key: 'expires_on', label: 'Kedaluwarsa', render: (r) => r.expires_on || '—' },
            { key: 'reason', label: 'Alasan' },
          ],
          rows,
          empty: 'Tidak ada alokasi stok.',
          compact: true,
          rowKey: (r, i) => `${r.ingredient_id}-${r.lot_index}-${r.day}-${i}`,
        })),
      ),
    ],
  });
}

function sensitivityBody() {
  const btn = h('button.btn.btn--sm', {
    type: 'button',
    id: 'budget-sensitivity',
    disabled: sensitivityBusy || busy || engineState() !== 'ready',
    on: { click: runSensitivitySweep },
  }, icon('flask', { size: 14 }), sensitivity ? ' Hitung ulang sapuan' : ' Uji 5 titik anggaran');

  if (sensitivityBusy) {
    return h('div.stack.stack--tight', {},
      h('div.row', {}, h('span.spinner', { 'aria-hidden': 'true' }), 'Menjalankan solver pada setiap titik anggaran…'),
      skeleton(3));
  }

  if (!sensitivity) {
    return h('div.stack.stack--tight', {},
      h('p.muted', {},
        'Uji bagaimana cakupan, belanja, dan risiko sampah berubah jika anggaran dikurangi atau '
        + 'ditambah. Setiap titik dihitung ulang penuh oleh solver yang sama, bukan interpolasi.'),
      h('div.row', {}, btn),
    );
  }

  if (sensitivity.status === 'invalid' || sensitivity.status === 'error') {
    return h('div.stack.stack--tight', {},
      alert({
        tone: sensitivity.status === 'invalid' ? 'warn' : 'err',
        title: 'Sapuan tidak dapat dihitung',
        body: sensitivity.explanation || sensitivity.message,
      }),
      h('div.row', {}, btn),
    );
  }

  const report = sensitivity.solution || {};
  const points = report.points || [];
  const rows = points.map((p) => ({ ...p }));
  const tone = (status) => (status === 'optimal' ? 'ok' : status === 'feasible' ? 'info'
    : status === 'infeasible' ? 'err' : 'warn');

  return h('div.stack.stack--tight', {},
    h('p.tiny.muted', {},
      `Baseline ${rupiah(report.baseline_budget_idr)}. ` +
      `Setiap baris adalah satu optimasi penuh; status mengikuti hasil solver pada anggaran itu.`),
    table({
      caption: 'Hasil sapuan sensitivitas anggaran',
      columns: [
        {
          key: 'budget_idr',
          label: 'Anggaran',
          num: true,
          render: (r) => h('span', {},
            rupiah(r.budget_idr),
            Number(r.budget_factor) === 1 ? h('span', {}, ' ', badge('Baseline', 'info')) : null),
        },
        {
          key: 'budget_factor',
          label: 'Faktor',
          num: true,
          render: (r) => `×${num(r.budget_factor, 2)}`,
        },
        {
          key: 'planned_cost_idr',
          label: 'Belanja',
          num: true,
          render: (r) => (r.planned_cost_idr === null ? '—' : rupiah(r.planned_cost_idr)),
        },
        {
          key: 'coverage_pct',
          label: 'Cakupan',
          num: true,
          render: (r) => (r.coverage_pct === null || r.coverage_pct === undefined
            ? '—' : pct(r.coverage_pct)),
        },
        {
          key: 'waste_value_idr',
          label: 'Risiko sampah',
          num: true,
          render: (r) => (r.waste_value_idr === null || r.waste_value_idr === undefined
            ? '—' : rupiah(r.waste_value_idr)),
        },
        {
          key: 'unfunded_count',
          label: 'Belum terdanai',
          num: true,
          render: (r) => (r.unfunded_count === null || r.unfunded_count === undefined
            ? '—' : num(r.unfunded_count)),
        },
        {
          key: 'status',
          label: 'Status',
          render: (r) => badge(statusLabel(r.status), tone(r.status)),
        },
      ],
      rows,
      empty: 'Tidak ada titik yang dihitung.',
      rowKey: (r) => String(r.budget_factor),
    }),
    h('div.row', {}, btn),
  );
}

function sensitivityCard() {
  return card({
    title: 'Sensitivitas anggaran',
    hint: 'Rust menjalankan ulang seluruh pipeline pada beberapa tingkat anggaran',
    body: [sensitivityBody()],
  });
}

function remainingCard(summary) {
  const rows = summary.remaining;
  if (!rows.length) return null;

  return card({
    title: 'Sisa stok',
    hint: 'Lot yang masih tersisa setelah rencana dijalankan',
    body: [table({
      caption: 'Sisa stok beserta tanggal kedaluwarsanya',
      columns: [
        { key: 'name', label: 'Bahan' },
        { key: 'qty', label: 'Jumlah', num: true, render: (r) => units(r.qty, r.unit) },
        { key: 'value_idr', label: 'Nilai', num: true, render: (r) => rupiah(r.value_idr) },
        { key: 'expires_on', label: 'Tanggal', render: (r) => r.expires_on || '—' },
        {
          key: 'days_to_expiry',
          label: 'Kedaluwarsa',
          render: (r) => expiryChip(r.days_to_expiry, r.expires_on),
        },
      ],
      rows,
      empty: 'Tidak ada sisa stok pada rencana ini.',
      rowKey: (r) => `${r.ingredient_id}-${r.lot_index}`,
    })],
  });
}

function wasteRiskCard(summary) {
  const rows = summary.wasteRisk;
  if (!rows.length) return null;

  const kindBadge = (kind) => {
    if (kind === 'expired_unused') return badge('Kedaluwarsa tak terpakai', 'err');
    if (kind === 'expiring_soon') return badge('Akan kedaluwarsa', 'warn');
    return badge(String(kind || '—'), '');
  };

  return card({
    title: 'Risiko sampah',
    hint: `${num(rows.length)} lot berisiko terbuang pada rencana ini`,
    body: [
      table({
        caption: 'Lot yang berisiko terbuang menurut rencana',
        columns: [
          { key: 'name', label: 'Bahan' },
          { key: 'qty', label: 'Jumlah', num: true, render: (r) => units(r.qty, r.unit) },
          { key: 'value_idr', label: 'Nilai', num: true, render: (r) => rupiah(r.value_idr) },
          { key: 'expires_on', label: 'Tanggal', render: (r) => r.expires_on || '—' },
          { key: 'kind', label: 'Jenis', render: (r) => kindBadge(r.kind) },
          { key: 'reason', label: 'Alasan' },
        ],
        rows,
        empty: 'Tidak ada lot berisiko pada rencana ini.',
        rowKey: (r) => `${r.ingredient_id}-${r.lot_index}`,
      }),
      alert({
        tone: 'info',
        title: 'Ini perkiraan, bukan sampah terukur',
        body: 'Angka di atas berasal dari rencana dan tanggal kedaluwarsa stok Anda — potensi sampah, bukan kejadian nyata. '
          + 'Catat sampah yang benar-benar terbuang di halaman Sampah agar perkiraan dan kenyataan bisa dibandingkan.',
        actions: [h('a.btn.btn--sm', { href: '#/waste' }, 'Buka halaman Sampah')],
      }),
    ],
  });
}

function algorithmCard(envelope, summary) {
  const hasLp = summary.lpLowerBound !== null && summary.lpLowerBound !== undefined;

  return card({
    title: 'Algoritma',
    body: [
      envelope.algorithm
        ? algorithmPanel(envelope.algorithm, { stats: envelope.stats })
        : h('p.muted.tiny', {}, '—'),
      hasLp
        ? h('div.stack.stack--tight.mt-3', {},
            kv([
              ['Batas bawah LP', rupiah(summary.lpLowerBound)],
              ['Celah integrasi', pct(summary.integralityGap, false, 2)],
            ]),
            h('p.tiny.muted', {},
              'Batas bawah relaksasi linier (LP) adalah biaya terbaik yang mungkin dicapai mesin '
              + 'sebelum memaksa satuan belanja tetap bulat; rencana akhir berada di atas batas itu '
              + 'sebesar celah integrasi karena pembulatan ke satuan belanja yang bisa dibeli.'))
        : null,
    ],
  });
}

function stepsCard(env) {
  const steps = env.steps || [];
  if (!steps.length) return null;

  return card({
    title: 'Langkah solver',
    hint: `${num(steps.length)} langkah terekam oleh mesin`,
    body: [h('details', {},
      h('summary', {}, `Tampilkan ${num(steps.length)} langkah solver`),
      h('ol.stack.stack--tight.mt-3', {},
        ...steps.map((st) => h('li', {},
          h('div.row', {},
            badge(`#${st.index}`, 'mono'),
            badge(st.phase || '—', 'info'),
            h('strong', {}, st.title || '—')),
          st.detail ? h('p.tiny.muted', {}, st.detail) : null)))),
    ],
  });
}

function historyCard() {
  const runs = session.runs.filter((r) => r.kind === 'optimize').slice(0, 5);

  const tbl = table({
    caption: 'Lima optimasi terakhir yang tersimpan',
    columns: [
      { key: 'status', label: 'Status', render: (r) => statusBadge(r) },
      { key: 'message', label: 'Pesan' },
      { key: 'created_at', label: 'Waktu', render: (r) => ago(r.created_at) },
      {
        key: 'id',
        label: 'Aksi',
        render: (r) => h('div.row-actions', {},
          h('button.btn.btn--sm.btn--danger', {
            type: 'button',
            'aria-label': `Hapus riwayat optimasi ${r.id}`,
            on: { click: () => deleteRun(r.id) },
          }, icon('trash', { size: 14 }), ' Hapus')),
      },
    ],
    rows: runs,
    empty: 'Belum ada optimasi tersimpan untuk profil ini.',
    rowKey: (r) => r.id,
  });

  return card({
    title: 'Riwayat singkat',
    hint: 'Optimasi terakhir yang disimpan pada profil ini',
    body: [tbl],
    foot: [h('a.btn.btn--sm', { href: '#/history' }, 'Buka Riwayat lengkap')],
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
        title: 'Optimizer Anggaran',
        sub: 'Hasil optimasi belanja, sisa anggaran, kecukupan kebutuhan dan perkiraan sampah.',
      }),
      emptyState({
        iconName: 'profile',
        title: 'Belum ada profil rumah tangga',
        text: 'Optimasi membutuhkan profil berisi anggaran, periode, jumlah anggota dan daftar pantang.',
        action: h('a.btn.btn--primary', { href: '#/profile' }, 'Buka Profil'),
      }),
    );
  }

  const env = currentEnvelope();
  const summary = summarize(env || {});
  const showResult = !busy && !!env && env.status !== 'infeasible' && summary.hasSolution;

  const actions = [
    h('button.btn.btn--primary', {
      type: 'button',
      id: 'budget-run',
      // `h` assigns `class` over the selector's classes, so it must be an
      // array to *add* `is-loading` instead of replacing `btn btn--primary`.
      class: busy ? ['is-loading'] : null,
      disabled: busy,
      on: { click: startRun },
    }, icon('play', { size: 15 }), ' Jalankan optimasi'),
    segmented({
      items: [
        { label: 'Otomatis', value: 'auto' },
        { label: 'Menu saya', value: 'authored' },
      ],
      value: menuMode,
      onChange: (next) => { menuMode = next; },
      label: 'Mode rencana',
    }),
    h('button.btn', {
      type: 'button',
      id: 'budget-save',
      disabled: busy || !showResult || !session.storageOk,
      title: !session.storageOk
        ? 'Penyimpanan lokal tidak tersedia, sehingga skenario tidak bisa disimpan.'
        : 'Simpan hasil ini sebagai skenario di halaman Skenario.',
      on: { click: saveAsScenario },
    }, icon('save', { size: 15 }), ' Simpan sebagai skenario'),
  ];

  const statusBlock = busy
    ? progressCard()
    : env
      ? h('div.stack.stack--tight', {},
          verdict(env),
          env.status === 'invalid' && env.violations.length
            ? alert({
                tone: 'warn',
                title: `${env.violations.length} masalah pada data input`,
                body: env.violations
                  .map((v) => `${v.field || 'data'}: ${v.message}`)
                  .join(' · '),
              })
            : null,
          env.status === 'infeasible' ? conflictsBlock(env) : null,
          !summary.hasSolution && env.status !== 'infeasible'
            ? emptyState({
                iconName: 'flask',
                title: 'Tidak ada rencana yang dihasilkan',
                text: env.explanation || 'Mesin tidak menghasilkan solusi untuk data ini. Periksa stok, harga dan anggaran lalu jalankan ulang.',
              })
            : null)
      : initialNotice();

  const body = h('div.stack', {},
    session.storageOk ? null : storageAlert(),
    engineState() === 'ready' ? null : engineAlert(),
    statusBlock,
    showResult ? card({
      title: 'Ringkasan optimasi',
      hint: summary.context
        ? `Periode ${summary.context.today} · ${num(summary.context.period_days)} hari`
        : '',
      body: [kpiRow(summary, profile)],
    }) : null,
    showResult ? budgetCard(summary) : null,
    showResult ? purchasesCard(summary) : null,
    showResult ? rejectedCard(summary) : null,
    showResult ? requirementsCard(summary) : null,
    showResult ? planQualityCard(summary) : null,
    showResult ? allocationsCard(summary) : null,
    showResult ? remainingCard(summary) : null,
    showResult ? wasteRiskCard(summary) : null,
    showResult && summary.notes.length
      ? card({
          title: 'Penjelasan',
          hint: 'Catatan yang dihasilkan mesin untuk hasil ini',
          body: [notesList(summary.notes)],
        })
      : null,
    showResult ? algorithmCard(env, summary) : null,
    showResult ? stepsCard(env) : null,
    sensitivityCard(),
    historyCard(),
  );

  return h('div.stack', {},
    pageHead({
      eyebrow: `Profil ${profile.name} · ${num(profile.period_days)} hari`,
      title: 'Optimizer Anggaran',
      sub: 'Jalankan optimasi untuk mendapatkan rencana belanja, sisa anggaran, kecukupan kebutuhan dan perkiraan sampah.',
      actions,
    }),
    body,
  );
}

function conflictsBlock(env) {
  const conflicts = env.conflicts || [];
  if (!conflicts.length) {
    return alert({
      tone: 'err',
      title: 'Tidak ada rencana yang layak',
      body: env.explanation || env.message || 'Mesin tidak menemukan solusi yang memenuhi semua batasan.',
    });
  }

  return h('div.stack.stack--tight', {},
    alert({
      tone: 'err',
      title: `${conflicts.length} pertentangan batasan`,
      body: 'Perbaiki salah satu kondisi di bawah ini agar optimasi bisa menghasilkan rencana.',
    }),
    ...conflicts.map((c) => alert({
      tone: c.severity === 'error' ? 'err' : 'warn',
      title: c.message,
      body: c.suggestion
        ? `${c.suggestion}${(c.involved || []).length ? ` · Terlibat: ${c.involved.join(', ')}` : ''}`
        : (c.involved || []).join(', '),
    })));
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function startRun() {
  if (busy) return;
  if (engineState() !== 'ready') {
    notify.warn('Mesin optimasi belum siap', 'Muat ulang halaman, lalu jalankan optimasi lagi.');
    return;
  }

  busy = true;
  announce('Menghitung optimasi');
  rerender();

  try {
    const env = await runOptimize({
      menu: menuMode,
      label: 'Optimasi dari halaman anggaran',
    });
    envelope = env;

    if (isSuccess(env)) notify.ok('Optimasi selesai', env.message);
    else if (env.status === 'infeasible') notify.warn('Tidak ada rencana yang layak', env.message);
    else notify.err('Optimasi gagal', env.message);
  } catch (err) {
    console.error('[OPTIMUS] optimasi anggaran gagal', err);
    envelope = errorEnvelope('household_optimize', err);
    notify.err('Optimasi gagal', err.message);
  } finally {
    busy = false;
    rerender();
  }
}

async function runSensitivitySweep() {
  if (sensitivityBusy || busy) return;
  if (engineState() !== 'ready') {
    notify.warn('Mesin optimasi belum siap', 'Muat ulang halaman, lalu jalankan sapuan lagi.');
    return;
  }

  sensitivityBusy = true;
  announce('Menghitung sensitivitas anggaran');
  rerender();

  try {
    const env = await runSensitivity([0.5, 0.75, 1, 1.25, 1.5], { menu: menuMode });
    sensitivity = env;
    if (env.status === 'optimal') notify.ok('Sapuan selesai', env.message);
    else notify.warn('Sapuan tidak lengkap', env.explanation || env.message);
  } catch (err) {
    console.error('[OPTIMUS] sapuan anggaran gagal', err);
    sensitivity = errorEnvelope('household_sensitivity', err);
    notify.err('Sapuan gagal', err.message);
  } finally {
    sensitivityBusy = false;
    rerender();
  }
}

async function saveAsScenario() {
  const env = currentEnvelope();
  const summary = summarize(env || {});
  if (!env || !summary.hasSolution) {
    notify.warn('Tidak ada hasil untuk disimpan', 'Jalankan optimasi terlebih dahulu.');
    return;
  }

  const name = await promptDialog({
    title: 'Simpan sebagai skenario',
    label: 'Nama skenario',
    placeholder: 'mis. Anggaran periode ini',
    hint: 'Tersimpan di halaman Skenario untuk dibandingkan; profil Anda tidak berubah.',
    validate: (value) => (!value || !value.trim() ? 'Nama wajib diisi.' : null),
  });
  if (name === null) return;

  try {
    await saveScenario({ name: name.trim(), patch: {}, result: resultOf(env) });
    notify.ok('Skenario disimpan', `"${name.trim()}" tersedia di halaman Skenario.`);
  } catch (err) {
    console.error('[OPTIMUS] skenario gagal disimpan', err);
    notify.err('Gagal menyimpan skenario', err.message);
  }
}

async function deleteRun(id) {
  try {
    await removeRun(id);
    notify.ok('Riwayat dihapus', 'Satu catatan optimasi dihapus dari profil ini.');
  } catch (err) {
    console.error('[OPTIMUS] riwayat gagal dihapus', err);
    notify.err('Gagal menghapus riwayat', err.message);
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export function onMount() {
  if (!unsubscribe) {
    // Keep the numbers in step with edits made on other pages.
    unsubscribe = bus.on('session:changed', () => {
      if (currentPath() === route) navigate(route, { replace: true });
    });
  }

  // First visit with no result yet (neither in memory nor in History): solve
  // once, automatically, so the page is useful the moment it opens.
  if (!currentEnvelope() && !busy && getProfile() && engineState() === 'ready') {
    startRun();
  }
}

export function cleanup() {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  // The router runs `cleanup()` before *every* repaint — including a repaint
  // of this very route — so state may only be dropped when the app has really
  // navigated away. Discarding the envelope here would wipe the result (and
  // re-solve, re-record and re-pollute History) on every repaint.
  if (currentPath() !== route) {
    envelope = null;
    menuMode = 'auto';
    sensitivity = null;
    sensitivityBusy = false;
  }
  // `busy` is deliberately left alone: it is the in-flight guard, and clearing
  // it while `runOptimize` is still executing would let `onMount` start a
  // second concurrent solve. `startRun` always clears it in `finally`.
}
