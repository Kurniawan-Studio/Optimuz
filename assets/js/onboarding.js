/**
 * Guided tour — seven steps that actually move the user through the app.
 *
 * Instead of a static card the user has to read, every step navigates to the
 * real screen and surrounds the visible control with an animated spotlight.
 * The page is never scrolled for the user: on small screens the card docks at
 * the bottom and the ring uses only the space above it.
 *
 * The user can still press Lanjut/Sebelumnya or the arrow keys, but the tour
 * itself is what brings them to each feature.
 *
 * Exports are stable: STEPS, STEP_COUNT, hasSeenOnboarding, openOnboarding,
 * closeOnboarding. The `.tut` dialog and Lanjut/Selesai buttons remain so the
 * existing UI tests keep working.
 */

import { h, clear } from './ui/dom.js';
import { icon } from './ui/icons.js';
import { getFlag, setFlag, SETTINGS } from './core/session.js';
import { navigate, currentRoute } from './core/router.js';

const STORAGE_KEY = SETTINGS.TUTORIAL_DONE;

/** The seven workflow steps, in the order the specification defines them. */
export const STEPS = [
  {
    key: 'profil',
    title: 'Data rumah',
    text: 'Isi jumlah orang, lama hari, dan uang belanja. Ini dasar semua hitungan.',
    icon: 'profile',
    route: 'profile',
    target: 'input[name="household_size"], #view form, #view .card',
    routeLabel: 'Buka Profil',
  },
  {
    key: 'inventori',
    title: 'Bahan di rumah',
    text: 'Catat bahan yang sudah ada. Tanggal kedaluwarsa boleh dikosongkan.',
    icon: 'inventory',
    route: 'inventory',
    target: '#inv-add, #view .card',
    routeLabel: 'Buka Inventori',
  },
  {
    key: 'harga',
    title: 'Harga bahan',
    text: 'Harga yang kamu isi dipakai untuk menghitung uang belanja.',
    icon: 'budget',
    route: 'inventory',
    target: '#view .kpi, #view .card',
    routeLabel: 'Lihat harga',
  },
  {
    key: 'rencana',
    title: 'Susun menu',
    text: 'Pilih menu sendiri, atau biarkan aplikasi memilih.',
    icon: 'planner',
    route: 'planner',
    target: '#planner-auto, #planner-run, #view .card',
    routeLabel: 'Buka Perencana',
  },
  {
    key: 'optimasi',
    title: 'Tekan Hitung',
    text: 'Aplikasi menghitung rencana dan daftar belanja dengan cepat.',
    icon: 'play',
    route: 'budget',
    target: '#budget-run, #view .card',
    routeLabel: 'Hitung sekarang',
  },
  {
    key: 'hasil',
    title: 'Lihat hasil',
    text: 'Lihat daftar belanja, sisa uang, dan perkiraan makanan terbuang.',
    icon: 'check',
    route: 'budget',
    target: '#view .verdict, #view .alert, #view .card',
    routeLabel: 'Lihat hasil',
  },
  {
    key: 'penyesuaian',
    title: 'Catat yang nyata',
    text: 'Setelah belanja, catat uang dan sampah yang benar-benar terjadi.',
    icon: 'edit',
    route: 'waste',
    target: '#waste-new, #waste-save, #view .card',
    routeLabel: 'Catat aktual',
  },
];

export const STEP_COUNT = STEPS.length;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const STEP_MS = 4800;

let index = 0;
let direction = 'in';
let overlay = null;
let opener = null;
let token = 0;
let timer = null;
let paused = false;
let modalObserver = null;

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

function reduceMotion() {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function firstMatch(selector) {
  if (!selector) return null;
  let fallback = null;
  for (const part of selector.split(',')) {
    const s = part.trim();
    if (!s) continue;
    for (const el of document.querySelectorAll(s)) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (!fallback) fallback = el;

      // Prefer a control the user can actually see. The tour never scrolls,
      // so an off-screen element would make the spotlight useless.
      const visibleTop = Math.max(r.top, 0);
      const visibleBottom = Math.min(r.bottom, window.innerHeight);
      const visibleLeft = Math.max(r.left, 0);
      const visibleRight = Math.min(r.right, window.innerWidth);
      const visibleH = Math.max(0, visibleBottom - visibleTop);
      const visibleW = Math.max(0, visibleRight - visibleLeft);
      if (visibleH >= Math.min(24, r.height * 0.4)
        && visibleW >= Math.min(24, r.width * 0.4)) return el;
    }
  }
  return fallback;
}

