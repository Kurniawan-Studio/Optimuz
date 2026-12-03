/**
 * Seven-step guided tour — deliberately short.
 *
 * The tour answers one question per step: what is this screen for? It can be
 * replayed from the header help button or Settings, and completion is stored
 * so it never auto-opens twice.
 *
 * The card is intentionally plain: one icon, one heading, one short paragraph
 * and one optional shortcut. Motion is limited to a short entrance and a
 * direction-aware slide; `prefers-reduced-motion` disables all of it.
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
    title: 'Isi profil rumah tangga',
    text: 'Jumlah orang, lama periode, porsi makan, dan anggaran. Semua bisa diubah kapan saja.',
    icon: 'profile',
    route: 'profile',
    routeLabel: 'Buka Profil',
  },
  {
    key: 'inventori',
    title: 'Catat stok di rumah',
    text: 'Bahan, jumlah, harga, dan tanggal kedaluwarsa. Tanggal boleh dikosongkan jika tidak tahu.',
    icon: 'inventory',
    route: 'inventory',
    routeLabel: 'Buka Inventori',
  },
  {
    key: 'anggaran',
    title: 'Tentukan harga bahan',
    text: 'Harga berasal dari input Anda, bukan harga pasar. Anggaran menjadi batas belanja.',
    icon: 'budget',
    route: 'budget',
    routeLabel: 'Buka Hitung',
  },
  {
    key: 'rencana',
    title: 'Susun menu',
    text: 'Atur menu sendiri atau biarkan aplikasi menyusunnya. Bahan dihitung dari menu ini.',
    icon: 'planner',
    route: 'planner',
    routeLabel: 'Buka Perencana',
  },
  {
    key: 'optimasi',
    title: 'Tekan Hitung',
    text: 'Mesin Rust menghitung rencana, memakai stok lebih dulu, lalu menyusun belanja.',
    icon: 'play',
    route: 'budget',
    routeLabel: 'Hitung sekarang',
  },
  {
    key: 'hasil',
    title: 'Baca hasilnya',
    text: 'Daftar belanja, sisa anggaran, cakupan kebutuhan, dan perkiraan sampah.',
    icon: 'check',
    route: 'budget',
    routeLabel: 'Lihat hasil',
  },
  {
    key: 'penyesuaian',
    title: 'Catat yang nyata',
    text: 'Setelah belanja terjadi, catat pengeluaran dan sampah aktual. Lalu hitung ulang.',
    icon: 'edit',
    route: 'waste',
    routeLabel: 'Catat aktual',
  },
];

// ---------------------------------------------------------------------------
// Tour state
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
  const { stage, counter, actions } = overlayNodes;

  stage.dataset.dir = direction;
  clear(stage);
  stage.append(
    h('div.tour__visual', { 'aria-hidden': 'true' },
      h('span.tour__icon', {}, icon(step.icon, { size: 26 })),
    ),
    h('div.tour__copy', {},
      h('h2.tour__title#tour-title', {}, step.title),
      h('p.tour__text', {}, step.text),
      h('div.tour__route', {},
        h('a.tour__link', { href: `#/${step.route}`, on: { click: () => finish(true, true) } },
          step.routeLabel,
          icon('arrowRight', { size: 13 }),
        ),
      ),
    ),
  );

  if (counter) counter.textContent = `${index + 1} / ${STEPS.length}`;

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
    }, index === STEPS.length - 1 ? 'Selesai' : 'Lanjut',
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
 * Opens the tour.
 * @param {{restart?: boolean, from?: number}} [opts] `restart` replays from
 * step one even when the tour has already been completed.
 */
export function openOnboarding({ restart = false, from = 0 } = {}) {
  if (overlayNodes) return;

  index = Math.max(0, Math.min(from, STEPS.length - 1));
  direction = 'in';
  opener = document.activeElement;

  const stage = h('div.tour__stage', {
    role: 'region',
    'aria-label': 'Isi panduan',
    'aria-live': 'polite',
  });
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
          h('div.tour__brand-name', {}, 'Panduan singkat'),
          h('div.tour__brand-sub', {}, 'OPTIMUS'),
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
    stage,
    h('div.tour__foot', {}, actions),
  );

  const scrim = h('div.tour__scrim', { on: { click: () => finish(false) } });

  document.body.appendChild(scrim);
  document.body.appendChild(panel);
  document.addEventListener('keydown', onKey, true);

  overlayNodes = { scrim, panel, stage, actions, counter };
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
