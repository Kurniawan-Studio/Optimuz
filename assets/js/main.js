/**
 * OPTIMUS application bootstrap.
 *
 * Order matters: load the WebAssembly preview engine, read the server
 * configuration, restore the session, then start the two-route shell
 * (inventory and sign-in). Any failure is shown with an actionable message
 * instead of a blank screen.
 */

import { $, h } from './ui/dom.js';
import { icon } from './ui/icons.js';
import { notify, confirmDialog, announce } from './ui/overlay.js';
import { startRouter, navigate, route, refresh } from './core/router.js';
import { loadEngine, onEngineState } from './core/wasm.js';
import { api, tokenStore } from './core/api.js';
import {
  app, setConfig, setUser, isSupabaseAuth, requiresLogin,
} from './core/app.js';
import { initials } from './core/format.js';

import * as inventory from './modules/inventory.js';
import * as auth from './modules/auth.js';
import * as profile from './modules/profile.js';

// ---------------------------------------------------------------------------
// Boot overlay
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
  const panel = bootPanel();
  if (!panel.root) return;
  if (message !== undefined && panel.msg) panel.msg.textContent = message;
  if (panel.bar) panel.bar.dataset.error = error ? '1' : '0';
  if (panel.detail) {
    panel.detail.hidden = !detail;
    panel.detail.textContent = detail;
  }
  if (panel.retry) panel.retry.hidden = !error;
  if (done) panel.root.dataset.done = '1';
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

function updateAccount() {
  const box = $('#account');
  const profilLink = document.querySelector('.nav__link[data-route="profil"]');
  if (profilLink) profilLink.hidden = !isSupabaseAuth();
  if (!box) return;
  if (app.user && isSupabaseAuth()) {
    box.hidden = false;
    const label = $('#account-email');
    const avatar = $('#account-avatar');
    const name = app.user.username || '';
    if (label) label.textContent = name;
    if (avatar) avatar.textContent = initials(name);
  } else {
    box.hidden = true;
  }
}

