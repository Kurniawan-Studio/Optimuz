/**
 * Perpipaan bersama untuk fungsi-fungsi OPTIMUS di Vercel.
 *
 * Vercel menjalankan Node, bukan biner Rust kita. Jadi berkas ini meniru
 * `server/` satu banding satu: endpoint yang sama, validasi yang sama, kode
 * kesalahan yang sama — dan yang terpenting, mesin Rust yang sama, sudah
 * dikompilasi ke WebAssembly dan dijalankan di sini sebelum data menyentuh
 * database. Analisis yang dikirim peramban tidak pernah dipercaya apa adanya.
 *
 * Penyimpanan memakai Supabase lewat kunci anon saja (tanpa service-role);
 * kebijakan RLS-lah yang jadi batasnya.
 */
'use strict';

const crypto = require('crypto');

const SCHEMA = 'optimus.inventory.v1';
const LOCAL_USER = Object.freeze({ id: 'local-user', username: null, admin: true });

/** Batas permintaan ke Supabase, sama dengan timeout server Rust (20 dtk). */
const UPSTREAM_TIMEOUT_MS = 20000;

/** Masa berlaku sesi login, sama dengan `SESSION_TTL_DAYS` di auth.rs. */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const USERNAME_RE = /^[A-Za-z0-9_-]{3,24}$/;
const PASSWORD_RE = /^\d{5}$/;
/** Token sesi selalu heksadesimal buatan sendiri — tolak yang lain lebih awal. */
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

/**
 * Peran admin: daftar nama pengguna di `OPTIMUS_ADMINS` (dipisah koma).
 * Sengaja lewat variabel lingkungan, bukan kolom database — tidak perlu
 * migrasi, dan tidak ada baris yang bisa diubah orang lewat API.
 */
let ADMIN_CACHE = null;

function adminUsernames() {
  if (!ADMIN_CACHE) {
    ADMIN_CACHE = new Set(
      String(process.env.OPTIMUS_ADMINS || '')
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean),
    );
  }
  return ADMIN_CACHE;
}

function isAdmin(username) {
  return !!username && adminUsernames().has(username);
}

/** Pemilik barang: `added_by` pada mode username, `user_id` pada mode lokal. */
function ownsItem(user, item) {
  if (!user || !item) return false;
  if (item.added_by && user.username) return item.added_by === user.username;
  return !!item.user_id && item.user_id === user.id;
}

// ---------------------------------------------------------------------------
// Pembatas laju permintaan per alamat IP (anti penyalahgunaan/DoS aplikasi)
// ---------------------------------------------------------------------------
//
// Vercel dan Cloudflare sudah menyerang DDoS berskala jaringan; lapisan ini
// membatasi laju di tingkat aplikasi. Kuncinya alamat IP asli dari
// `cf-connecting-ip`/`x-forwarded-for` — permintaan tanpa keduanya (uji lokal
// langsung) tidak dibatasi. Bucket disimpan di memori proses dan dibatasi
// jumlahnya agar peta sendiri tidak bisa dipakai untuk memenuhi memori.

const RATE_WINDOW_MS = 60000;
const RATE_LIMIT_AUTH = 15;
const RATE_LIMIT_API = 300;
const RATE_MAX_BUCKETS = 2048;
const rateBuckets = new Map();

function clientKey(req) {
  const headers = (req && req.headers) || {};
  const raw = headers['cf-connecting-ip']
    || String(headers['x-forwarded-for'] || '').split(',')[0]
    || '';
  const key = String(raw).trim();
  return /^[0-9a-fA-F:.]+$/.test(key) ? key : '';
}

