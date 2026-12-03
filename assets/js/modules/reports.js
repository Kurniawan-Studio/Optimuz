/**
 * Reports — a printable, shareable summary of one optimization period.
 *
 * The report only ever prints numbers that came from the engine envelope or
 * from records the household actually wrote down. When no run exists it says
 * so instead of showing zeros that could be mistaken for results.
 */

import { h, mount } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import {
  pageHead, card, table, section, kv, alert, emptyState, field, select,
  statusLabel, statusBadge, notesList, algorithmPanel,
} from '../ui/components.js';
import { notify } from '../ui/overlay.js';
import { session, getProfile } from '../core/session.js';
import { lastRun, summarize } from '../core/engine.js';
import {
  rupiah, pct, num, dateOnly, dateTime, todayISO, count, bytes, clamp,
} from '../core/format.js';
import { ingredientById } from '../data/dataset.js';

export const route = 'reports';
export const title = 'Laporan';
export const iconName = 'reports';

/** Chosen run id; null means "the latest run". Reset in `cleanup()`. */
let selectedRunId = null;

/**
 * Host the `.report` node is rebuilt into. Re-rendering here instead of via
 * `refresh()` matters: the router runs `cleanup()` before every re-render, so
 * a `refresh()` would wipe `selectedRunId` before the view could use it.
 */
let reportHost = null;

