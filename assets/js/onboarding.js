/**
 * Animated seven-step guided tour.
 *
 * This replaces the former static tutorial modal. The tour still follows the
 * real workflow — profile, inventory, budget, meal plan, engine run, result
 * and adjustment — and can be replayed from the header help button or from
 * Settings. Completion is stored so it never auto-opens twice.
 *
 * Motion is deliberately limited to the tour: a short entrance, a gentle
 * step transition and a progress fill. The global `prefers-reduced-motion`
 * rule disables all of it for users who ask for less motion.
 */

import { h, clear } from './ui/dom.js';
import { icon } from './ui/icons.js';
import { getFlag, setFlag, SETTINGS } from './core/session.js';
import { navigate } from './core/router.js';

const STORAGE_KEY = SETTINGS.TUTORIAL_DONE;

/** The seven workflow steps, in the order the specification defines them. */
export const STEPS = [
  {
    key: 'profil',
    title: 'Profil rumah tangga',
    text: 'Mulai dari jumlah anggota, panjang periode, porsi makan dan anggaran. '
      + 'Preferensi serta daftar pantang juga diatur di sini, dan semua bisa diubah kapan saja.',
    route: 'profile',
    routeLabel: 'Buka Profil',
    visualLabel: 'Input yang mengikat perhitungan',
    visualKind: 'list',
    points: ['Jumlah anggota & porsi', 'Periode rencana', 'Anggaran belanja', 'Preferensi & pantang'],
    note: 'Tanpa profil, mesin tidak punya batas yang bisa dihitung.',
  },
  {
    key: 'inventori',
    title: 'Inventori pintar',
    text: 'Catat stok yang benar-benar ada di rumah: nama, jumlah, satuan, harga beli, '
      + 'tanggal pembelian dan — hanya jika Anda tahu — tanggal kedaluwarsa. '
      + 'Aplikasi tidak pernah menebak tanggal kedaluwarsa.',
    route: 'inventory',
    routeLabel: 'Buka Inventori',
    visualLabel: 'Data stok nyata',
    visualKind: 'list',
    points: ['Nama & jumlah bahan', 'Harga per satuan', 'Tanggal kedaluwarsa (opsional)', 'FEFO: yang paling dekat dipakai dulu'],
    note: 'Tanpa tanggal, bahan ditandai "tanpa tanggal" dan tidak dihitung sebagai sampah.',
  },
  {
    key: 'anggaran',
    title: 'Anggaran belanja',
    text: 'Masukkan harga per satuan untuk bahan yang belum Anda pegang. Harga berasal '
      + 'dari input Anda atau dataset contoh yang jelas berlabel dan bisa diedit — '
      + 'bukan harga pasar langsung. Anggaran menjadi batas keras.',
    route: 'budget',
    routeLabel: 'Buka Optimizer',
    visualLabel: 'Harga → batas belanja',
    visualKind: 'flow',
    points: ['Harga input / dataset contoh', 'Batas anggaran', 'Program linier belanja'],
    note: 'Jika anggaran tidak cukup, mesin menjelaskan kekurangannya — bukan mengarang angka.',
  },
  {
    key: 'rencana',
    title: 'Rencana konsumsi',
    text: 'Susun menu per hari sendiri, atau biarkan perencana yang menyusunnya. '
      + 'Setiap slot menyebut bahan dan porsi, sehingga kebutuhan bahan dihitung '
      + 'dari rencana — bukan dari perkiraan kasar.',
    route: 'planner',
    routeLabel: 'Buka Perencana',
    visualLabel: 'Menu → kebutuhan bahan',
    visualKind: 'flow',
    points: ['Slot makan per hari', 'Bahan & jumlah per porsi', 'Kebutuhan bahan terkumpul'],
    note: 'Menu manual ditandai "manual" dan dipakai apa adanya.',
  },
  {
    key: 'optimasi',
    title: 'Mesin Rust menjalankan optimasi',
    text: 'Tekan "Optimasi". Mesin Rust yang dikompilasi ke WebAssembly bekerja '
      + 'dalam tiga tahap: menyusun rencana, mengalokasikan stok dengan FEFO, '
      + 'lalu memecahkan program linier untuk belanja di bawah anggaran.',
    route: 'budget',
    routeLabel: 'Ke halaman optimasi',
    visualLabel: 'Tiga tahap di peramban',
    visualKind: 'flow',
    points: ['Rencana greedy', 'Alokasi FEFO', 'Program linier', 'Hasil terverifikasi'],
    note: 'Tidak ada angka yang diarang di sisi web.',
  },
  {
    key: 'hasil',
    title: 'Rencana, biaya, sisa dan sampah',
    text: 'Hasilnya berupa daftar belanja lengkap dengan biaya, sisa anggaran, cakupan '
      + 'kebutuhan, stok tersisa dan perkiraan bahan yang akan terbuang. Status '
      + '"Optimal" hanya muncul jika algoritma benar-benar membuktikannya.',
    route: 'budget',
    routeLabel: 'Lihat hasil',
    visualLabel: 'Yang dibaca dari hasil',
    visualKind: 'list',
    points: ['Daftar belanja & biaya', 'Sisa anggaran', 'Cakupan kebutuhan', 'Perkiraan sampah'],
    note: 'Hasil heuristik ditandai "Layak", bukan "Optimal".',
  },
  {
    key: 'penyesuaian',
    title: 'Penyesuaian & catatan aktual',
    text: 'Ubah anggaran, menu atau stok lalu jalankan ulang untuk membandingkan '
      + 'skenario. Setelah belanja dan makanan benar-benar terjadi, catat sampah '
      + 'nyata dan pengeluaran aktual — angka tercatat selalu dibedakan dari perkiraan.',
    route: 'waste',
    routeLabel: 'Buka Analisis Sampah',
    visualLabel: 'Siklus perbaikan',
    visualKind: 'flow',
    points: ['Ubah data / anggaran', 'Jalankan ulang', 'Bandingkan skenario', 'Catat aktual'],
    note: 'Rencana vs aktual dipisahkan agar keputusan berikutnya lebih akurat.',
  },
];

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

