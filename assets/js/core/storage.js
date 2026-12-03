/**
 * IndexedDB persistence for OPTIMUS.
 *
 * Stores are small and deliberately flat: a household profile owns its
 * inventory lots, recorded outcomes and saved optimization runs. Every
 * operation resolves or rejects with a message a person can act on — storage
 * failures (private mode, quota, corrupted record) are surfaced rather than
 * swallowed, because losing a household's data silently is the worst possible
 * outcome.
 */

export const DB_NAME = 'optimus-household';
export const DB_VERSION = 1;

export const STORES = {
  profiles: 'profiles',
  inventory: 'inventory',
  prices: 'prices',
  meals: 'meals',
  menus: 'menus',
  runs: 'runs',
  waste: 'waste',
  purchases: 'purchases',
  scenarios: 'scenarios',
  settings: 'settings',
};

/** Stores keyed by `id`, plus the one keyed by `key`. */
const KEY_PATHS = {
  [STORES.profiles]: 'id',
  [STORES.inventory]: 'id',
  [STORES.prices]: 'id',
  [STORES.meals]: 'id',
  [STORES.menus]: 'id',
  [STORES.runs]: 'id',
  [STORES.waste]: 'id',
  [STORES.purchases]: 'id',
  [STORES.scenarios]: 'id',
  [STORES.settings]: 'key',
};

/** Every store that carries a `profileId` and therefore an index. */
const PROFILE_SCOPED = [
  STORES.inventory,
  STORES.prices,
  STORES.meals,
  STORES.menus,
  STORES.runs,
  STORES.waste,
  STORES.purchases,
  STORES.scenarios,
];

let dbPromise = null;
let storageAvailable = true;

/** True when IndexedDB opened successfully at least once. */
export function isStorageAvailable() {
  return storageAvailable;
}

function translate(err) {
  if (!err) return new Error('Penyimpanan lokal gagal tanpa keterangan.');
  const name = err.name || '';
  const map = {
    QuotaExceededError:
      'Penyimpanan browser penuh. Hapus beberapa proyek lama atau ekspor lalu hapus data untuk melanjutkan.',
    InvalidStateError:
      'Browser menolak membuka database lokal. Ini biasanya terjadi pada mode privat — nonaktifkan mode privat lalu muat ulang.',
    SecurityError:
      'Browser memblokir akses penyimpanan lokal dari konteks ini. Sajikan aplikasi lewat HTTP, bukan dari berkas lokal.',
    NotFoundError: 'Struktur database tidak ditemukan dan tidak dapat dibuat ulang.',
    TransactionInactiveError: 'Transaksi penyimpanan kedaluwarsa sebelum selesai. Coba lagi.',
    DataError: 'Data yang dikirim tidak sesuai dengan struktur penyimpanan.',
    ConstraintError: 'Data dengan kunci yang sama sudah tersimpan.',
    AbortError: 'Transaksi penyimpanan dibatalkan.',
  };
  if (map[name]) return new Error(map[name]);
  if (name) return new Error(`Penyimpanan lokal gagal (${name}): ${err.message}`);
  return new Error(`Penyimpanan lokal gagal: ${err.message}`);
}

function openDb() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      storageAvailable = false;
      reject(translate({ name: 'SecurityError', message: 'IndexedDB tidak tersedia.' }));
      return;
    }

    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      storageAvailable = false;
      reject(translate(err));
      return;
    }

    request.onupgradeneeded = () => {
      const db = request.result;
      const tx = request.transaction;
      for (const [store, keyPath] of Object.entries(KEY_PATHS)) {
        if (!db.objectStoreNames.contains(store)) {
          db.createObjectStore(store, { keyPath });
        }
      }
      // Indexes that the history and dashboard views query.
      for (const store of PROFILE_SCOPED) {
        if (!tx.objectStoreNames.contains(store)) continue;
        const s = tx.objectStore(store);
        if (!s.indexNames.contains('by_profile')) s.createIndex('by_profile', 'profileId');
      }
      if (tx.objectStoreNames.contains(STORES.inventory)) {
        const s = tx.objectStore(STORES.inventory);
        if (!s.indexNames.contains('by_ingredient')) s.createIndex('by_ingredient', 'ingredient_id');
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      storageAvailable = true;
      resolve(db);
    };
    request.onerror = () => {
      storageAvailable = false;
      reject(translate(request.error));
    };
    request.onblocked = () => {
      reject(new Error('Database lokal terblokir oleh tab lain. Tutup tab OPTIMUS lain lalu muat ulang.'));
    };
  });

  // Keep the cached promise reusable after a failure.
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

function requestToPromise(request, storeName) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(translate(request.error || { name: storeName, message: '' }));
  });
}

/** Stores or replaces one record. Returns the record's key. */
export async function put(store, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).put(value);
    req.onsuccess = () => resolve(req.result);
    tx.onerror = () => reject(translate(tx.error));
    tx.onabort = () => reject(translate(tx.error || { name: 'AbortError', message: '' }));
  });
}

