/**
 * OPTIMUS application bootstrap.
 *
 * Responsibilities, in order:
 *   1. bring up the WebAssembly engine and reflect its state in the shell,
 *   2. load the persisted household session,
 *   3. register every module's route and build the navigation,
 *   4. hand control to the hash router.
 *
 * A failure in any of these is surfaced in the boot overlay with an actionable
 * message rather than a blank page.
 */

import { $, h, clear } from './ui/dom.js';
import { icon } from './ui/icons.js';
import { notify, announce, confirmDialog } from './ui/overlay.js';
import { bus } from './core/events.js';
import { startRouter, navigate, route, currentRoute, refresh } from './core/router.js';
import { loadEngine, onEngineState, engineInfo } from './core/wasm.js';
import {
  initSession, loadFlags, session, getProfile, createProfile,
  SETTINGS, setFlag,
} from './core/session.js';

import * as dashboard from './modules/dashboard.js';
import * as profile from './modules/profile.js';
import * as inventory from './modules/inventory.js';
import * as planner from './modules/planner.js';
import * as budget from './modules/budget.js';
import * as waste from './modules/waste.js';
import * as scenarios from './modules/scenarios.js';
import * as history from './modules/history.js';
import * as reports from './modules/reports.js';
import * as settings from './modules/settings.js';

import { openOnboarding, hasSeenOnboarding } from './onboarding.js';

/** Every navigable module, in menu order. */
const MODULES = [
  dashboard, profile, inventory, planner, budget,
  waste, scenarios, history, reports, settings,
];

// ---------------------------------------------------------------------------
// Engine boot overlay
// ---------------------------------------------------------------------------

function bootPanel() {
  return {
    root: $('#boot'),
    msg: $('#boot-msg'),
    bar: $('#boot-bar'),
    retry: $('#boot-retry'),
    detail: $('#boot-detail'),
  };
}

function setBoot({ message, error = false, done = false, detail = '' }) {
  const p = bootPanel();
  if (!p.root) return;
  if (message !== undefined && p.msg) p.msg.textContent = message;
  if (p.bar) p.bar.dataset.error = error ? '1' : '0';
  if (p.detail) {
    p.detail.hidden = !detail;
    p.detail.textContent = detail;
  }
  if (p.retry) p.retry.hidden = !error;
  if (done) p.root.dataset.done = '1';
}

// ---------------------------------------------------------------------------
// Shell wiring
// ---------------------------------------------------------------------------

/**
 * The four screens that make up the everyday flow stay in the top bar.
 * Everything else — planning, waste, scenarios, history, reports, settings —
 * lives behind one "Lainnya" menu so the first screen is not a wall of links.
 * All ten routes remain registered and navigable.
 */
const PRIMARY_ROUTES = new Set(['dashboard', 'profile', 'inventory', 'budget']);
const SHORT_LABEL = {
  dashboard: 'Mulai',
  profile: 'Profil',
  inventory: 'Stok',
  budget: 'Hitung',
};

function navLink(mod, extraClass = '') {
  return h(`a.nav__link${extraClass}`, {
    href: `#/${mod.route}`,
    dataset: { route: mod.route },
  },
    icon(mod.iconName || 'layers', { size: 15 }),
    h('span', {}, SHORT_LABEL[mod.route] || mod.title),
  );
}

function buildNav() {
  const list = $('#nav-list');
  if (!list) return;
  clear(list);

  const primary = [];
  const secondary = [];
  for (const mod of MODULES) {
    if (typeof mod.render !== 'function') continue;
    (PRIMARY_ROUTES.has(mod.route) ? primary : secondary).push(mod);
  }

  for (const mod of primary) {
    list.appendChild(h('li.nav__item', {}, navLink(mod)));
  }

  if (secondary.length) {
    const moreList = h('ul.nav__more-list#nav-more-list', {},
      ...secondary.map((mod) => h('li', {}, navLink(mod, '.nav__link--more'))),
    );
    const moreButton = h('button.nav__more-btn', {
      type: 'button',
      'aria-expanded': 'false',
      'aria-controls': 'nav-more-list',
      'aria-label': 'Menu lainnya',
      on: {
        click: () => {
          const open = moreButton.getAttribute('aria-expanded') === 'true';
          moreButton.setAttribute('aria-expanded', String(!open));
        },
      },
    }, icon('dots', { size: 15 }), h('span', {}, 'Lainnya'), icon('chevronDown', { size: 13 }));

    list.appendChild(h('li.nav__more', {}, moreButton, moreList));
  }
}