function markActive(path) {
  document.querySelectorAll('.nav__link').forEach((link) => {
    if (link.dataset.route === path) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  document.body.dataset.auth = path;
}

function wireShell() {
  const logout = $('#logout-btn');
  if (logout) {
    logout.addEventListener('click', async () => {
      const yes = await confirmDialog({
        title: 'Keluar dari akun?',
        message: 'Inventaris tetap tersimpan dan bisa dibuka lagi setelah masuk.',
        confirmLabel: 'Keluar',
        cancelLabel: 'Batal',
      });
      if (!yes) return;
      await api.logout();
      setUser(null);
      updateAccount();
      navigate('masuk', { replace: true });
      notify.info('Anda sudah keluar', 'Sampai jumpa lagi.');
    });
  }

  const chip = $('#engine-chip');
  if (chip) {
    onEngineState(({ state, error }) => {
      chip.dataset.state = state;
      const label = chip.querySelector('.enginechip__label');
      if (label) {
        label.textContent = state === 'ready' ? 'Mesin siap'
          : state === 'error' ? 'Mesin gagal' : 'Memuat mesin';
      }
      chip.title = state === 'error' && error
        ? error.message
        : 'Mesin analisis Rust → WebAssembly';
    });
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

function registerRoutes() {
  route('masuk', {
    title: 'Masuk',
    render: () => {
      if (!requiresLogin()) {
        queueMicrotask(() => navigate('inventaris', { replace: true }));
        return h('div');
      }
      return auth.render();
    },
    onMount: () => auth.onMount(),
    cleanup: () => auth.cleanup(),
  });

  route('inventaris', {
    title: 'Inventaris',
    render: () => {
      if (requiresLogin()) {
        queueMicrotask(() => navigate('masuk', { replace: true }));
        return h('div');
      }
      return inventory.render();
    },
    onMount: () => inventory.onMount(),
    cleanup: () => inventory.cleanup(),
  });

  route('dashboard', {
    title: 'Inventaris',
    render: () => {
      queueMicrotask(() => navigate('inventaris', { replace: true }));
      return h('div');
    },
  });

  route('profil', {
    title: 'Profil',
    render: () => profile.render(),
    onMount: () => profile.onMount(),
    cleanup: () => profile.cleanup(),
  });
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

/**
 * Reads `/api/config` with short, bounded retries.
 *
 * The first request after a cold start can lose a race with the server, so a
 * couple of fast retries turn a flaky load into an instant one. Every attempt
 * carries its own deadline, so this can never hang the boot screen.
 */
async function fetchConfigWithRetry(onProgress, attempts = 3) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1 && onProgress) {
      onProgress(`Menghubungi server inventaris… (percobaan ${attempt}/${attempts})`);
    }
    try {
      return await api.config();
    } catch (error) {
      lastError = error;
      // A genuine 4xx (bad request, missing endpoint) will not improve by retrying.
      if (error && error.status >= 400 && error.status < 500) break;
      // A hung connection already burned its whole deadline: one more try is
      // enough, and stalling the boot screen three times helps nobody.
      if (error && error.code === 'timeout' && attempt >= 2) break;
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
  throw lastError || new Error('Konfigurasi tidak tersedia.');
}

async function boot() {
  wireShell();

  const retry = $('#boot-retry');
  if (retry) {
    retry.addEventListener('click', () => window.location.reload());
  }

  setBoot({ message: 'Memuat mesin analisis…' });
  let engineOk = true;
  let bootSettled = false;
  const enginePromise = loadEngine().then(
    () => {
      // Only update the line while the boot screen is still in charge; a late
      // engine must never overwrite the real config error with progress text.
      if (!bootSettled) setBoot({ message: 'Menghubungi server inventaris…' });
      return true;
    },
    (error) => {
      engineOk = false;
      console.error('[OPTIMUS] mesin gagal dimuat', error);
      return false;
    },
  );

  let config;
  try {
    config = await fetchConfigWithRetry((message) => {
      if (!bootSettled) setBoot({ message });
    });
    setConfig(config);
  } catch (error) {
    bootSettled = true;
    setBoot({
      message: 'Server OPTIMUS tidak dapat dihubungi.',
      error: true,
      detail: error.message
        + '\n\nJalankan server dari folder proyek:\n  cargo run -p optimus-server\n\n'
        + 'Lalu buka http://localhost:8080',
    });
    return;
  }

  // Restore the session. A stale token must not keep the UI in a broken state.
  if (isSupabaseAuth()) {
    try {
      const user = await api.me();
      setUser(user);
    } catch (error) {
      console.warn('[OPTIMUS] sesi lama tidak valid', error);
      tokenStore.clear();
      setUser(null);
    }
  } else {
    setUser({ id: 'local-user', username: null });
  }

  updateAccount();
  app.onAuthenticated = (user) => {
    setUser(user);
    updateAccount();
    notify.ok('Berhasil masuk', user && user.username ? user.username : 'Selamat datang.');
    navigate('inventaris', { replace: true });
  };
  app.onSignedOut = () => {
    setUser(null);
    updateAccount();
    navigate('masuk', { replace: true });
  };

  registerRoutes();

  const outlet = $('#view');
  await startRouter({
    outlet,
    notFound: () => {
      navigate('inventaris', { replace: true });
    },
  });

  window.addEventListener('hashchange', () => {
    markActive((location.hash || '#/inventaris').replace(/^#\/?/, '').split('?')[0] || 'inventaris');
  });

  const initialPath = (location.hash || '#/inventaris').replace(/^#\/?/, '').split('?')[0] || 'inventaris';
  markActive(initialPath);

  // The shell is already usable, so never hold the whole app hostage to the
  // WebAssembly download: wait briefly, then let the engine chip report the
  // remaining state while the UI keeps working.
  const engine = await Promise.race([
    enginePromise,
    new Promise((resolve) => setTimeout(() => resolve('slow'), 3000)),
  ]);
  if (engine === 'slow') {
    enginePromise.then((ready) => {
      if (ready) announce('Mesin analisis siap.');
    });
  } else if (!engine) {
    notify.warn(
      'Pratinjau lokal tidak tersedia',
      'Server tetap dapat menganalisis barang. Muat ulang halaman untuk mencoba mesin lagi.',
    );
    announce('Pratinjau mesin tidak tersedia. Analisis server tetap berjalan.');
  }

  bootSettled = true;
  requestAnimationFrame(() => {
    setBoot({ done: true });
    setTimeout(() => {
      const panel = bootPanel();
      if (panel.root && panel.root.parentNode) panel.root.remove();
    }, 360);
  });

  window.OPTIMUS = {
    app,
    api,
    navigate,
    refresh,
    engineReady: () => engineOk,
    version: '2.0.0',
    icon,
  };
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
