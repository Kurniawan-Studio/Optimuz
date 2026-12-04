/**
 * WebAssembly engine loader.
 *
 * The Rust engine provides the instant, deterministic second opinion while the
 * user types. It is never asked to invent data: the same rules run on the
 * server before anything is stored.
 */

const MODULE_URL = '../../wasm/optimus_engine.js';
const REQUIRED = ['inventory_extract', 'inventory_preview', 'inventory_status', 'engine_info', 'engine_schema'];

let mod = null;
let state = 'idle';
let lastError = null;
let pending = null;
const listeners = new Set();

function setState(next, error = null) {
  state = next;
  lastError = error;
  for (const fn of Array.from(listeners)) {
    try { fn({ state, error }); } catch (err) { console.error('[OPTIMUS] listener mesin gagal', err); }
  }
}

export function onEngineState(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function loadEngine() {
  if (state === 'ready' && mod) return Promise.resolve(mod);
  if (pending) return pending;

  setState('loading');
  pending = (async () => {
    try {
      const url = new URL(MODULE_URL, import.meta.url).href;
      const imported = await import(/* @vite-ignore */ url);
      if (typeof imported.default !== 'function') {
        throw new Error('Modul WebAssembly tidak mengekspor fungsi init().');
      }
      await imported.default();
      mod = imported;
      for (const name of REQUIRED) {
        if (typeof mod[name] !== 'function') {
          throw new Error(`Ekspor mesin "${name}" tidak ditemukan pada bundel WebAssembly.`);
        }
      }
      setState('ready');
      return mod;
    } catch (err) {
      const message = String(err && err.message ? err.message : err);
      const wrapped = new Error(
        /Failed to fetch|NetworkError|dynamically imported module/i.test(message)
          ? 'Berkas WebAssembly tidak dapat dimuat. Jalankan aplikasi melalui server OPTIMUS, bukan dari berkas index.html.'
          : message,
      );
      setState('error', wrapped);
      throw wrapped;
    } finally {
      pending = null;
    }
  })();

  return pending;
}

export function requireEngine() {
  if (state !== 'ready' || !mod) {
    throw new Error('Mesin analisis belum siap. Muat ulang halaman lalu coba lagi.');
  }
  return mod;
}

/** Runs the full deterministic analysis in the browser for the live preview. */
export function previewLocally(name, description) {
  const engine = requireEngine();
  return engine.inventory_preview({
    name,
    description,
    today: null,
  });
}