function markActiveNav(path) {
  const links = document.querySelectorAll('.nav__link');
  links.forEach((a) => {
    const active = a.dataset.route === path;
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });

  // Keep the active item visible in the horizontally scrolling strip.
  const activeLink = document.querySelector('.nav__link[aria-current="page"]');
  if (activeLink && typeof activeLink.scrollIntoView === 'function') {
    activeLink.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // If the active route lives in the "Lainnya" menu, open it so the current
  // page is still visible in the navigation.
  const moreButton = document.querySelector('.nav__more-btn');
  if (moreButton) {
    const inMore = !!(activeLink && activeLink.classList.contains('nav__link--more'));
    moreButton.setAttribute('aria-expanded', inMore ? 'true' : 'false');
  }
}

function wireShell() {
  const toggle = $('#nav-toggle');
  const nav = $('#primary-nav');

  if (toggle && nav) {
    toggle.addEventListener('click', () => {
      const open = nav.dataset.open === '1';
      nav.dataset.open = open ? '0' : '1';
      toggle.setAttribute('aria-expanded', String(!open));
      toggle.setAttribute('aria-label', open ? 'Buka menu navigasi' : 'Tutup menu navigasi');
    });

    // A navigation choice always closes the mobile drawer and the more menu.
    nav.addEventListener('click', (event) => {
      if (!event.target.closest('.nav__link')) return;
      nav.dataset.open = '0';
      toggle.setAttribute('aria-expanded', 'false');
      const more = nav.querySelector('.nav__more-btn');
      if (more) more.setAttribute('aria-expanded', 'false');
    });

    // Clicking outside the "Lainnya" menu closes it without touching the
    // mobile drawer.
    document.addEventListener('click', (event) => {
      const more = nav.querySelector('.nav__more-btn');
      if (!more || more.getAttribute('aria-expanded') !== 'true') return;
      if (event.target.closest('.nav__more')) return;
      more.setAttribute('aria-expanded', 'false');
    });

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const more = nav.querySelector('.nav__more-btn');
      if (more && more.getAttribute('aria-expanded') === 'true') {
        more.setAttribute('aria-expanded', 'false');
      }
      if (nav.dataset.open === '1') {
        nav.dataset.open = '0';
        toggle.setAttribute('aria-expanded', 'false');
        toggle.focus();
      }
    });
  }

  const help = $('#help-btn');
  if (help) {
    help.addEventListener('click', async () => {
      await setFlag(SETTINGS.TUTORIAL_DONE, false);
      openOnboarding({ restart: true });
    });
  }
}

function wireEngineChip() {
  const chip = $('#engine-chip');
  const footer = $('#footer-engine');
  if (!chip) return;

  onEngineState(({ state, error }) => {
    chip.dataset.state = state;
    const label = chip.querySelector('.enginechip__label');
    if (label) {
      label.textContent = state === 'ready' ? 'Mesin siap'
        : state === 'error' ? 'Mesin gagal'
        : 'Memuat mesin';
    }
    chip.title = state === 'error'
      ? (error ? error.message : 'Mesin optimasi gagal dimuat')
      : 'Status mesin optimasi (Rust → WebAssembly)';

    if (footer) {
      if (state === 'ready') {
        try {
          const info = engineInfo();
          footer.textContent = `${info.name} v${info.version} · ${info.schema}`;
        } catch {
          footer.textContent = 'Mesin siap';
        }
      } else if (state === 'error') {
        footer.textContent = 'Mesin tidak tersedia';
      } else {
        footer.textContent = 'Memuat mesin…';
      }
    }
  });
}

// ---------------------------------------------------------------------------
// First-run profile
// ---------------------------------------------------------------------------

/**
 * The application is unusable without a household profile, so a first-time
 * visitor is offered one rather than dropped on an empty dashboard.
 */
