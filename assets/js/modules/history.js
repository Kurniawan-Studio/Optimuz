/**
 * History — every optimization run ever recorded, plus the outcomes that were
 * actually observed.
 *
 * Runs are the engine's estimates; waste and purchases are the household's
 * measurements. The two always live in separate tables and the comparison
 * chart labels each side, so a plan can never be mistaken for a fact.
 */

import { h, mount } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import {
  pageHead, card, table, segmented, verdict, kpi, stat, badge, alert,
  emptyState, statusBadge, notesList, algorithmPanel,
} from '../ui/components.js';
import { compareBars } from '../ui/charts.js';
import { modal, confirmDialog, notify } from '../ui/overlay.js';
import { session, getProfile, removeRun, removeActual } from '../core/session.js';
import { summarize, lastRun } from '../core/engine.js';
import {
  rupiah, pct, num, dateOnly, ago, clamp, count, parseISODate,
} from '../core/format.js';
import { currentRoute } from '../core/router.js';
import { bus } from '../core/events.js';

export const route = 'history';
export const title = 'Riwayat';
export const iconName = 'history';

/** Values of the segmented control. */
const FILTERS = [
  { value: 'all', label: 'Semua' },
  { value: 'optimize', label: 'Optimasi' },
  { value: 'scenarios', label: 'Skenario tersimpan' },
  { value: 'actual', label: 'Aktualitas' },
];

/** Scenario patch keys translated for the "Diubah" column. */
const PATCH_LABEL = {
  budget_idr: 'Anggaran',
  period_days: 'Periode',
  household_size: 'Jumlah orang',
  meals_per_day: 'Makan per hari',
  coverage_priority: 'Prioritas cakupan',
  risk_days: 'Jendela risiko',
  preferences: 'Preferensi',
  exclusions: 'Pantangan',
};

/** Current filter, the host the sections render into, and the bus handles. */
let filter = 'all';
let sectionsHost = null;
const unsubscribers = [];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function actualSpendTotal() {
  // Trivial sum of stored records — labelled as "tercatat" wherever it shows.
  return session.purchases.reduce((sum, row) => sum + (Number(row.amount_idr) || 0), 0);
}

function actualWasteTotal() {
  return session.waste.reduce((sum, row) => sum + (Number(row.value_idr) || 0), 0);
}

/** Newest stored run that still carries its full envelope, or null. */
function latestEnvelopeRun() {
  const preferred = lastRun();
  if (preferred && preferred.envelope) return preferred;
  return session.runs.find((run) => run.envelope) || null;
}

/** Strict local-midnight date; never guesses at a malformed value. */
function recordedDate(iso) {
  const d = parseISODate(iso);
  return d ? dateOnly(d) : '—';
}

function severityBadge(severity) {
  const tone = severity === 'error' ? 'err'
    : severity === 'warning' ? 'warn'
    : 'info';
  return badge(String(severity || '—'), tone);
}

function patchLabel(patch) {
  if (!patch || typeof patch !== 'object') return '—';
  const keys = Object.keys(patch);
  if (!keys.length) return '—';
  return clamp(keys.map((k) => PATCH_LABEL[k] || k).join(', '), 60);
}