/** The four limitations the report must state next to the algorithm panel. */
const LIMITS = [
  'Harga berasal dari input pengguna atau dataset contoh yang bisa diedit, bukan harga pasar langsung.',
  'Tanpa tanggal kedaluwarsa, bahan tidak dihitung sebagai sampah.',
  'Hasil heuristik bukan optimum global; status "Optimal" hanya muncul bila mesin membuktikannya sendiri.',
  'Angka sampah adalah perkiraan dari rencana, bukan pengukuran.',
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Runs that can produce a report, newest first (session keeps them sorted). */
function reportableRuns() {
  return session.runs.filter((run) => run.kind === 'optimize' || run.envelope);
}

function resolveRun(runs) {
  if (!runs.length) return null;

  if (selectedRunId) {
    const chosen = runs.find((run) => run.id === selectedRunId);
    if (chosen) return chosen;
    // The chosen run was deleted meanwhile — fall back to the latest.
    selectedRunId = null;
  }

  const latest = lastRun();
  return latest && runs.includes(latest) ? latest : runs[0];
}

function actualSpendTotal() {
  return session.purchases.reduce((sum, row) => sum + (Number(row.amount_idr) || 0), 0);
}

function actualWasteTotal() {
  return session.waste.reduce((sum, row) => sum + (Number(row.value_idr) || 0), 0);
}

/** Resolves an ingredient id to a readable name without inventing one. */
function ingredientName(id) {
  const own = session.inventory.find((row) => row.ingredient_id === id);
  if (own) return own.name;
  const sample = ingredientById(id);
  return sample ? sample.name : String(id);
}

function nameList(ids) {
  if (!Array.isArray(ids) || !ids.length) return 'Tidak ada';
  return ids.map(ingredientName).join(', ');
}

function wasteKindLabel(kind) {
  if (kind === 'expired_unused') return 'Kedaluwarsa tidak terpakai';
  if (kind === 'expiring_soon') return 'Segera kedaluwarsa';
  return '—';
}

/** Honest placeholder shown instead of fabricated zeros. */
function needsRun() {
  return alert({
    tone: 'warn',
    title: 'Belum ada hasil optimasi',
    body: 'Jalankan optimasi terlebih dahulu agar bagian ini memuat angka mesin. Laporan tidak menampilkan angka nol karena nol bukan hasil perhitungan.',
  });
}

function noSolutionYet(envelope) {
  return emptyState({
    iconName: 'flask',
    title: 'Hasil tanpa solusi',
    text: envelope && envelope.message
      ? envelope.message
      : 'Optimasi terakhir tidak menghasilkan rencana yang bisa ditampilkan.',
  });
}

// ---------------------------------------------------------------------------
// Report sections
// ---------------------------------------------------------------------------

function identitySection(profile) {
  return section('Identitas rumah tangga',
    kv([
      ['Nama rumah tangga', profile.name],
      ['Jumlah anggota', `${num(profile.household_size)} orang`],
      ['Panjang periode', `${num(profile.period_days)} hari`],
      ['Makan per hari', `${num(profile.meals_per_day)} kali`],
      ['Anggaran periode', rupiah(profile.budget_idr)],
      ['Prioritas cakupan (bobot)', num(profile.coverage_priority)],
      ['Jendela risiko', `${num(profile.risk_days)} hari`],
      ['Preferensi', nameList(profile.preferences)],
      ['Pantangan (eksklusi)', nameList(profile.exclusions)],
      ['Profil dibuat', dateOnly(profile.created_at)],
    ]),
  );
}

function summarySection(envelope, summary) {
  if (!envelope) return section('Ringkasan hasil', needsRun());

  return section('Ringkasan hasil',
    kv([
      ['Status', statusBadge(envelope)],
      ['Belanja direncanakan', rupiah(summary.budget ? summary.budget.planned_cost_idr : null)],
      ['Sisa anggaran', rupiah(summary.budget ? summary.budget.headroom_idr : null)],
      ['Cakupan kebutuhan', pct(summary.coverage ? summary.coverage.covered_pct : null)],
      ['Perkiraan sampah', rupiah(summary.metrics ? summary.metrics.expired_value_idr : null)],
      ['integrality_gap', num(summary.integralityGap)],
      ['lp_lower_bound', num(summary.lpLowerBound)],
    ]),
    h('p.muted.tiny', {}, 'Status, belanja, sisa anggaran, cakupan dan angka sampah berasal dari envelope mesin. Angka sampah adalah perkiraan dari rencana, bukan pengukuran.'),
  );
}

function shoppingSection(envelope, summary) {
  if (!envelope) return section('Daftar belanja', needsRun());
  if (!summary.hasSolution) return section('Daftar belanja', noSolutionYet(envelope));
  if (!summary.purchases.length) {
    return section('Daftar belanja', emptyState({
      iconName: 'cart',
      title: 'Tidak ada belanja yang direncanakan',
      text: 'Semua kebutuhan tercukupi dari stok, atau optimasi tidak menghasilkan daftar belanja.',
    }));
  }

  const total = summary.purchases.reduce((sum, row) => sum + (Number(row.cost_idr) || 0), 0);
  // A trivial sum of the engine's own rows, labelled so it never looks like a
  // separately computed figure.
  const rows = summary.purchases.concat([{ __total: true, name: 'Total (rencana)', cost_idr: total }]);

  return section('Daftar belanja',
    table({
      columns: [
        {
          key: 'name',
          label: 'Bahan',
          render: (row) => (row.__total ? h('strong', {}, row.name) : row.name),
        },
        { key: 'unit', label: 'Satuan', render: (row) => (row.__total ? '' : row.unit) },
        { key: 'qty', label: 'Jumlah', num: true, render: (row) => (row.__total ? '' : num(row.qty)) },
        {
          key: 'unit_price_idr',
          label: 'Harga satuan',
          num: true,
          render: (row) => (row.__total ? '' : rupiah(row.unit_price_idr)),
        },
        {
          key: 'cost_idr',
          label: 'Biaya',
          num: true,
          render: (row) => (row.__total ? h('strong', {}, rupiah(row.cost_idr)) : rupiah(row.cost_idr)),
        },
        { key: 'priority', label: 'Prioritas', num: true, render: (row) => (row.__total ? '' : num(row.priority)) },
        { key: 'reason', label: 'Alasan', render: (row) => (row.__total ? '' : clamp(row.reason || '', 60)) },
      ],
      rows,
      rowKey: (row, i) => (row.__total ? 'total' : `${row.ingredient_id}-${i}`),
      caption: 'Daftar belanja rencana beserta totalnya',
    }),
    h('p.muted.tiny', {}, 'Seluruh baris berasal dari keputusan mesin pada optimasi yang dipilih.'),
  );
}

function requirementsSection(envelope, summary) {
  if (!envelope) return section('Kebutuhan bahan', needsRun());
  if (!summary.hasSolution) return section('Kebutuhan bahan', noSolutionYet(envelope));
  if (!summary.requirements.length) {
    return section('Kebutuhan bahan', emptyState({
      iconName: 'inventory',
      title: 'Tidak ada kebutuhan bahan',
      text: 'Optimasi terakhir tidak mencatat kebutuhan bahan untuk periode ini.',
    }));
  }

  return section('Kebutuhan bahan',
    table({
      columns: [
        { key: 'name', label: 'Bahan' },
        { key: 'unit', label: 'Satuan' },
        { key: 'required', label: 'Kebutuhan', num: true, render: (row) => num(row.required) },
        { key: 'from_stock', label: 'Dari stok', num: true, render: (row) => num(row.from_stock) },
        { key: 'deficit', label: 'Kurang', num: true, render: (row) => num(row.deficit) },
        { key: 'covered_pct', label: 'Tercakup', num: true, render: (row) => pct(row.covered_pct) },
        { key: 'dependents', label: 'Dipakai', num: true, render: (row) => num(row.dependents) },
      ],
      rows: summary.requirements,
      rowKey: (row) => row.ingredient_id,
      caption: 'Kebutuhan bahan dan sumber pemenuhannya',
    }),
  );
}

function wasteRiskSection(envelope, summary) {
  if (!envelope) return section('Risiko sampah', needsRun());
  if (!summary.hasSolution) return section('Risiko sampah', noSolutionYet(envelope));
  if (!summary.wasteRisk.length) {
    return section('Risiko sampah', emptyState({
      iconName: 'waste',
      title: 'Tidak ada risiko sampah terdeteksi',
      text: 'Pada rencana ini tidak ada bahan yang diperkirakan terbuang.',
    }));
  }

  return section('Risiko sampah',
    table({
      columns: [
        { key: 'name', label: 'Bahan' },
        { key: 'lot_index', label: 'Lot', num: true, render: (row) => num(row.lot_index) },
        { key: 'qty', label: 'Jumlah', num: true, render: (row) => num(row.qty) },
        { key: 'unit', label: 'Satuan' },
        { key: 'value_idr', label: 'Nilai', num: true, render: (row) => rupiah(row.value_idr) },
        { key: 'expires_on', label: 'Kedaluwarsa' },
        { key: 'kind', label: 'Jenis', render: (row) => wasteKindLabel(row.kind) },
        { key: 'reason', label: 'Alasan', render: (row) => clamp(row.reason || '', 60) },
      ],
      rows: summary.wasteRisk,
      rowKey: (row, i) => `${row.ingredient_id}-${row.lot_index}-${i}`,
      caption: 'Risiko sampah menurut rencana mesin',
    }),
    h('p.muted.tiny', {},
      'Angka pada tabel ini adalah perkiraan mesin dari rencana, bukan pengukuran. '
      + 'Pengukuran nyata tercatat pada bagian "Catatan aktual".'),
  );
}

function notesSection(envelope, summary) {
  if (!envelope) return section('Penjelasan', needsRun());
  return section('Penjelasan', notesList(summary.notes));
}

function methodSection(envelope) {
  if (!envelope) return section('Metode dan jaminan', needsRun());

  return section('Metode dan jaminan',
    envelope.algorithm
      ? algorithmPanel(envelope.algorithm, { stats: envelope.stats })
      : h('p.muted.tiny', {}, 'Envelope tidak menyimpan keterangan algoritma.'),
    h('div.mt-3', {},
      h('h4', {}, 'Batasan'),
      h('div.stack.stack--tight', { style: { marginTop: '8px' } },
        ...LIMITS.map((text, i) =>
          h('p.tiny.muted', {}, `${String.fromCharCode(97 + i)}) ${text}`)),
      ),
    ),
  );
}

function actualSection() {
  const hasAny = session.waste.length > 0 || session.purchases.length > 0;

  if (!hasAny) {
    return section('Catatan aktual',
      h('p.muted.tiny', {}, 'Belum ada catatan aktualitas — baik sampah maupun pengeluaran.'),
    );
  }

  return section('Catatan aktual',
    kv([
      ['Sampah — jumlah catatan', count(session.waste.length, 'catatan')],
      ['Sampah — nilai tercatat', rupiah(actualWasteTotal())],
      ['Pengeluaran — jumlah catatan', count(session.purchases.length, 'catatan')],
      ['Pengeluaran — total tercatat', rupiah(actualSpendTotal())],
    ]),
    h('p.muted.tiny', {},
      'Angka pada bagian ini adalah catatan nyata pengguna, bukan hasil mesin, dan sengaja dipisahkan dari perkiraan di atas.'),
  );
}

// ---------------------------------------------------------------------------
// Report JSON export
// ---------------------------------------------------------------------------

function buildReportDoc(profile, run) {
  const envelope = run ? run.envelope : null;
  const summary = envelope ? summarize(envelope) : null;

  return {
    app: 'OPTIMUS',
    kind: 'optimus.report',
    generated_at: new Date().toISOString(),
    profile: profile ? { ...profile } : null,
    run: run
      ? {
          id: run.id,
          label: run.label || null,
          status: run.status,
          message: run.message || null,
          created_at: run.created_at,
        }
      : null,
    plan: summary && summary.hasSolution
      ? {
          budget: summary.budget,
          coverage: summary.coverage,
          metrics: summary.metrics,
          purchases: summary.purchases,
          requirements: summary.requirements,
          waste_risk: summary.wasteRisk,
          notes: summary.notes,
          lp_lower_bound: summary.lpLowerBound,
          integrality_gap: summary.integralityGap,
        }
      : null,
    actuals: {
      waste: session.waste,
      purchases: session.purchases,
    },
  };
}

function downloadReportJson() {
  try {
    const profile = getProfile();
    if (!profile) throw new Error('Belum ada profil rumah tangga.');

    const doc = buildReportDoc(profile, resolveRun(reportableRuns()));
    const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
    const name = `optimus-laporan-${todayISO()}.json`;

    const url = URL.createObjectURL(blob);
    const link = h('a', { href: url, download: name });
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Revoke after the download has started so the blob stays readable.
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    notify.ok('Laporan diunduh', `${name} · ${bytes(blob.size)}`);
  } catch (err) {
    console.error('[OPTIMUS] unduh laporan gagal', err);
    notify.err('Gagal mengunduh laporan', err.message);
  }
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

function periodSelector(runs, chosen) {
  return card({
    title: 'Periode laporan',
    hint: 'Pilih optimasi yang ingin dilaporkan; defaultnya yang terbaru.',
    body: [
      field({
        label: 'Periode (optimasi)',
        input: select({
          value: chosen ? chosen.id : '',
          options: runs.map((run) => [
            run.id,
            `${dateOnly(run.created_at)} · ${run.label || 'Optimasi'} · ${statusLabel(run.status)}`,
          ]),
          on: {
            change: (e) => {
              selectedRunId = e.target.value || null;
              // In-place rebuild: `refresh()` would run `cleanup()` first and
              // erase the selection this handler just made.
              renderReport();
            },
          },
        }),
      }),
    ],
  });
}

/** Builds the printable `.report` node for the current selection. */
function buildReport(profile, runs) {
  const run = resolveRun(runs);
  const envelope = run ? run.envelope : null;
  const summary = envelope ? summarize(envelope) : null;

  const noDataYet = !runs.length
    && !session.waste.length
    && !session.purchases.length;

  return h('div.report', {},
    h('h2.report__title', {}, `Laporan optimasi · ${profile.name}`),
    h('p.report__meta', {},
      run
        ? `Periode ${dateOnly(run.created_at)} · ${run.label || 'Optimasi'} · status ${statusLabel(run.status)}`
        : 'Belum ada optimasi tercatat',
      h('br'),
      `Dicetak ${dateTime(new Date())} · skema ${envelope && envelope.schema ? envelope.schema : '—'}`),
    noDataYet
      ? section('Belum ada data',
          h('p.muted.tiny', {},
            'Belum ada optimasi, sampah tercatat maupun pengeluaran tercatat. '
            + 'Jalankan optimasi atau catat aktualitas agar laporan berisi angka.'))
      : null,
    identitySection(profile),
    summarySection(envelope, summary),
    shoppingSection(envelope, summary),
    requirementsSection(envelope, summary),
    wasteRiskSection(envelope, summary),
    notesSection(envelope, summary),
    methodSection(envelope),
    actualSection(),
  );
}

/** Swaps only the report body, keeping the period selector and its focus. */
function renderReport() {
  if (!reportHost) return;
  const profile = getProfile();
  if (!profile) return;
  mount(reportHost, buildReport(profile, reportableRuns()));
}

export function render() {
  const profile = getProfile();

  if (!profile) {
    return h('div.stack', {},
      pageHead({
        eyebrow: 'OPTIMUS',
        title: 'Laporan',
        sub: 'Ringkasan cetak untuk satu periode rencana rumah tangga.',
      }),
      emptyState({
        iconName: 'profile',
        title: 'Belum ada profil rumah tangga',
        text: 'Laporan dibangun dari profil dan hasil optimasi. Buat profil terlebih dahulu.',
        action: h('a.btn.btn--primary', { href: '#/profile' }, 'Buka Profil'),
      }),
    );
  }

  const runs = reportableRuns();
  const run = resolveRun(runs);

  const actions = [
    h('button.btn', {
      type: 'button',
      on: { click: () => window.print() },
    }, icon('save', { size: 15 }), ' Cetak / simpan PDF'),
    h('button.btn.btn--primary', {
      type: 'button',
      on: { click: downloadReportJson },
    }, icon('download', { size: 15 }), ' Unduh JSON'),
  ];

  reportHost = h('div.stack', {});
  renderReport();

  return h('div.stack', {},
    pageHead({
      eyebrow: 'OPTIMUS',
      title: 'Laporan',
      sub: 'Ringkasan cetak atau PDF untuk satu periode: identitas rumah tangga, hasil mesin, daftar belanja, risiko sampah dan catatan aktual.',
      actions,
    }),
    runs.length ? periodSelector(runs, run) : null,
    runs.length
      ? null
      : alert({
          tone: 'info',
          title: 'Belum ada optimasi untuk dipilih',
          body: 'Setelah optimasi pertama dijalankan, periode laporan bisa dipilih di sini.',
        }),
    reportHost,
  );
}

export function cleanup() {
  selectedRunId = null;
  reportHost = null;
}