function rateLimited(key, limit) {
  if (!key) return false;
  const now = Date.now();
  if (rateBuckets.size >= RATE_MAX_BUCKETS) {
    for (const [k, v] of rateBuckets) if (v.reset <= now) rateBuckets.delete(k);
    let drop = 256;
    for (const k of rateBuckets.keys()) {
      rateBuckets.delete(k);
      if (--drop <= 0) break;
    }
  }
  const entry = rateBuckets.get(key);
  if (!entry || entry.reset <= now) {
    rateBuckets.set(key, { count: 1, reset: now + RATE_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > limit;
}

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }

  static badRequest(message) { return new ApiError(400, 'bad_request', message); }
  static unauthorized(message) { return new ApiError(401, 'unauthorized', message); }
  static notFound(message) { return new ApiError(404, 'not_found', message); }
  static forbidden(message) { return new ApiError(403, 'forbidden', message); }
  static tooManyRequests(message) {
    return new ApiError(429, 'rate_limited', message);
  }
  static upstream(message) { return new ApiError(502, 'upstream_error', message); }
  static internal(message) { return new ApiError(500, 'internal_error', message); }
}

// ---------------------------------------------------------------------------
// Respons
// ---------------------------------------------------------------------------

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
}

function fail(res, error) {
  const known = error instanceof ApiError;
  const status = known ? error.status : 500;
  const code = known ? error.code : 'internal_error';
  const message = known ? error.message : (error && error.message) || 'Kesalahan server internal.';
  if (status >= 500) console.error(`[OPTIMUS] ${code}: ${message}`);
  json(res, status, { error: { code, message } });
}

/**
 * Membungkus satu handler per metode. Setiap kesalahan — termasuk yang tidak
 * terduga — berubah menjadi respons JSON terformat, persis seperti `ApiError`
 * di server Rust, sehingga klien tidak pernah melihat tumpukan belakang layar.
 */
/** Jalur autentikasi memakai batas ketat; sisanya batas umum. */
function isAuthPath(req) {
  const path = String(req.url || '').split('?')[0];
  return /\/auth\/(login|signup|refresh|logout)\/?$/.test(path);
}

function handler(methods) {
  const allowed = Object.keys(methods);
  return async function route(req, res) {
    try {
      const method = String(req.method || 'GET').toUpperCase();
      const key = clientKey(req);
      const limit = isAuthPath(req) ? RATE_LIMIT_AUTH : RATE_LIMIT_API;
      if (rateLimited(key, limit)) {
        json(res, 429, {
          error: {
            code: 'rate_limited',
            message: 'Terlalu banyak permintaan. Coba lagi sebentar lagi.',
          },
        });
        return;
      }
      const fn = methods[method];
      if (!fn) {
        res.setHeader('Allow', allowed.join(', '));
        json(res, 405, {
          error: { code: 'method_not_allowed', message: `Metode ${method} tidak didukung.` },
        });
        return;
      }
      await fn(req, res);
    } catch (error) {
      fail(res, error);
    }
  };
}

/** Membaca badan permintaan; Vercel sudah mem-parsing JSON, harness tidak. */
function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object') return Promise.resolve(req.body);
    return Promise.resolve(parseJson(String(req.body)));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(ApiError.badRequest('Badan permintaan terlalu besar.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(parseJson(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', (error) => reject(ApiError.internal(`Gagal membaca permintaan: ${error.message}`)));
  });
}

function parseJson(text) {
  if (!text || !text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw ApiError.badRequest('Data yang dikirim tidak dikenali.');
  }
}

// ---------------------------------------------------------------------------
// Validasi (identik dengan `normalize_text` di server/src/main.rs)
// ---------------------------------------------------------------------------

/** Nilai barang opsional: angka rupiah, 0 sampai 1 miliar. */
function cleanValue(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = typeof value === 'number' ? value : Number(String(value).replace(/[^\d.-]/g, ''));
  if (!Number.isFinite(number) || number < 0 || number > 1_000_000_000) {
    throw ApiError.badRequest('Nilai barang harus angka antara 0 dan 1.000.000.000.');
  }
  return Math.round(number);
}

