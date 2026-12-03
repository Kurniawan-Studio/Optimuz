/**
 * Seven-step onboarding tour with a permanent replay entry point.
 *
 * The tour explains the actual workflow rather than advertising features:
 * each step names the screen it lives on and links straight to it. It can be
 * reopened at any time from the header help button or from Settings, and the
 * completion flag is stored so it never auto-opens twice.
 */

import { h, clear, $ } from './ui/dom.js';
import { icon } from './ui/icons.js';
import { getFlag, setFlag, SETTINGS } from './core/session.js';
import { navigate } from './core/router.js';

const STORAGE_KEY = SETTINGS.TUTORIAL_DONE;

/** The seven workflow steps, in the order the specification defines them. */
export const STEPS = [
  {
    key: 'profil',
    title: '1 · Profil rumah tangga',
    text: 'Isi jumlah orang, panjang periode rencana, jumlah makanan per hari dan '
      + 'total anggaran belanja. Preferensi dan daftar pantang (eksklusi) juga '
      + 'diatur di sini, dan semuanya bisa diubah kapan saja.',
    route: 'profile',
    routeLabel: 'Buka Profil Rumah Tangga',
    demo: () => demoRows([
      ['Jumlah orang', '4'],
      ['Periode rencana', '7 hari'],
      ['Anggaran periode', 'Rp 500.000'],
    ]),
  },
  {
    key: 'inventori',
    title: '2 · Inventori pintar',
    text: 'Catat stok yang benar-benar ada di rumah: nama bahan, jumlah, satuan, '
      + 'harga beli, tanggal pembelian dan — hanya jika Anda tahu — tanggal '
      + 'kedaluwarsa. Aplikasi tidak pernah menebak tanggal kedaluwarsa; tanpa '
      + 'tanggal, bahan ditandai "tanpa tanggal" dan tidak dihitung sebagai sampah.',
    route: 'inventory',
    routeLabel: 'Buka Inventori Pintar',
    demo: () => demoRows([
      ['Telur', '10 butir · kedaluwarsa 9 hari lagi'],
      ['Bayam', '3 ikat · kedaluwarsa 2 hari lagi'],
      ['Beras', '8 kg · tanpa tanggal'],
    ]),
  },
  {
    key: 'anggaran',
    title: '3 · Anggaran belanja',
    text: 'Masukkan harga per satuan untuk bahan yang belum Anda pegang. Harga '
      + 'berasal dari input Anda atau dari dataset contoh yang jelas berlabel dan '
      + 'bisa diedit — bukan harga pasar langsung. Anggaran menjadi batas keras '
      + 'pada perhitungan belanja.',
    route: 'budget',
    routeLabel: 'Buka Optimizer Anggaran',
    demo: () => demoRows([
      ['Beras', 'Rp 14.000 / kg'],
      ['Telur', 'Rp 2.000 / butir'],
      ['Anggaran', 'Rp 500.000'],
    ]),
  },
  {
    key: 'rencana',
    title: '4 · Rencana konsumsi 7 hari',
    text: 'Susun menu per hari sendiri, atau biarkan perencana yang menyusunnya. '
      + 'Setiap slot makanan menyebut bahan dan jumlah per porsi, sehingga '
      + 'kebutuhan bahan dihitung dari rencana — bukan dari perkiraan kasar.',
    route: 'planner',
    routeLabel: 'Buka Perencana Konsumsi',
    demo: () => demoRows([
      ['Hari 1 · Sarapan', 'Nasi putih · 4 porsi'],
      ['Hari 1 · Makan siang', 'Telur orak-arik · 4 porsi'],
      ['Hari 1 · Makan malam', 'Sayur sup · 4 porsi'],
    ]),
  },
  {
    key: 'optimasi',
    title: '5 · Optimasi dijalankan di Rust',
    text: 'Tekan "Optimasi". Mesin Rust yang dikompilasi ke WebAssembly yang '
      + 'mengerjakan tiga tahap: menyusun rencana, mengalokasikan stok dengan '
      + 'metode FEFO (kedaluwarsa dulu), lalu memecahkan program linier untuk '
      + 'belanja di bawah anggaran. Tidak ada angka yang diarang di sisi web.',
    route: 'budget',
    routeLabel: 'Ke halaman optimasi',
    demo: () => demoFlow(),
  },
  {
    key: 'hasil',
    title: '6 · Rencana, biaya, sisa dan sampah',
    text: 'Hasilnya berupa daftar belanja lengkap dengan biaya, sisa anggaran, '
      + 'cakupan kebutuhan, stok tersisa dan perkiraan bahan yang akan kedaluwarsa '
      + 'terbuang. Status "Optimal" hanya muncul jika algoritma benar-benar '
      + 'membuktikannya; hasil heuristik ditandai "Layak".',
    route: 'budget',
    routeLabel: 'Lihat hasil optimasi',
    demo: () => demoRows([
      ['Status', 'Layak (heuristik)'],
      ['Belanja direncanakan', 'Rp 104.160'],
      ['Sisa anggaran', 'Rp 395.840'],
      ['Perkiraan sampah', 'Rp 0'],
    ]),
  },
  {
    key: 'penyesuaian',
    title: '7 · Penyesuaian dan catatan aktual',
    text: 'Ubah anggaran, menu atau stok lalu jalankan ulang untuk membandingkan '
      + 'skenario. Setelah belanja dan makanan benar-benar terjadi, catat sampah '
      + 'nyata dan pengeluaran aktual pada halaman Sampah dan Riwayat — angka '
      + 'tercatat selalu dibedakan dari perkiraan mesin.',
    route: 'waste',
    routeLabel: 'Buka Analisis Sampah',
    demo: () => demoRows([
      ['Skenario A', 'Rp 104.160 · cakupan 100%'],
      ['Skenario B', 'Rp 88.400 · cakupan 92%'],
      ['Sampah tercatat', 'Rp 5.000 (nyata)'],
    ]),
  },
];