/** Stores many records in one transaction. Resolves when all are written. */
export async function putAll(store, values) {
  if (!values.length) return 0;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    for (const value of values) os.put(value);
    let count = 0;
    tx.oncomplete = () => {
      count = values.length;
      resolve(count);
    };
    tx.onerror = () => reject(translate(tx.error));
    tx.onabort = () => reject(translate(tx.error || { name: 'AbortError', message: '' }));
  });
}

export async function get(store, key) {
  const db = await openDb();
  const req = db.transaction(store, 'readonly').objectStore(store).get(key);
  return requestToPromise(req, store);
}

export async function getAll(store) {
  const db = await openDb();
  const req = db.transaction(store, 'readonly').objectStore(store).getAll();
  return requestToPromise(req, store);
}

/** All records of a store that belong to one profile. */
export async function getAllByProfile(store, profileId) {
  const db = await openDb();
  const tx = db.transaction(store, 'readonly');
  const os = tx.objectStore(store);
  if (!os.indexNames.contains('by_profile')) return getAll(store);
  const req = os.index('by_profile').getAll(IDBKeyRange.only(profileId));
  return requestToPromise(req, store);
}

export async function del(store, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(translate(tx.error));
    tx.onabort = () => reject(translate(tx.error || { name: 'AbortError', message: '' }));
  });
}

/** Removes every record of a store matching a predicate, one transaction. */
export async function delWhere(store, predicate) {
  const all = await getAll(store);
  const doomed = all.filter(predicate);
  if (!doomed.length) return 0;
  const db = await openDb();
  const keyPath = KEY_PATHS[store];
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    for (const record of doomed) os.delete(record[keyPath]);
    tx.oncomplete = () => resolve(doomed.length);
    tx.onerror = () => reject(translate(tx.error));
    tx.onabort = () => reject(translate(tx.error || { name: 'AbortError', message: '' }));
  });
}

export async function clear(store) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).clear();
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(translate(tx.error));
    tx.onabort = () => reject(translate(tx.error || { name: 'AbortError', message: '' }));
  });
}

export async function count(store) {
  const db = await openDb();
  const req = db.transaction(store, 'readonly').objectStore(store).count();
  return requestToPromise(req, store);
}

/** Reads the whole database, used by export. */
export async function exportAll() {
  const stores = Object.values(STORES);
  const out = { version: DB_VERSION, exportedAt: new Date().toISOString(), stores: {} };
  for (const store of stores) {
    out.stores[store] = await getAll(store);
  }
  return out;
}

/**
 * Imports a previously exported document.
 *
 * Every record is validated before it is written, and validation failures are
 * collected per record so one corrupt entry never discards the rest. Returns
 * `{ written, skipped, errors }` so the UI can report exactly what happened.
 */
export async function importAll(doc) {
  const errors = [];
  let written = 0;
  let skipped = 0;

  if (!doc || typeof doc !== 'object' || typeof doc.stores !== 'object' || doc.stores === null) {
    throw new Error('Berkas impor tidak memiliki struktur "stores" yang dikenali.');
  }

  for (const [store, keyPath] of Object.entries(KEY_PATHS)) {
    const rows = doc.stores[store];
    if (rows === undefined) continue;
    if (!Array.isArray(rows)) {
      errors.push(`Bagian "${store}" bukan daftar — dilewati.`);
      continue;
    }
    const valid = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        skipped += 1;
        errors.push(`"${store}" entri #${i + 1}: bukan objek — dilewati.`);
        continue;
      }
      if (row[keyPath] === undefined || row[keyPath] === null || row[keyPath] === '') {
        skipped += 1;
        errors.push(`"${store}" entri #${i + 1}: kunci "${keyPath}" hilang — dilewati.`);
        continue;
      }
      valid.push(row);
    }
    if (valid.length) {
      try {
        written += await putAll(store, valid);
      } catch (err) {
        // Fall back to per-record writes so one bad row does not lose the rest.
        for (const row of valid) {
          try {
            await put(store, row);
            written += 1;
          } catch (e) {
            skipped += 1;
            errors.push(`"${store}" kunci ${row[keyPath]}: ${e.message}`);
          }
        }
      }
    }
  }

  return { written, skipped, errors };
}

// ---------------------------------------------------------------------------
// Settings (small key/value values such as tutorial completion)
// ---------------------------------------------------------------------------

export async function getSetting(key, fallback = null) {
  try {
    const row = await get(STORES.settings, key);
    return row === undefined ? fallback : row.value;
  } catch {
    return fallback;
  }
}

export async function setSetting(key, value) {
  try {
    await put(STORES.settings, { key, value });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Identity helper
// ---------------------------------------------------------------------------

/** Collision-resistant id; falls back when `crypto.randomUUID` is missing. */
export function newId(prefix = 'id') {
  const rand = () => Math.random().toString(36).slice(2, 10);
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${rand()}${rand()}`;
}
