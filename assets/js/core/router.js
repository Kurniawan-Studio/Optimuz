/**
 * Hash router.
 *
 * Hash routing keeps the app working from any static host without server
 * rewrites, and lets the browser's back button behave the way people expect.
 * Routes are plain strings; query parameters travel after `?`.
 */

const routes = new Map();
let outlet = null;
let notFound = null;
let current = null;
let suppress = false;

/** Registers a route. `render(ctx)` returns the view's DOM node. */
export function route(path, definition) {
  routes.set(path.replace(/^#?\/?/, ''), definition);
}

function parse(hash) {
  const raw = (hash || '').replace(/^#/, '');
  const [pathPart, queryPart] = raw.split('?');
  const path = pathPart.replace(/^\/+/, '') || 'dashboard';
  const params = new URLSearchParams(queryPart || '');
  return { path, params };
}

async function run() {
  const { path, params } = parse(location.hash);
  const def = routes.get(path);
  const ctx = { path, params, query: Object.fromEntries(params.entries()) };

  if (!def) {
    if (notFound) notFound(ctx);
    current = ctx;
    return;
  }

  // Tear the previous view down before mounting the next one. This runs even
  // when the path is unchanged, because `refresh()` re-runs `render`+`onMount`
  // and would otherwise stack duplicate event-bus subscriptions.
  if (current && typeof current.cleanup === 'function') {
    try {
      current.cleanup();
    } catch (err) {
      console.error('[OPTIMUS] gagal membersihkan view sebelumnya', err);
    }
  }

  if (outlet) {
    outlet.textContent = '';
  }

  try {
    const node = await def.render(ctx);
    if (outlet && node) outlet.appendChild(node);
    current = { ...ctx, cleanup: def.cleanup };
  } catch (err) {
    console.error('[OPTIMUS] gagal merender rute', path, err);
    if (outlet) {
      // Pesan galat bisa memuat teks dari mana pun — sisipkan sebagai teks
      // biasa, bukan HTML, agar tidak jadi pintu XSS.
      const box = document.createElement('div');
      box.className = 'alert alert--err';
      const body = document.createElement('div');
      body.className = 'alert__body';
      const title = document.createElement('div');
      title.className = 'alert__title';
      title.textContent = 'Halaman gagal dimuat';
      const detail = document.createElement('div');
      detail.textContent = String(err && err.message ? err.message : err);
      body.append(title, detail);
      box.appendChild(body);
      outlet.appendChild(box);
    }
    current = ctx;
  }

  if (typeof def.onMount === 'function') {
    try {
      def.onMount(ctx);
    } catch (err) {
      console.error('[OPTIMUS] onMount gagal', path, err);
    }
  }

  document.title = def.title ? `${def.title} · OPTIMUS` : 'OPTIMUS';
}

export function navigate(path, { replace = false } = {}) {
  const target = `#/${String(path).replace(/^#?\/?/, '')}`;
  if (location.hash === target) {
    run();
    return;
  }
  suppress = true;
  if (replace) location.replace(target);
  else location.hash = target;
  // `hashchange` fires asynchronously; release the guard on the next tick.
  queueMicrotask(() => {
    suppress = false;
  });
}

/** Starts the router. Returns the current route context. */
export function startRouter({ outlet: outletEl, notFound: notFoundFn }) {
  outlet = outletEl;
  notFound = notFoundFn;
  window.addEventListener('hashchange', () => {
    if (suppress) return;
    run();
  });
  return run();
}

/** Re-runs the active route, used after a data change that alters the view. */
export function refresh() {
  return run();
}