// ---------------------------------------------------------------------------
// Demo fragments
// ---------------------------------------------------------------------------

function demoRows(rows) {
  return h('div.stack.stack--tight', {}, ...rows.map(([k, v]) =>
    h('div.row.row--between.tiny', {},
      h('span.muted', {}, k),
      h('span.mono', {}, v),
    )));
}

/** A tiny three-stage pipeline picture for the engine step. */
function demoFlow() {
  const stage = (label, detail) => h('div', {
    style: {
      flex: '1', padding: '8px 10px', border: '1px solid var(--border)',
      borderRadius: '6px', background: 'var(--bg)', minWidth: '0',
    },
  },
    h('div', { style: { fontWeight: '600', fontSize: '12px' } }, label),
    h('div.muted', { style: { fontSize: '11px' } }, detail),
  );

  const arrow = () => h('span', {
    style: { color: 'var(--text-3)', fontSize: '13px' },
    'aria-hidden': 'true',
  }, '→');

  return h('div.row', { style: { gap: '6px', alignItems: 'stretch' } },
    stage('Rencana', 'perencana greedy'),
    arrow(),
    stage('FEFO', 'kedaluwarsa dulu'),
    arrow(),
    stage('Belanja', 'program linier'),
  );
}

// ---------------------------------------------------------------------------
// Tour UI
// ---------------------------------------------------------------------------

let index = 0;
let overlayNodes = null;
let opener = null;

async function markSeen(value) {
  try {
    await setFlag(STORAGE_KEY, value);
  } catch (err) {
    console.error('[OPTIMUS] gagal menyimpan status tutorial', err);
  }
}

export async function hasSeenOnboarding() {
  try {
    return (await getFlag(STORAGE_KEY, false)) === true;
  } catch {
    return false;
  }
}

function teardown() {
  if (!overlayNodes) return;
  overlayNodes.scrim.remove();
  overlayNodes.panel.remove();
  document.removeEventListener('keydown', onKey, true);
  overlayNodes = null;
  if (opener && typeof opener.focus === 'function') opener.focus();
  opener = null;
}

function onKey(event) {
  if (!overlayNodes) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    finish(false);
    return;
  }
  if (event.key === 'ArrowRight') {
    event.preventDefault();
    next();
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault();
    prev();
  } else if (event.key === 'Tab') {
    trap(event);
  }
}

