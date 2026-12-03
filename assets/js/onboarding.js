/**
 * Animated seven-step guided tour.
 *
 * The tour follows the real workflow — profile, inventory, budget, meal plan,
 * engine run, result and adjustment — and can be replayed from the header help
 * button, the dashboard or Settings. Completion is stored so it never
 * auto-opens twice.
 *
 * Each step pairs a short explanation with a small animated illustration of
 * what the screen does. The illustrations are decorative, never data: every
 * label is generic and nothing pretends to be a computed result.
 *
 * Motion is limited to this overlay. `prefers-reduced-motion` disables it
 * globally, and every animated element is visible by default so a failed
 * animation can never hide the content.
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
    scene: 'profil',
    chips: ['Anggota & porsi', 'Periode rencana', 'Anggaran belanja'],
  },
  {
    key: 'inventori',
    title: 'Inventori pintar',
    text: 'Catat stok yang benar-benar ada di rumah: nama, jumlah, satuan, harga beli, '
      + 'tanggal pembelian dan — hanya jika Anda tahu — tanggal kedaluwarsa. '
      + 'Aplikasi tidak pernah menebak tanggal kedaluwarsa.',
    route: 'inventory',
    routeLabel: 'Buka Inventori',
    scene: 'inventori',
    chips: ['Harga per satuan', 'Tanggal opsional', 'FEFO'],
  },
  {
    key: 'anggaran',
    title: 'Anggaran belanja',
    text: 'Masukkan harga per satuan untuk bahan yang belum Anda pegang. Harga berasal '
      + 'dari input Anda atau dataset contoh yang jelas berlabel dan bisa diedit — '
      + 'bukan harga pasar langsung. Anggaran menjadi batas keras.',
    route: 'budget',
    routeLabel: 'Buka Optimizer',
    scene: 'anggaran',
    chips: ['Harga editable', 'Batas keras', 'Program linier'],
  },
  {
    key: 'rencana',
    title: 'Rencana konsumsi',
    text: 'Susun menu per hari sendiri, atau biarkan perencana yang menyusunnya. '
      + 'Setiap slot menyebut bahan dan porsi, sehingga kebutuhan bahan dihitung '
      + 'dari rencana — bukan dari perkiraan kasar.',
    route: 'planner',
    routeLabel: 'Buka Perencana',
    scene: 'rencana',
    chips: ['Slot makan', 'Bahan & porsi', 'Kebutuhan terkumpul'],
  },
  {
    key: 'optimasi',
    title: 'Mesin Rust menjalankan optimasi',
    text: 'Tekan "Optimasi". Mesin Rust yang dikompilasi ke WebAssembly bekerja '
      + 'dalam tiga tahap: menyusun rencana, mengalokasikan stok dengan FEFO, '
      + 'lalu memecahkan program linier untuk belanja di bawah anggaran.',
    route: 'budget',
    routeLabel: 'Ke halaman optimasi',
    scene: 'optimasi',
    chips: ['Rencana', 'FEFO', 'Program linier'],
  },
  {
    key: 'hasil',
    title: 'Rencana, biaya, sisa dan sampah',
    text: 'Hasilnya berupa daftar belanja lengkap dengan biaya, sisa anggaran, cakupan '
      + 'kebutuhan, stok tersisa dan perkiraan bahan yang akan terbuang. Status '
      + '"Optimal" hanya muncul jika algoritma benar-benar membuktikannya.',
    route: 'budget',
    routeLabel: 'Lihat hasil',
    scene: 'hasil',
    chips: ['Biaya & sisa', 'Cakupan', 'Status solver'],
  },
  {
    key: 'penyesuaian',
    title: 'Penyesuaian & catatan aktual',
    text: 'Ubah anggaran, menu atau stok lalu jalankan ulang untuk membandingkan '
      + 'skenario. Setelah belanja dan makanan benar-benar terjadi, catat sampah '
      + 'nyata dan pengeluaran aktual — angka tercatat selalu dibedakan dari perkiraan.',
    route: 'waste',
    routeLabel: 'Buka Analisis Sampah',
    scene: 'penyesuaian',
    chips: ['Jalankan ulang', 'Skenario', 'Rencana vs aktual'],
  },
];

// ---------------------------------------------------------------------------
// Animated illustrations (decorative, aria-hidden)
// ---------------------------------------------------------------------------

function sceneShell(title, tag, body) {
  return h('div.tour__scene', { 'aria-hidden': 'true' },
    h('div.scene__head', {},
      h('span.scene__title', {}, title),
      h('span.scene__tag', {}, tag),
    ),
    h('div.scene__body', {}, ...body),
  );
}

function field(label, width, i) {
  return h('div.scene__field', { style: { animationDelay: `${i * 70}ms` } },
    h('span.scene__label', {}, label),
    h('span.scene__input', {},
      h('span.scene__fill', { style: { width: `${width}%` } }),
    ),
  );
}

function sceneProfil() {
  return sceneShell('Profil rumah tangga', 'Input', [
    field('Anggota rumah', 74, 0),
    field('Periode rencana', 52, 1),
    field('Anggaran belanja', 88, 2),
    field('Preferensi & pantang', 63, 3),
  ]);
}

function stockRow(name, tag, tone, i) {
  return h('div.scene__stock', {
    style: { animationDelay: `${i * 80}ms` },
    dataset: { fefo: i === 0 ? '1' : '0' },
  },
    h('span.scene__box', {}, icon('inventory', { size: 12 })),
    h('span.scene__stock-name', {}, name),
    h('span.scene__stock-tag', { dataset: { tone } }, tag),
  );
}

function sceneInventori() {
  return sceneShell('Stok di rumah', 'FEFO', [
    stockRow('Bahan A', 'terdekat', 'warn', 0),
    stockRow('Bahan B', 'aman', 'ok', 1),
    stockRow('Bahan C', 'tanpa tanggal', 'muted', 2),
    stockRow('Bahan D', 'aman', 'ok', 3),
  ]);
}

function meter(label, width, tone, i) {
  return h('div.scene__meter', { style: { animationDelay: `${i * 90}ms` } },
    h('div.scene__meter-head', {},
      h('span', {}, label),
      h('span.scene__meter-dot', { dataset: { tone } }),
    ),
    h('div.scene__track', {},
      h('span.scene__bar', { style: { width: `${width}%` }, dataset: { tone } }),
    ),
  );
}

function sceneAnggaran() {
  return sceneShell('Batas belanja', 'Program linier', [
    meter('Stok yang dipakai', 46, 'ok', 0),
    meter('Belanja baru', 34, 'accent', 1),
    meter('Sisa anggaran', 20, 'muted', 2),
  ]);
}

function sceneRencana() {
  const cells = Array.from({ length: 7 }, (_, i) =>
    h('div.scene__day', { style: { animationDelay: `${i * 65}ms` } },
      h('span.scene__day-label', {}, `H${i + 1}`),
      h('span.scene__slot'),
      h('span.scene__slot.scene__slot--mid'),
      h('span.scene__slot'),
    ));
  return sceneShell('Menu periode', 'Manual / otomatis', [
    h('div.scene__week', {}, ...cells),
  ]);
}

function sceneOptimasi() {
  const stages = ['Rencana', 'FEFO', 'Belanja'];
  return sceneShell('Tiga tahap', 'Rust → WASM', [
    h('div.scene__pipe', {},
      ...stages.flatMap((label, i) => {
        const node = h('div.scene__node', { style: { animationDelay: `${i * 180}ms` } },
          h('span.scene__node-no', {}, String(i + 1).padStart(2, '0')),
          h('span', {}, label),
        );
        if (i === stages.length - 1) return [node];
        return [node, h('span.scene__link', {},
          h('span.scene__runner', { style: { animationDelay: `${i * 180 + 90}ms` } }),
        )];
      }),
    ),
    h('div.scene__status', {},
      h('span.scene__status-dot'),
      h('span', {}, 'Hasil dibaca dari solver, bukan dikarang'),
    ),
  ]);
}

function metric(label, width, i) {
  return h('div.scene__metric', { style: { animationDelay: `${i * 70}ms` } },
    h('span.scene__metric-label', {}, label),
    h('div.scene__track', {},
      h('span.scene__bar', { style: { width: `${width}%` } }),
    ),
  );
}

function sceneHasil() {
  return sceneShell('Ringkasan hasil', 'Terverifikasi', [
    metric('Daftar belanja', 80, 0),
    metric('Sisa anggaran', 38, 1),
    metric('Cakupan kebutuhan', 68, 2),
    metric('Perkiraan sampah', 24, 3),
  ]);
}

function scenePenyesuaian() {
  return sceneShell('Rencana vs aktual', 'Siklus', [
    meter('Rencana', 72, 'muted', 0),
    meter('Aktual', 58, 'accent', 1),
    h('div.scene__status.scene__status--ok', {},
      h('span.scene__status-dot', { dataset: { tone: 'ok' } }),
      h('span', {}, 'Selisih dicatat, keputusan berikutnya lebih akurat'),
    ),
  ]);
}

const SCENES = {
  profil: sceneProfil,
  inventori: sceneInventori,
  anggaran: sceneAnggaran,
  rencana: sceneRencana,
  optimasi: sceneOptimasi,
  hasil: sceneHasil,
  penyesuaian: scenePenyesuaian,
};

// ---------------------------------------------------------------------------
// Tour state and helpers
// ---------------------------------------------------------------------------

let index = 0;
let direction = 'in';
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
  } else if (event.key === 'Home') {
    event.preventDefault();
    goTo(0);
  } else if (event.key === 'End') {
    event.preventDefault();
    goTo(STEPS.length - 1);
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
  const { stage, progress, track, actions, counter } = overlayNodes;

  stage.dataset.dir = direction;
  clear(stage);
  stage.append(
    h('div.tour__copy', {},
      h('p.tour__kicker', {}, `Langkah ${index + 1} dari ${STEPS.length}`),
      h('h2.tour__title#tour-title', {}, step.title),
      h('p.tour__text', {}, step.text),
      h('ul.tour__chips', {},
        ...step.chips.map((chip) => h('li.tour__chip', {}, chip)),
      ),
      h('div.tour__route', {},
        h('a.btn.btn--primary.btn--sm', {
          href: `#/${step.route}`,
          on: { click: () => finish(true, true) },
        }, icon('arrowRight', { size: 14 }), ` ${step.routeLabel}`),
      ),
    ),
    (SCENES[step.scene] || SCENES.profil)(),
  );

  // Segmented progress. Completed segments stay filled so the tour reads as
  // a path, while the current segment animates in.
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

  if (counter) counter.textContent = `${String(index + 1).padStart(2, '0')} / ${String(STEPS.length).padStart(2, '0')}`;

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
  direction = 'next';
  render();
  focusPanel();
}

function prev() {
  if (index <= 0) return;
  index -= 1;
  direction = 'prev';
  render();
  focusPanel();
}

function goTo(target) {
  const clamped = Math.max(0, Math.min(target, STEPS.length - 1));
  if (clamped === index) return;
  direction = clamped > index ? 'next' : 'prev';
  index = clamped;
  render();
  focusPanel();
}

function focusPanel() {
  if (!overlayNodes) return;
  const title = overlayNodes.panel.querySelector('.tour__title');
  if (title) {
    title.setAttribute('tabindex', '-1');
    title.focus({ preventScroll: true });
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
  direction = 'in';
  opener = document.activeElement;

  const progress = h('div.tour__progress', { 'aria-hidden': 'true' });
  const stage = h('div.tour__stage', {
    role: 'region',
    'aria-label': 'Isi panduan',
    'aria-live': 'polite',
  });
  const track = h('div.tour__track', { 'aria-label': 'Pilih langkah' });
  const actions = h('div.tour__actions');
  const counter = h('span.tour__count');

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
      h('div.tour__head-end', {},
        counter,
        h('button.iconbtn', {
          type: 'button',
          'aria-label': 'Tutup tutorial',
          title: 'Tutup',
          on: { click: () => finish(false) },
        }, icon('close', { size: 16 })),
      ),
    ),
    progress,
    stage,
    h('div.tour__foot', {},
      h('div.tour__foot-left', {},
        track,
        h('span.tour__hint', {}, '← → pindah · Esc tutup'),
      ),
      actions,
    ),
  );

  const scrim = h('div.tour__scrim', { on: { click: () => finish(false) } });

  document.body.appendChild(scrim);
  document.body.appendChild(panel);
  document.addEventListener('keydown', onKey, true);

  overlayNodes = { scrim, panel, progress, stage, track, actions, counter };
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