function normalizeText(input) {
  const name = String(input && input.name !== undefined && input.name !== null ? input.name : '')
    .trim();
  const description = String(
    input && input.description !== undefined && input.description !== null ? input.description : '',
  ).trim();
  if (!name) throw ApiError.badRequest('Nama barang wajib diisi.');
  if ([...name].length > 120) throw ApiError.badRequest('Nama barang maksimal 120 karakter.');
  if ([...description].length > 4000) {
    throw ApiError.badRequest('Deskripsi maksimal 4.000 karakter.');
  }
  const estimated_value = cleanValue(input ? input.estimated_value : null);
  return { name, description, estimated_value };
}

// ---------------------------------------------------------------------------
// Login username + kata sandi 5 angka (identik dengan auth.rs)
// ---------------------------------------------------------------------------

function cleanUsername(input) {
  const username = String(input === undefined || input === null ? '' : input).trim();
  if (!USERNAME_RE.test(username)) {
    throw ApiError.badRequest('Nama pengguna 3–24 karakter (huruf, angka, - atau _).');
  }
  return username;
}

function cleanPassword(input) {
  const password = String(input === undefined || input === null ? '' : input);
  if (!PASSWORD_RE.test(password)) {
    throw ApiError.badRequest('Kata sandi harus tepat 5 angka.');
  }
  return password;
}

/** `salt:sha256(salt:password)` — satu kolom, salt ikut tersimpan. */
function hashPassword(password, salt) {
  const digest = crypto.createHash('sha256').update(`${salt}:${password}`).digest('hex');
  return `${salt}:${digest}`;
}