function trap(event) {
  const items = Array.from(overlayNodes.panel.querySelectorAll(
    'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
  )).filter((n) => n.offsetParent !== null);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function render() {
  if (!overlayNodes) return;
  const step = STEPS[index];
  const body = overlayNodes.body;
  clear(body);

  body.appendChild(h('p.tut__step', {}, `Langkah ${index + 1} dari ${STEPS.length}`));
  body.appendChild(h('h2.tut__title', {}, step.title));
  body.appendChild(h('p.tut__text', {}, step.text));

  const demo = step.demo();
  demo.classList.add('tut__demo');
  body.appendChild(demo);

  // Progress bars.
  clear(overlayNodes.progress);
  STEPS.forEach((_, i) => {
    overlayNodes.progress.appendChild(h('i', { dataset: { on: i <= index ? '1' : '0' } }));
  });

  // Dots.
  clear(overlayNodes.dots);
  STEPS.forEach((_, i) => {
    overlayNodes.dots.appendChild(h('i', { dataset: { on: i === index ? '1' : '0' } }));
  });

  clear(overlayNodes.nav);
  overlayNodes.nav.appendChild(h('button.btn.btn--ghost.btn--sm', {
    type: 'button',
    disabled: index === 0,
    on: { click: prev },
  }, 'Sebelumnya'));

  overlayNodes.nav.appendChild(h('a.btn.btn--sm', {
    href: `#/${step.route}`,
    on: { click: () => finish(true, true) },
  }, step.routeLabel));

  overlayNodes.nav.appendChild(h('button.btn.btn--primary.btn--sm', {
    type: 'button',
    on: { click: () => (index === STEPS.length - 1 ? finish(true) : next()) },
  }, index === STEPS.length - 1 ? 'Selesai' : 'Berikutnya'));
}

function next() {
  if (index >= STEPS.length - 1) return;
  index += 1;
  render();
  focusPanel();
}

function prev() {
  if (index <= 0) return;
  index -= 1;
  render();
  focusPanel();
}

function focusPanel() {
  if (!overlayNodes) return;
  const title = overlayNodes.panel.querySelector('.tut__title');
  if (title) {
    title.setAttribute('tabindex', '-1');
    title.focus();
  }
}

function finish(complete, navigateAfter = false) {
  const target = navigateAfter ? STEPS[index].route : null;
  teardown();
  if (complete) markSeen(true);
  if (target) navigate(target);
}

/**
 * Opens the tour.
 * @param {{restart?: boolean, from?: number}} [opts] `restart` replays from
 * step one even when the tour has already been completed.
 */
export function openOnboarding({ restart = false, from = 0 } = {}) {
  if (overlayNodes) return;

  index = Math.max(0, Math.min(from, STEPS.length - 1));
  opener = document.activeElement;

  const progress = h('div.tut__progress', { 'aria-hidden': 'true' });
  const body = h('div.tut__body', { role: 'region', 'aria-label': 'Isi langkah tutorial' });
  const dots = h('div.tut__dots', { 'aria-hidden': 'true' });
  const nav = h('div.row', { style: { gap: '8px' } });

  const panel = h('div.tut', {
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': 'Tutorial OPTIMUS',
  },
    progress,
    body,
    h('div.tut__foot', {},
      dots,
      nav,
      h('button.iconbtn', {
        type: 'button',
        'aria-label': 'Tutup tutorial',
        title: 'Tutup',
        on: { click: () => finish(false) },
      }, icon('close', { size: 16 })),
    ),
  );

  const scrim = h('div.tut__scrim', { on: { click: () => finish(false) } });

  document.body.appendChild(scrim);
  document.body.appendChild(panel);
  document.addEventListener('keydown', onKey, true);

  overlayNodes = { scrim, panel, progress, body, dots, nav };
  render();
  focusPanel();

  if (restart) markSeen(true);
}

/** Closes the tour if it is open (used when a module needs the screen back). */
export function closeOnboarding() {
  if (overlayNodes) finish(false);
}

/** Count of steps, for the Settings page to display. */
export const STEP_COUNT = STEPS.length;