function releaseSubscriptions() {
  for (const off of unsubscribers.splice(0)) off();
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function clearAllButton() {
  return h('button.btn.btn--danger', {
    type: 'button',
    disabled: session.runs.length === 0,
    on: { click: clearAllRuns },
  }, icon('trash', { size: 15 }), ' Hapus semua riwayat');
}

function runsCard() {
  const runs = filter === 'optimize'
    ? session.runs.filter((run) => run.kind === 'optimize')
    : session.runs;

  return card({
    title: 'Riwayat optimasi',
    hint: 'Klik baris untuk membuka envelope hasil lengkap, termasuk JSON mentah yang bisa disalin.',
    body: [
      table({
        columns: [
          {
            key: 'created_at',
            label: 'Waktu',
            render: (row) => h('div', {},
              h('div', {}, dateOnly(row.created_at)),
              h('div.tiny.muted', {}, ago(row.created_at))),
          },
          {
            key: 'label',
            label: 'Label',
            render: (row) => row.label || 'Optimasi',
          },
          {
            key: 'status',
            label: 'Status',
            render: (row) => statusBadge(row.envelope || row),
          },
          {
            key: 'objective',
            label: 'Biaya',
            num: true,
            render: (row) => (row.objective === null || row.objective === undefined
              ? '—'
              : rupiah(row.objective)),
          },
          {
            key: 'message',
            label: 'Pesan',
            render: (row) => clamp(
              row.message || (row.envelope && row.envelope.message) || '',
              70,
            ),
          },
          {
            key: 'aksi',
            label: 'Aksi',
            // The row itself is clickable; the keydown/click handlers below
            // stop the button from triggering the row handler a second time.
            render: (row) => h('button.btn.btn--sm', {
              type: 'button',
              on: {
                keydown: (e) => {
                  if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
                },
                click: (e) => {
                  e.stopPropagation();
                  openRunDetail(row);
                },
              },
            }, 'Detail'),
          },
        ],
        rows: runs,
        rowKey: (row) => row.id,
        onRowClick: (row) => openRunDetail(row),
        empty: 'Belum ada riwayat optimasi. Jalankan optimasi untuk mencatat hasil pertama.',
        caption: 'Daftar riwayat optimasi yang tersimpan',
      }),
    ],
  });
}

function scenariosCard() {
  return card({
    title: 'Skenario tersimpan',
    hint: 'Perbandingan "bagaimana kalau" yang disimpan dari halaman Skenario.',
    body: [
      table({
        columns: [
          { key: 'name', label: 'Nama' },
          {
            key: 'created_at',
            label: 'Waktu',
            render: (row) => h('div', {},
              h('div', {}, dateOnly(row.created_at)),
              h('div.tiny.muted', {}, ago(row.created_at))),
          },
          { key: 'patch', label: 'Diubah', render: (row) => patchLabel(row.patch) },
          {
            key: 'result',
            label: 'Hasil',
            render: (row) => (row.result && typeof row.result.status === 'string'
              ? statusBadge(row.result)
              : '—'),
          },
          {
            key: 'aksi',
            label: 'Aksi',
            render: () => h('a.btn.btn--sm', { href: '#/scenarios' }, 'Buka'),
          },
        ],
        rows: session.scenarios,
        rowKey: (row) => row.id,
        empty: 'Belum ada skenario tersimpan. Buat satu di halaman Skenario.',
        caption: 'Daftar skenario tersimpan',
      }),
    ],
  });
}

function removeActualButton(kind, row) {
  return h('div.row-actions', {},
    h('button.iconbtn', {
      type: 'button',
      'aria-label': `Hapus catatan ${row.name}`,
      title: 'Hapus catatan',
      on: { click: () => confirmRemoveActual(kind, row) },
    }, icon('trash', { size: 15 })),
  );
}

function actualCard() {
  return card({
    title: 'Catatan aktualitas',
    hint: 'Pengukuran yang Anda catat sendiri — bukan perkiraan mesin.',
    body: [
      h('div.stack', {},
        h('h4', {}, 'Sampah nyata'),
        table({
          columns: [
            { key: 'recorded_on', label: 'Tanggal', render: (row) => recordedDate(row.recorded_on) },
            { key: 'name', label: 'Bahan' },
            { key: 'qty', label: 'Jumlah', num: true, render: (row) => num(row.qty) },
            { key: 'unit', label: 'Satuan' },
            { key: 'value_idr', label: 'Nilai', num: true, render: (row) => rupiah(row.value_idr) },
            { key: 'reason', label: 'Alasan' },
            { key: 'aksi', label: 'Hapus', render: (row) => removeActualButton('waste', row) },
          ],
          rows: session.waste,
          rowKey: (row) => row.id,
          empty: 'Belum ada catatan sampah. Catat dari halaman Sampah bila ada yang benar-benar terbuang.',
          caption: 'Catatan sampah nyata',
        }),
        h('p.muted.tiny', {}, 'Angka pada tabel ini dicatat pengguna, bukan perkiraan mesin.'),
      ),
      h('div.divider'),
      h('div.stack', {},
        h('h4', {}, 'Pengeluaran aktual'),
        table({
          columns: [
            { key: 'recorded_on', label: 'Tanggal', render: (row) => recordedDate(row.recorded_on) },
            { key: 'name', label: 'Bahan' },
            { key: 'qty', label: 'Jumlah', num: true, render: (row) => num(row.qty) },
            { key: 'unit', label: 'Satuan' },
            { key: 'amount_idr', label: 'Jumlah (Rp)', num: true, render: (row) => rupiah(row.amount_idr) },
            { key: 'note', label: 'Catatan' },
            { key: 'aksi', label: 'Hapus', render: (row) => removeActualButton('purchases', row) },
          ],
          rows: session.purchases,
          rowKey: (row) => row.id,
          empty: 'Belum ada pengeluaran tercatat. Catat belanja nyata dari halaman Anggaran.',
          caption: 'Catatan pengeluaran aktual',
        }),
        h('p.muted.tiny', {}, 'Angka pada tabel ini dicatat pengguna, bukan perkiraan mesin.'),
      ),
    ],
  });
}

function comparisonCard() {
  const found = latestEnvelopeRun();
  // Only meaningful with both sides present; the chart must never imply a
  // measurement that was never taken.
  if (!found || !session.purchases.length) return null;

  const summary = summarize(found.envelope);
  const pairs = [];

  if (summary.budget) {
    pairs.push({
      label: 'Total belanja',
      a: summary.budget.planned_cost_idr,
      b: actualSpendTotal(),
      aLabel: 'Rencana (mesin)',
      bLabel: 'Aktual (tercatat)',
      format: rupiah,
    });
  }
  if (session.waste.length && summary.metrics) {
    pairs.push({
      label: 'Sampah',
      a: summary.metrics.expired_value_idr,
      b: actualWasteTotal(),
      aLabel: 'Rencana (mesin)',
      bLabel: 'Aktual (tercatat)',
      format: rupiah,
    });
  }

  return card({
    title: 'Perbandingan rencana vs aktual',
    hint: 'Sisi mesin berasal dari optimasi terakhir; sisi aktual adalah jumlah catatan Anda.',
    body: [
      pairs.length
        ? compareBars({
            pairs,
            caption: 'Perbandingan rencana mesin terhadap catatan aktual rumah tangga',
          })
        : emptyState({
            iconName: 'flask',
            title: 'Envelope tanpa solusi',
            text: 'Optimasi terakhir tidak menghasilkan anggaran, jadi belum ada yang bisa dibandingkan.',
          }),
      h('p.muted.tiny', {},
        'Selisih bukan berarti mesin salah: sisi rencana adalah perkiraan berbasis data input, sisi aktual adalah uang dan bahan yang benar-benar terpakai.'),
    ],
  });
}

function buildSections() {
  const nodes = [];

  if (filter === 'all' || filter === 'optimize') nodes.push(runsCard());
  if (filter === 'all' || filter === 'scenarios') nodes.push(scenariosCard());

  if (filter === 'all' || filter === 'actual') {
    nodes.push(actualCard());
    const comparison = comparisonCard();
    if (comparison) nodes.push(comparison);
  }

  return nodes;
}

function renderSections() {
  if (!sectionsHost) return;
  mount(sectionsHost, ...buildSections());
}

// ---------------------------------------------------------------------------
// Run detail modal
// ---------------------------------------------------------------------------

function violationsTable(rows) {
  return table({
    compact: true,
    columns: [
      { key: 'code', label: 'Kode' },
      { key: 'field', label: 'Bidang' },
      { key: 'message', label: 'Pesan' },
      { key: 'severity', label: 'Tingkat', render: (row) => severityBadge(row.severity) },
    ],
    rows,
    rowKey: (row, i) => `${row.code}-${i}`,
    caption: 'Pelanggaran data input',
  });
}

function conflictsTable(rows) {
  return table({
    compact: true,
    columns: [
      { key: 'code', label: 'Kode' },
      { key: 'severity', label: 'Tingkat', render: (row) => severityBadge(row.severity) },
      { key: 'message', label: 'Pesan' },
      {
        key: 'involved',
        label: 'Terlibat',
        render: (row) => (Array.isArray(row.involved) ? row.involved.join(', ') : ''),
      },
      { key: 'suggestion', label: 'Saran' },
    ],
    rows,
    rowKey: (row, i) => `${row.code}-${i}`,
    caption: 'Konflik pada input',
  });
}

/**
 * Copies the pretty-printed envelope. The async Clipboard API needs a secure
 * context, so a selection + execCommand fallback keeps the button useful on
 * plain HTTP, and a toast tells the user to copy manually if both fail.
 */
async function copyJson(text, preNode) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      notify.ok('JSON disalin', 'Envelope hasil tersalin ke papan klip.');
      return;
    }
    throw new Error('Clipboard API tidak tersedia');
  } catch {
    try {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(preNode);
      selection.removeAllRanges();
      selection.addRange(range);
      if (document.execCommand && document.execCommand('copy')) {
        notify.ok('JSON disalin', 'Envelope hasil tersalin dari blok JSON.');
        return;
      }
    } catch {
      // Fall through to the manual instruction below.
    }
    notify.warn('Salin manual', 'Browser memblokir clipboard. Blok teks pada JSON lalu tekan Ctrl+C.');
  }
}