function visualFor(step) {
  const rows = step.points.map((point, i) =>
    h('div', {
      class: step.visualKind === 'flow' ? 'tour__flow-step' : 'tour__point',
      style: { animationDelay: `${i * 55}ms` },
    },
      h('span.tour__point-no', {}, String(i + 1).padStart(2, '0')),
      h('span', {}, point),
    ));

  return h('aside.tour__visual', { 'aria-label': 'Ilustrasi langkah' },
    h('div.tour__visual-head', {},
      h('span.tour__tag', {}, 'Alur'),
      h('span.tour__visual-label', {}, step.visualLabel),
    ),
    h(step.visualKind === 'flow' ? 'div.tour__flow' : 'div.tour__points', {}, ...rows),
    h('p.tour__note', {}, step.note),
  );
}

function render() {
  if (!overlayNodes) return;
  const step = STEPS[index];
  const { stage, progress, track, actions } = overlayNodes;

  clear(stage);
  stage.append(
    h('div.tour__copy', {},
      h('p.tour__kicker', {}, `Langkah ${index + 1} dari ${STEPS.length}`),
      h('h2.tour__title#tour-title', {}, step.title),
      h('p.tour__text', {}, step.text),
      h('div.tour__route', {},
        h('a.btn.btn--primary.btn--sm', {
          href: `#/${step.route}`,
          on: { click: () => finish(true, true) },
        }, icon('arrowRight', { size: 14 }), ` ${step.routeLabel}`),
      ),
    ),
    visualFor(step),
  );

  // Segmented progress. The active segment animates in; completed segments
  // stay filled so the tour reads as a path, not a carousel.
  clear(progress);
  STEPS.forEach((_, i) => {
    progress.appendChild(h('i', {
      dataset: { state: i < index ? 'done' : i === index ? 'active' : 'next' },
    }));
  });

  // Clickable step track, useful after the first playthrough.
  clear(track);
  STEPS.forEach((s, i) => {
    track.appendChild(h('button.tour__step', {
      type: 'button',
      'aria-label': `Langkah ${i + 1}: ${s.title}`,
      'aria-current': i === index ? 'step' : undefined,
      dataset: { active: i === index ? '1' : '0', done: i < index ? '1' : '0' },
      on: { click: () => goTo(i) },
    }, String(i + 1).padStart(2, '0')));
  });

  clear(actions);
  actions.append(
    h('button.btn.btn--sm', {
      type: 'button',
      disabled: index === 0,
      on: { click: prev },
    }, icon('arrowLeft', { size: 14 }), ' Sebelumnya'),
    h('button.btn.btn--primary.btn--sm', {
      type: 'button',
      on: { click: () => (index === STEPS.length - 1 ? finish(true) : next()) },
    }, index === STEPS.length - 1 ? 'Selesai' : 'Berikutnya',
      icon(index === STEPS.length - 1 ? 'check' : 'arrowRight', { size: 14 })),
  );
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

function goTo(target) {
  index = Math.max(0, Math.min(target, STEPS.length - 1));
  render();
  focusPanel();
}

function focusPanel() {
  if (!overlayNodes) return;
  const title = overlayNodes.panel.querySelector('.tour__title');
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
 * Opens the animated tour.
 * @param {{restart?: boolean, from?: number}} [opts] `restart` replays from
 * step one even when the tour has already been completed.
 */
export function openOnboarding({ restart = false, from = 0 } = {}) {
  if (overlayNodes) return;

  index = Math.max(0, Math.min(from, STEPS.length - 1));
  opener = document.activeElement;

  const progress = h('div.tour__progress', { 'aria-hidden': 'true' });
  const stage = h('div.tour__stage', {
    role: 'region',
    'aria-label': 'Isi panduan',
    'aria-live': 'polite',
  });
  const track = h('div.tour__track', { 'aria-label': 'Pilih langkah' });
  const actions = h('div.tour__actions');

  const panel = h('div.tut.tour', {
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'tour-title',
  },
    h('div.tour__head', {},
      h('div.tour__brand', {},
        h('div.tour__brand-mark', {}, icon('book', { size: 16 })),
        h('div', {},
          h('div.tour__brand-name', {}, 'OPTIMUS'),
          h('div.tour__brand-sub', {}, 'Panduan interaktif'),
        ),
      ),
      h('button.iconbtn', {
        type: 'button',
        'aria-label': 'Tutup tutorial',
        title: 'Tutup',
        on: { click: () => finish(false) },
      }, icon('close', { size: 16 })),
    ),
    progress,
    stage,
    h('div.tour__foot', {}, track, actions),
  );

  const scrim = h('div.tour__scrim', { on: { click: () => finish(false) } });

  document.body.appendChild(scrim);
  document.body.appendChild(panel);
  document.addEventListener('keydown', onKey, true);

  overlayNodes = { scrim, panel, progress, stage, track, actions };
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