async function ensureProfile() {
  if (getProfile()) return getProfile();

  // Never use `window.confirm` here: it blocks the main thread, which freezes
  // the very first render and makes the app look dead on slow devices.
  const choice = await confirmDialog({
    title: 'Selamat datang di OPTIMUS',
    message:
      'Belum ada profil rumah tangga. Buat profil contoh berisi stok, harga '
      + 'dan masakan yang transparan agar Anda langsung melihat aplikasi '
      + 'bekerja? Semuanya bisa diubah atau dihapus sesuka Anda.',
    confirmLabel: 'Buat profil contoh',
    cancelLabel: 'Buat profil kosong',
  });

  if (choice) {
    return createProfile({ name: 'Rumah tangga contoh' }, { seedSample: true });
  }
  return createProfile({ name: 'Rumah tangga saya' }, { seedSample: false });
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function boot() {
  buildNav();
  wireShell();
  wireEngineChip();

  setBoot({ message: 'Memuat mesin optimasi…' });

  // Engine and session load in parallel; neither depends on the other.
  const enginePromise = loadEngine().then(
    () => {
      setBoot({ message: 'Menyiapkan data rumah tangga…' });
      bus.emit('engine:ready', {});
      return true;
    },
    (error) => {
      setBoot({
        message: 'Mesin optimasi gagal dimuat.',
        error: true,
        detail: error.message,
      });
      bus.emit('engine:error', { message: error.message });
      return false;
    },
  );

  const retry = $('#boot-retry');
  if (retry) {
    retry.addEventListener('click', () => {
      setBoot({ message: 'Mencoba memuat ulang mesin…', error: false, detail: '' });
      // A full reload is the only reliable way to re-instantiate WASM after a
      // failed dynamic import; partial retry leaves the module cache poisoned.
      window.location.reload();
    });
  }

  let sessionOk = true;
  try {
    await initSession();
    await loadFlags();
  } catch (err) {
    sessionOk = false;
    console.error('[OPTIMUS] sesi gagal dimuat', err);
    notify.err('Data lokal gagal dimuat', err.message);
  }

  const engineOk = await enginePromise;

  // Register routes from the module registry.
  for (const mod of MODULES) {
    if (typeof mod.render !== 'function') continue;
    route(mod.route, {
      title: mod.title,
      render: mod.render,
      onMount: mod.onMount,
      cleanup: mod.cleanup,
    });
  }

  route('', {
    title: 'Dashboard',
    render: () => h('div', {}, 'Memuat…'),
  });

  const outlet = $('#view');
  startRouter({
    outlet,
    notFound: (ctx) => {
      clear(outlet);
      outlet.appendChild(h('div.empty', {},
        h('div.empty__icon', {}, icon('search', { size: 26 })),
        h('div.empty__title', {}, `Halaman "${ctx.path}" tidak ditemukan`),
        h('p.empty__text', {}, 'Pilih salah satu menu di atas untuk melanjutkan.'),
        h('a.btn.btn--primary', { href: '#/dashboard' }, 'Ke Dashboard')));
      document.title = 'Tidak ditemukan · OPTIMUS';
      markActiveNav('');
    },
  });

  // Reflect route changes in the nav strip.
  window.addEventListener('hashchange', () => {
    const ctx = currentRoute();
    markActiveNav(ctx ? ctx.path : '');
    const mod = MODULES.find((m) => m.route === (ctx && ctx.path));
    if (mod && typeof mod.onShow === 'function') {
      try { mod.onShow(); } catch (err) { console.error('[OPTIMUS] onShow gagal', err); }
    }
  });
  const initial = currentRoute();
  markActiveNav(initial ? initial.path : '');

  // Dismiss the boot overlay once the first view has painted.
  requestAnimationFrame(() => {
    setBoot({
      done: true,
      message: engineOk ? 'Siap.' : 'Berjalan tanpa mesin optimasi.',
    });
    setTimeout(() => {
      const p = bootPanel();
      if (p.root && p.root.parentNode && engineOk) p.root.remove();
    }, 420);
  });

  if (!engineOk) {
    announce('Mesin optimasi tidak tersedia. Halaman tetap dapat dibuka, tetapi perhitungan tidak dapat dijalankan.');
  }

  bus.on('toast', (payload) => notify[payload.tone || 'info'](payload.title, payload.text));

  // Expose a small console surface for debugging and browser tests. This must
  // happen before any dialog is awaited so automation can inspect the app while
  // the first-run prompt is open.
  window.OPTIMUS = {
    session,
    bus,
    navigate,
    refresh,
    engineReady: () => engineOk,
    version: '1.0.0',
  };

  // First-run profile. Offered only after the shell is interactive: the dialog
  // is asynchronous, so the dashboard paints underneath instead of freezing.
  if (sessionOk && !getProfile()) {
    try {
      await ensureProfile();
      await refresh();
    } catch (err) {
      console.error('[OPTIMUS] profil gagal dibuat', err);
      notify.err('Profil gagal dibuat', err.message);
    }
  }

  // First-run animated tour, sequenced after the profile prompt so two
  // overlays never compete for focus.
  try {
    const seen = await hasSeenOnboarding();
    if (!seen) {
      openOnboarding({ restart: false });
    }
  } catch (err) {
    console.error('[OPTIMUS] onboarding gagal dimuat', err);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