function openRunDetail(run) {
  const envelope = run.envelope;

  // Older or stripped records may not carry the envelope; say so instead of
  // rendering an empty verdict.
  if (!envelope) {
    const dlg = modal({
      title: `Detail hasil · ${run.label || 'Optimasi'}`,
      wide: true,
      body: [
        alert({
          tone: 'warn',
          title: 'Envelope tidak tersimpan',
          body: 'Riwayat ini tidak menyimpan envelope hasil lengkap, sehingga rincian mesin tidak dapat ditampilkan. Jalankan optimasi baru untuk mendapatkan rincian penuh.',
        }),
        h('p.muted.tiny', {}, 'Status tersimpan: ', statusBadge(run)),
      ],
      actions: [
        h('button.btn.btn--primary', { type: 'button', on: { click: () => dlg.close() } }, 'Tutup'),
      ],
    });
    return;
  }

  const summary = summarize(envelope);
  const json = JSON.stringify(envelope, null, 2);
  let preNode = null;

  const body = [
    verdict(envelope),
    kpi(
      stat('Belanja direncanakan', summary.budget ? rupiah(summary.budget.planned_cost_idr) : '—'),
      stat('Sisa anggaran', summary.budget ? rupiah(summary.budget.headroom_idr) : '—'),
      stat('Cakupan kebutuhan', summary.coverage ? pct(summary.coverage.covered_pct) : '—'),
      stat('Perkiraan sampah', summary.metrics ? rupiah(summary.metrics.expired_value_idr) : '—'),
    ),
    envelope.algorithm
      ? card({
          title: 'Algoritma yang dijalankan',
          body: [algorithmPanel(envelope.algorithm, { stats: envelope.stats })],
        })
      : null,
    summary.notes.length
      ? card({
          title: 'Penjelasan mesin',
          body: [notesList(summary.notes)],
        })
      : null,
    envelope.violations && envelope.violations.length
      ? card({
          title: `${envelope.violations.length} pelanggaran data input`,
          body: [violationsTable(envelope.violations)],
        })
      : null,
    envelope.conflicts && envelope.conflicts.length
      ? card({
          title: `${envelope.conflicts.length} konflik pada input`,
          body: [conflictsTable(envelope.conflicts)],
        })
      : null,
    h('details', {},
      h('summary', {}, 'JSON mentah — envelope lengkap'),
      h('pre.code', {
        ref: (node) => { preNode = node; },
        style: {
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all',
          maxHeight: '340px',
          overflow: 'auto',
          display: 'block',
          marginTop: '8px',
        },
      }, json),
    ),
  ];

  const dlg = modal({
    title: `Detail hasil · ${run.label || 'Optimasi'}`,
    wide: true,
    body,
    actions: [
      h('button.btn', {
        type: 'button',
        on: { click: () => copyJson(json, preNode) },
      }, icon('copy', { size: 15 }), ' Salin JSON'),
      h('button.btn.btn--primary', { type: 'button', on: { click: () => dlg.close() } }, 'Tutup'),
    ],
  });
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function confirmRemoveActual(kind, row) {
  const ok = await confirmDialog({
    title: kind === 'waste' ? 'Hapus catatan sampah' : 'Hapus catatan pengeluaran',
    message: `Hapus catatan "${row.name}" tanggal ${recordedDate(row.recorded_on)}?`,
    confirmLabel: 'Hapus',
    danger: true,
  });
  if (!ok) return;

  try {
    // `actual:changed` is emitted by removeActual and re-renders the sections.
    await removeActual(kind, row.id);
  } catch (err) {
    console.error('[OPTIMUS] hapus catatan aktual gagal', err);
    notify.err('Gagal menghapus catatan', err.message);
  }
}

async function clearAllRuns() {
  if (!session.runs.length) return;

  const ok = await confirmDialog({
    title: 'Hapus semua riwayat optimasi',
    message: `Hapus ${count(session.runs.length, 'riwayat optimasi')} yang tersimpan? `
      + 'Catatan aktualitas (sampah dan pengeluaran) tidak ikut terhapus.',
    confirmLabel: 'Hapus semua',
    danger: true,
  });
  if (!ok) return;

  try {
    // removeRun re-reads session.runs, so iterate over a snapshot of ids.
    const ids = session.runs.map((run) => run.id);
    for (const id of ids) await removeRun(id);
    notify.ok('Riwayat dihapus', `${count(ids.length, 'riwayat optimasi')} dihapus.`);
  } catch (err) {
    console.error('[OPTIMUS] hapus riwayat gagal', err);
    notify.err('Gagal menghapus riwayat', err.message);
  } finally {
    renderSections();
  }
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

export function render() {
  const profile = getProfile();

  const root = h('div.stack', {},
    pageHead({
      eyebrow: profile ? profile.name : 'OPTIMUS',
      title: 'Riwayat',
      sub: 'Semua optimasi, skenario tersimpan dan catatan aktualitas. Perkiraan mesin dan pengukuran nyata selalu ditampilkan terpisah.',
      actions: [clearAllButton()],
    }),
    h('div.row', {},
      segmented({
        items: FILTERS,
        value: filter,
        // Rebuild only the sections so the toggle keeps focus and scroll.
        onChange: (next) => {
          filter = next;
          renderSections();
        },
        label: 'Saring tampilan riwayat',
      }),
    ),
  );

  sectionsHost = h('div.stack', {});
  root.appendChild(sectionsHost);
  renderSections();
  return root;
}

export function onMount() {
  // The router re-runs onMount for the same route without calling cleanup,
  // so drop any previous subscriptions before adding new ones.
  releaseSubscriptions();
  unsubscribers.push(bus.on('run:completed', onRecordsChanged));
  unsubscribers.push(bus.on('actual:changed', onRecordsChanged));
}

function onRecordsChanged() {
  // Only touch the DOM while this route is the visible one.
  if (!sectionsHost) return;
  const ctx = currentRoute();
  if (ctx && ctx.path !== route) return;
  renderSections();
}

export function cleanup() {
  releaseSubscriptions();
  sectionsHost = null;
  filter = 'all';
}