async function waitForTarget(selector, ms = 1800) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const el = firstMatch(selector);
    if (el) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return el;
    }
    await sleep(60);
  }
  return firstMatch('#view') || document.body;
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

// ---------------------------------------------------------------------------
// Positioning
// ---------------------------------------------------------------------------

function placeSpotlight(target) {
  if (!overlay) return;
  const pad = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const r = target.getBoundingClientRect();

  const spot = {
    top: clamp(r.top - pad, 8, vh - 40),
    left: clamp(r.left - pad, 8, vw - 40),
    width: clamp(r.width + pad * 2, 40, vw - 16),
    height: clamp(r.height + pad * 2, 40, vh - 16),
  };
  if (spot.left + spot.width > vw - 8) spot.left = vw - 8 - spot.width;
  if (spot.top + spot.height > vh - 8) spot.top = vh - 8 - spot.height;

  const tip = overlay.panel;
  tip.style.visibility = 'hidden';
  tip.style.display = 'flex';
  const tr = tip.getBoundingClientRect();
  const tw = tr.width || 360;
  const th = tr.height || 220;
  const gap = 14;
  const margin = 12;
  const minRing = 40;

  let left = spot.left;
  let top = spot.top + spot.height + gap;
  let placement = 'bottom';
  const narrow = vw <= 560 || tw > vw - margin * 2 - 40;

  if (narrow) {
    // On a phone there is no room beside the target. Try the card at the
    // bottom first, then at the top when the target starts too low. The ring
    // is kept in the remaining area instead of forcing the page to scroll.
    const bottomTop = clamp(vh - th - margin, margin, Math.max(margin, vh - th - margin));
    const bottomSafe = bottomTop - gap;
    const bottomRingTop = Math.min(spot.top, Math.max(8, bottomSafe - minRing));
    const bottomRingBottom = Math.min(spot.top + spot.height, bottomSafe);
    const bottomCoverage = Math.max(0, bottomRingBottom - Math.max(spot.top, bottomRingTop));

    const topTop = margin;
    const topSafe = topTop + th + gap;
    const topRingTop = Math.max(spot.top, topSafe);
    const topRingBottom = Math.min(spot.top + spot.height, vh - margin);
    const topCoverage = Math.max(0, topRingBottom - topRingTop);

    if (bottomCoverage < minRing && topCoverage >= minRing) {
      placement = 'top';
      top = topTop;
      left = spot.left;
      spot.top = topRingTop;
      spot.height = clamp(topRingBottom - topRingTop, minRing, vh - 16);
    } else {
      placement = 'bottom';
      top = bottomTop;
      left = spot.left;
      spot.top = bottomRingTop;
      spot.height = clamp(bottomRingBottom - bottomRingTop, minRing, vh - 16);
    }
  } else if (top + th > vh - margin) {
    top = spot.top - th - gap;
    placement = 'top';
    if (top < margin) {
      if (spot.left + spot.width + gap + tw < vw - margin) {
        left = spot.left + spot.width + gap;
        top = spot.top;
        placement = 'right';
      } else if (spot.left - gap - tw > margin) {
        left = spot.left - gap - tw;
        top = spot.top;
        placement = 'left';
      } else {
        top = clamp(vh - th - margin, margin, vh - th - margin);
        placement = 'bottom';
        const safeBottom = top - gap;
        if (spot.top + spot.height > safeBottom) {
          spot.top = Math.min(spot.top, Math.max(8, safeBottom - minRing));
          spot.height = clamp(safeBottom - spot.top, minRing, vh - 16);
        }
      }
    }
  }

  left = clamp(left, margin, vw - tw - margin);
  top = clamp(top, margin, Math.max(margin, vh - th - margin));

  const ring = overlay.ring;
  ring.style.top = `${spot.top}px`;
  ring.style.left = `${spot.left}px`;
  ring.style.width = `${spot.width}px`;
  ring.style.height = `${spot.height}px`;
  ring.style.opacity = '1';

  tip.dataset.placement = placement;
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
  tip.style.visibility = 'visible';
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function clearAuto() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

function startAuto() {
  clearAuto();
  if (!overlay) return;

  const bar = overlay.progressBar;
  bar.style.animation = 'none';
  bar.style.width = '0%';

  if (paused || reduceMotion() || index >= STEPS.length - 1) {
    if (index >= STEPS.length - 1) bar.style.width = '100%';
    return;
  }

  // Restart the CSS animation from zero so every step has a fresh bar.
  void bar.offsetWidth;
  bar.style.animation = `tourProgress ${STEP_MS}ms linear forwards`;

  timer = setTimeout(() => {
    timer = null;
    if (!overlay) return;
    if (index < STEPS.length - 1) next();
  }, STEP_MS);
}

function togglePause() {
  paused = !paused;
  renderStep();
}

function renderStep() {
  if (!overlay) return;
  const step = STEPS[index];

  overlay.counter.textContent = `${index + 1} / ${STEPS.length}`;
  overlay.stage.dataset.dir = direction;
  clear(overlay.stage);
  overlay.stage.append(
    h('div.tour__step-icon', { 'aria-hidden': 'true' }, icon(step.icon, { size: 22 })),
    h('div.tour__copy', {},
      h('p.tour__eyebrow', {}, `Langkah ${index + 1} dari ${STEPS.length}`),
      h('h2.tour__title#tour-title', {}, step.title),
      h('p.tour__text', {}, step.text),
    ),
  );

  clear(overlay.actions);
  overlay.actions.append(
    h('button.btn.btn--sm', {
      type: 'button',
      disabled: index === 0,
      on: { click: prev },
    }, icon('arrowLeft', { size: 14 }), ' Sebelumnya'),
    h('button.btn.btn--sm.tour__autoplay', {
      type: 'button',
      title: paused ? 'Lanjutkan panduan otomatis' : 'Jeda panduan otomatis',
      on: { click: togglePause },
    }, icon(paused ? 'play' : 'pause', { size: 13 }), paused ? ' Putar' : ' Jeda'),
    h('button.btn.btn--primary.btn--sm', {
      type: 'button',
      on: { click: () => (index === STEPS.length - 1 ? finish(true) : next()) },
    }, index === STEPS.length - 1 ? 'Selesai' : 'Lanjut',
      icon(index === STEPS.length - 1 ? 'check' : 'arrowRight', { size: 14 })),
  );

  startAuto();
}

function goToStep(nextIndex, dir) {
  if (!overlay) return;
  const my = ++token;
  index = clamp(nextIndex, 0, STEPS.length - 1);
  direction = dir;
  renderStep();

  const step = STEPS[index];
  const current = currentRoute();
  if (!current || current.path !== step.route) {
    navigate(step.route);
  }

  // Let the new step text paint before moving the spotlight there.
  requestAnimationFrame(() => {
    if (my !== token || !overlay) return;
    animateToStep(step, my);
  });
}

async function animateToStep(step, my) {
  if (!overlay) return;
  overlay.panel.setAttribute('data-moving', '1');
  await sleep(reduceMotion() ? 20 : 90);
  if (my !== token || !overlay) return;

  const target = await waitForTarget(step.target, 2200);
  if (my !== token || !overlay) return;

  // Deliberately no scrollIntoView: the guide moves itself, never the page.
  placeSpotlight(target);
  overlay.panel.setAttribute('data-moving', '0');
  focusTitle();
}

function next() {
  if (index < STEPS.length - 1) goToStep(index + 1, 'next');
}

function prev() {
  if (index > 0) goToStep(index - 1, 'prev');
}

function focusTitle() {
  if (!overlay) return;
  const title = overlay.panel.querySelector('.tour__title');
  if (title) {
    title.setAttribute('tabindex', '-1');
    try {
      title.focus({ preventScroll: true });
    } catch {
      // Focus is a convenience, not a requirement.
    }
  }
}

function onKey(event) {
  if (!overlay) return;
  // A dialog owns the keyboard while it is open. Escape and arrows must not
  // close or advance the guide behind the dialog.
  const modalRoot = document.getElementById('modal-root');
  if (modalRoot && !modalRoot.hidden) return;

  if (event.key === 'Escape') {
    event.preventDefault();
    // Closing the guide means the user has seen enough. It must not re-open
    // on the next visit, but it can always be replayed from Panduan.
    finish(true);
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
  const items = Array.from(overlay.panel.querySelectorAll(
    'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
  )).filter((n) => n.offsetParent !== null || n === document.activeElement);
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

function reposition() {
  if (!overlay) return;
  const step = STEPS[index];
  const target = firstMatch(step?.target) || document.querySelector('#view');
  if (target) placeSpotlight(target);
}

function teardown() {
  if (!overlay) return;
  token += 1;
  clearAuto();
  paused = false;
  if (modalObserver) {
    modalObserver.disconnect();
    modalObserver = null;
  }
  window.removeEventListener('resize', reposition);
  window.removeEventListener('scroll', reposition, true);
  document.removeEventListener('keydown', onKey, true);
  overlay.root.remove();
  overlay = null;
  if (opener && typeof opener.focus === 'function') {
    try {
      opener.focus();
    } catch {
      // The opener may have been removed by navigation.
    }
  }
  opener = null;
}

function finish(complete) {
  teardown();
  if (complete) markSeen(true);
}

/**
 * Opens the tour.
 * @param {{restart?: boolean, from?: number}} [opts] `restart` replays from
 * step one even when the tour has already been completed.
 */
export function openOnboarding({ restart = false, from = 0 } = {}) {
  if (overlay) return;

  index = clamp(from, 0, STEPS.length - 1);
  direction = 'in';
  paused = false;
  opener = document.activeElement;

  const ring = h('div.tour__ring', { 'aria-hidden': 'true' });
  const stage = h('div.tour__stage', {
    role: 'region',
    'aria-label': 'Isi panduan',
    'aria-live': 'polite',
  });
  const actions = h('div.tour__actions');
  const counter = h('span.tour__count');
  const progressBar = h('i');

  const panel = h('div.tut.tour.tour__tooltip', {
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'tour-title',
  },
    h('div.tour__head', {},
      h('div.tour__brand', {},
        h('span.tour__brand-mark', {}, icon('book', { size: 14 })),
        h('span.tour__brand-name', {}, 'Panduan OPTIMUS'),
      ),
      h('div.tour__head-end', {},
        counter,
        h('button.iconbtn.tour__close', {
          type: 'button',
          'aria-label': 'Tutup tutorial',
          title: 'Tutup',
          on: { click: () => finish(true) },
        }, icon('close', { size: 15 })),
      ),
    ),
    h('div.tour__progress', { 'aria-hidden': 'true' }, progressBar),
    stage,
    h('div.tour__foot', {},
      h('button.btn.btn--sm.tour__skip', {
        type: 'button',
        on: { click: () => finish(true) },
      }, 'Lewati'),
      actions,
    ),
  );

  const root = h('div.tour-root', {}, ring, panel);
  document.body.appendChild(root);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', reposition);
  window.addEventListener('scroll', reposition, true);

  overlay = { root, ring, panel, stage, actions, counter, progressBar };

  // Opening a dialog means the user is busy with a real task. Pause the
  // automatic movement instead of navigating away under the dialog.
  const modalRoot = document.getElementById('modal-root');
  if (modalRoot) {
    modalObserver = new MutationObserver(() => {
      if (!overlay) return;
      if (!modalRoot.hidden && !paused) {
        paused = true;
        renderStep();
      }
    });
    modalObserver.observe(modalRoot, { attributes: true, attributeFilter: ['hidden'] });
    if (!modalRoot.hidden) paused = true;
  }

  renderStep();
  goToStep(index, 'in');

  if (restart) markSeen(true);
}

/** Closes the tour if it is open (used when a module needs the screen back). */
export function closeOnboarding() {
  if (overlay) finish(false);
}