function verifyPassword(password, stored) {
  const text = String(stored || '');
  const separator = text.indexOf(':');
  if (separator <= 0) return false;
  const salt = text.slice(0, separator);
  const expected = Buffer.from(text.slice(separator + 1));
  const candidate = Buffer.from(
    crypto.createHash('sha256').update(`${salt}:${password}`).digest('hex'),
  );
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

/**
 * Pemeriksaan hantu supaya waktu login "pengguna tak ada" sama dengan
 * "kata sandi salah" — perbedaan waktu bisa membocorkan daftar username.
 */
function verifyPasswordDummy(password) {
  verifyPassword(password, '00000000000000000000000000000000:'
    + 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
}

/**
 * Menukar token sesi menjadi pengguna, atau `null` bila token tidak dikenal
 * atau sudah lewat masa berlaku. Sesi hidup di tabel `app_sessions`.
 */
async function sessionUser(token) {
  // Tolak token berformat aneh sebelum menyentuh jaringan.
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const rows = await rest('GET', 'app_sessions', {
    query: {
      select: 'expires_at,app_users(id,username)',
      token: `eq.${token}`,
      expires_at: `gt.${new Date().toISOString()}`,
      limit: '1',
    },
  });
  const user = rows[0] && rows[0].app_users;
  if (!user || !user.id) return null;
  return { id: user.id, username: user.username || null, admin: isAdmin(user.username) };
}

/**
 * Pengguna di balik permintaan berjalan. Mode lokal (tanpa Supabase) selalu
 * lolos dengan satu pengguna tetap; mode username menuntut token sesi yang
 * masih berlaku — pesan kesalahan sama dengan `verify()` di auth.rs.
 */
async function requireUser(req) {
  if (!supabaseConfig()) return LOCAL_USER;
  const header = req && req.headers ? req.headers.authorization : '';
  const token = typeof header === 'string' && header.startsWith('Bearer ')
    ? header.slice(7).trim()
    : '';
  if (!token) throw ApiError.unauthorized('Sesi tidak ditemukan. Silakan masuk kembali.');
  const user = await sessionUser(token);
  if (!user) throw ApiError.unauthorized('Sesi kedaluwarsa. Silakan masuk kembali.');
  return user;
}

/** Membuat sesi baru dan mengembalikan token yang dipakai ganda (akses+refresh). */
async function createSession(user) {
  const token = crypto.randomBytes(32).toString('hex');
  await rest('POST', 'app_sessions', {
    body: {
      token,
      user_id: user.id,
      created_at: nowIso(),
      expires_at: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
    },
  });
  return token;
}

/** Mencabut satu sesi (logout). Token tidak valid → diabaikan dengan aman. */
async function deleteSession(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return;
  try {
    await rest('DELETE', 'app_sessions', { query: { token: `eq.${token}` } });
  } catch (error) {
    console.warn('[OPTIMUS] logout: gagal mencabut sesi', error.message);
  }
}

/**
 * Mencatat kejadian inventaris: siapa menambah, mengubah, atau menghapus.
 * Riwayat bersifat pelengkap — kegagalan menulis riwayat tidak boleh
 * membatalkan aksi utama.
 */
async function logEvent(action, item, user) {
  try {
    await rest('POST', 'inventory_events', {
      body: {
        id: crypto.randomUUID(),
        item_id: String((item && item.id) || ''),
        item_name: String((item && item.name) || ''),
        action,
        actor: (user && user.username) || 'Pengguna',
        // Milidetik supaya urutan riwayat pasti.
        created_at: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.warn('[OPTIMUS] riwayat gagal disimpan:', error.message);
  }
}

/** Riwayat terbaru inventaris bersama — bisa dilihat semua akun. */
async function listEvents() {
  const rows = await rest('GET', 'inventory_events', {
    query: { select: '*', order: 'created_at.desc', limit: '100' },
  });
  if (!Array.isArray(rows)) return [];
  // Waktu yang sama: kejadian terakhir lebih dulu.
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const left = String(a.row.created_at || '');
      const right = String(b.row.created_at || '');
      if (left === right) return b.index - a.index;
      return left < right ? 1 : -1;
    })
    .map((entry) => entry.row);
}

/** Bentuk respons login/signup/refresh — sama dengan auth.rs. */
function sessionPayload(user, token) {  return {
    access_token: token,
    refresh_token: token,
    user: {
      id: user.id,
      username: user.username,
      admin: !!user.admin || isAdmin(user.username),
    },
  };
}

// ---------------------------------------------------------------------------
// Waktu
// ---------------------------------------------------------------------------

function pad(value) {
  return String(value).padStart(2, '0');
}

/** Hari ini menurut zona waktu server, sama dengan `chrono::Local`. */
function todayIso() {
  const now = new Date();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Cap waktu UTC tanpa pecahan detik, sama dengan `Utc::now().to_rfc3339`. */
function nowIso() {
  return `${new Date().toISOString().slice(0, 19)}Z`;
}

function riskDays() {
  const raw = Number(process.env.OPTIMUS_RISK_DAYS);
  if (Number.isFinite(raw) && raw >= 0) return Math.min(Math.trunc(raw), 365);
  return 7;
}

// ---------------------------------------------------------------------------
// Mesin Rust → WebAssembly
// ---------------------------------------------------------------------------

let engineCache = null;

function engine() {
  if (!engineCache) engineCache = require('./engine/engine.js');
  return engineCache;
}

/**
 * Menjalankan analisis deterministik di sisi server.
 *
 * `inventory_preview().metadata` diproduksi oleh `local_metadata()` yang sama
 * dengan `analyze_item()` pada server Rust — jadi pratinjau yang dilihat
 * pengguna dan yang tersimpan identik, bukan dua implementasi berbeda.
 */
function preview(name, description, today) {
  const result = engine().inventory_preview({ name, description, today: today || null });
  if (!result || typeof result !== 'object' || !result.metadata) {
    throw ApiError.internal('Data barang tidak terbaca. Coba lagi.');
  }
  return result;
}

/** Metadata yang benar-benar disimpan, sama dengan `analyze_item()`. */
function analyze(name, description, today) {
  return preview(name, description, today).metadata;
}

/** Menambahkan laporan kedaluwarsa, sama dengan `hydrate()` di server Rust. */
function hydrate(item) {
  const metadata = item && item.extracted_metadata ? item.extracted_metadata : {};
  const report = engine().inventory_status({
    expiration_date: (item && item.expiration_date) || null,
    date_confidence: metadata.date_confidence || 'none',
    today: todayIso(),
    risk_days: riskDays(),
  });
  return { ...item, status: report };
}

function publicConfig() {
  const info = engine().engine_info();
  return {
    app: 'OPTIMUS',
    schema: SCHEMA,
    storage: supabaseConfig() ? 'supabase' : 'unconfigured',
    // Mode username: Supabase terisi → login nama pengguna + 5 angka wajib.
    auth: { mode: supabaseConfig() ? 'username' : 'local' },
    engine: {
      name: info.name,
      version: info.version,
      runtime: 'rust',
      mode: 'deterministic',
    },
    risk_days: riskDays(),
  };
}

// ---------------------------------------------------------------------------
// Supabase (REST, kunci anon saja)
// ---------------------------------------------------------------------------

let supabaseCache;

function supabaseConfig() {
  if (supabaseCache !== undefined) return supabaseCache;
  const url = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const anonKey = String(process.env.SUPABASE_ANON_KEY || '').trim();
  supabaseCache = url && anonKey ? { url, anonKey } : null;
  return supabaseCache;
}

const NOT_CONFIGURED = 'Penyimpanan data belum diatur. Buka Vercel → Project → '
  + 'Settings → Environment Variables, lalu Deploy ulang.';

/**
 * Satu pintu ke PostgREST. Kunci anon tidak pernah disimpan di mana pun selain
 * lingkungan server, dan RLS-lah yang menentukan apa yang boleh diakses.
 */
async function rest(method, endpoint, { query = {}, body } = {}) {
  const config = supabaseConfig();
  if (!config) throw new ApiError(503, 'not_configured', NOT_CONFIGURED);

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') params.append(key, String(value));
  }
  const search = params.toString();
  const url = `${config.url}/rest/v1/${endpoint}${search ? `?${search}` : ''}`;

  const headers = {
    apikey: config.anonKey,
    Authorization: `Bearer ${config.anonKey}`,
    Accept: 'application/json',
  };
  if (method !== 'GET') headers.Prefer = 'return=representation';
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error && error.name === 'TimeoutError' ? 'melewati batas waktu' : error.message;
    console.warn('[OPTIMUS] penyimpanan gagal dihubungi:', reason);
    throw ApiError.upstream('Data tidak dapat dihubungi. Coba lagi.');
  }

  const text = await response.text();
  if (response.status === 401 || response.status === 403) {
    throw ApiError.unauthorized('Sesi tidak berhak mengakses inventaris ini.');
  }
  if (response.status === 409) {
    // Pelanggaran unique — satu-satunya yang dipakai: username di app_users.
    throw new ApiError(409, 'conflict', 'Nama pengguna sudah dipakai.');
  }
  if (!response.ok) {
    console.warn('[OPTIMUS] penyimpanan menolak:', response.status, text.slice(0, 220));
    throw ApiError.upstream('Data tidak dapat diproses. Coba lagi.');
  }
  if (!text.trim()) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    throw ApiError.upstream('Respons data tidak valid.');
  }
}

// ---------------------------------------------------------------------------
// Query barang
// ---------------------------------------------------------------------------

/** Menyaring karakter yang bisa merusak sintaks filter `or` PostgREST. */
function safeSearchTerm(query) {
  const raw = String(query || '').trim();
  if (!raw) return '';
  return [...raw].filter((char) => !',()"*'.includes(char)).slice(0, 80).join('');
}

module.exports = {
  ApiError,
  LOCAL_USER,
  SCHEMA,
  analyze,
  cleanPassword,
  cleanUsername,
  cleanValue,
  createSession,
  deleteSession,
  fail,
  isAdmin,
  ownsItem,
  handler,
  hashPassword,
  hydrate,
  json,
  listEvents,
  logEvent,
  normalizeText,
  nowIso,
  preview,
  publicConfig,
  readBody,
  requireUser,
  rest,
  safeSearchTerm,
  sessionPayload,
  sessionUser,
  supabaseConfig,
  todayIso,
  verifyPassword,
  verifyPasswordDummy,
};
