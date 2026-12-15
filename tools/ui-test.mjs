#!/usr/bin/env node
/**
 * End-to-end browser suite for the OPTIMUS inventory app.
 *
 * Starts the real Rust server with a temporary file store, drives headless
 * Chrome, and checks add/list/search/filter/edit/delete, deterministic Rust
 * extraction, honest date handling, API validation, responsive layout and the
 * security boundary around server files.
 *
 *   node tools/ui-test.mjs
 *   node tools/ui-test.mjs --headed
 *   node tools/ui-test.mjs --grep "tambah"
 */

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.UI_TEST_PORT || 8138);
const BASE = `http://127.0.0.1:${PORT}`;
const PUPPETEER_DIR = process.env.PUPPETEER_DIR || '/tmp/uitest';
const HEADED = process.argv.includes('--headed');
const grepAt = process.argv.indexOf('--grep');
const GREP = grepAt >= 0 ? process.argv[grepAt + 1] : null;

// Headless Chrome outlives this script whenever a run is interrupted: the
// zygote processes are re-parented to init and spin near 100% CPU until the
// machine is starved, which then wedges keep-alive.sh and tunnel.sh and makes
// the Rust server die with ENOSYS. Sweep them before every run and on the way
// out. The bracket keeps pkill from matching its own command line.
const CHROME_PATTERN = 'puppeteer_dev_chrome_pro[f]ile-';

function sweepChrome() {
  try {
    spawnSync('pkill', ['-9', '-f', CHROME_PATTERN], { stdio: 'ignore' });
  } catch { /* pkill exits 1 when nothing matched */ }
}

// ---------------------------------------------------------------------------
// Assertions & test registry
// ---------------------------------------------------------------------------

const tests = [];
let suiteName = '';
const results = { passed: 0, failed: 0, skipped: 0, failures: [] };

function suite(name) { suiteName = name; }
function test(name, fn) { tests.push({ suite: suiteName, name, fn }); }
function skip(reason) { return { skip: reason }; }

function record(condition, message) {
  if (condition) results.passed += 1;
  else {
    results.failed += 1;
    results.failures.push(`${suiteName} › ${message}`);
    console.error(`    ✗ ${message}`);
  }
}
const ok = (condition, message) => record(!!condition, message);
const is = (actual, expected, message) => record(
  Object.is(actual, expected),
  `${message} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
);
const includes = (haystack, needle, message) => record(
  String(haystack).includes(needle),
  `${message} — "${needle}" tidak ditemukan`,
);

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli',
  'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

function isoOffset(days) {
  const date = new Date();
  date.setUTCHours(12, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function longDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

function shortDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${SHORT[m - 1]} ${y}`;
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

let server = null;
let dataDir = null;

// `UI_TEST_BACKEND=vercel` menguji jalur deployment Vercel: berkas statis plus
// fungsi-fungsi Node di api/ (tools/vercel-dev.mjs), tanpa biner Rust. Kedua
// backend harus lulus rangkaian uji yang sama — itulah bukti kontraknya sama.
// Jalur Vercel berjalan dalam mode username, jadi suite masuk lebih dulu
// sebagai pengguna uji lalu menanamkan token sesi ke setiap halaman.
const USE_VERCEL = process.env.UI_TEST_BACKEND === 'vercel';

const TEST_USER = { username: 'uitest', password: '12345' };
let session = null;

async function ensureSession() {
  let res = await api('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(TEST_USER),
  });
  if (res.status === 401) {
    res = await api('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify(TEST_USER),
    });
  }
  if (res.status !== 200 || !res.body || !res.body.access_token) {
    throw new Error(`Sesi uji gagal disiapkan: ${res.status} ${JSON.stringify(res.body)}`);
  }
  session = { access: res.body.access_token, refresh: res.body.refresh_token };
}

async function ensureServerBinary() {
  const bin = join(ROOT, 'target/debug/optimus-server');
  // Always build: the binary must match the source under test, not whatever
  // happened to be left in target/ by an earlier change.
  const built = spawnSync('cargo', ['build', '-p', 'optimus-server'], {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
  });
  if (built.status !== 0) throw new Error('cargo build -p optimus-server gagal.');
  return bin;
}

async function startServer() {
  // Peran admin diuji lewat lingkungan: `Neo` adalah admin, `uitest` bukan.
  const env = { ...process.env, OPTIMUS_ADMINS: process.env.OPTIMUS_ADMINS || 'Neo' };
  if (USE_VERCEL) {
    server = spawn(process.execPath, [join(ROOT, 'tools/vercel-dev.mjs'), '--port', String(PORT)], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } else {
    const bin = await ensureServerBinary();
    dataDir = mkdtempSync(join(tmpdir(), 'optimus-ui-data-'));
    server = spawn(bin, [], {
      cwd: ROOT,
      env: {
        ...env,
        PORT: String(PORT),
        OPTIMUS_ROOT: ROOT,
        OPTIMUS_DATA_DIR: dataDir,
        OPTIMUS_STORE: 'file',
        RUST_LOG: 'error',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  let stderr = '';
  server.stderr.on('data', (chunk) => { stderr += String(chunk); });

  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      if (response.ok) return;
    } catch { /* not up yet */ }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
  }
  throw new Error(`Server tidak siap pada port ${PORT}.\n${stderr}`);
}

async function stopServer() {
  if (server) {
    server.kill('SIGTERM');
    await new Promise((resolvePromise) => {
      const timer = setTimeout(resolvePromise, 2500);
      server.once('exit', () => { clearTimeout(timer); resolvePromise(); });
    });
    server = null;
  }
  if (dataDir) {
    rmSync(dataDir, { recursive: true, force: true });
    dataDir = null;
  }
}

async function api(path, options = {}) {
  const headers = {};
  if (options.body) headers['content-type'] = 'application/json';
  if (USE_VERCEL && session) headers.authorization = `Bearer ${session.access}`;
  const response = await fetch(`${BASE}${path}`, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: response.status, body };
}

async function resetData() {
  const listed = await api('/api/items');
  const items = listed.body && Array.isArray(listed.body.items) ? listed.body.items : [];
  for (const item of items) {
    await api(`/api/items/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
  }
}

// ---------------------------------------------------------------------------
// Browser helpers
// ---------------------------------------------------------------------------

let browser = null;

async function waitReady(page) {
  await page.waitForFunction(() => !document.querySelector('#boot'), { timeout: 20000 });
  await page.waitForFunction(() => {
    const list = document.querySelector('#item-list');
    return list && !list.querySelector('.loading');
  }, { timeout: 20000 });
}

async function newPage() {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  if (USE_VERCEL && session) {
    // Tanamkan sesi uji sebelum skrip aplikasi berjalan: mode username tidak
    // membuka inventaris tanpa token.
    await page.evaluateOnNewDocument((tokens) => {
      localStorage.setItem('optimus.access_token', tokens.access);
      localStorage.setItem('optimus.refresh_token', tokens.refresh);
    }, session);
  }
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
  await waitReady(page);
  return { page, consoleErrors, pageErrors };
}

async function itemNames(page) {
  return page.$$eval('.item__name', (nodes) => nodes.map((node) => node.textContent));
}

async function addButton(page) {
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.page-head button')]
      .find((node) => node.textContent.includes('Tambah barang'));
    if (!button) throw new Error('Tombol tambah tidak ditemukan.');
    button.click();
  });
  await page.waitForSelector('.modal input[name="name"]', { timeout: 5000 });
}

async function fillItem(page, name, description) {
  await page.type('.modal input[name="name"]', name);
  await page.type('.modal textarea[name="description"]', description);
}

async function saveItem(page, name) {
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.modal__foot button')]
      .find((node) => /Analisis|Simpan/.test(node.textContent));
    if (!button) throw new Error('Tombol simpan tidak ditemukan.');
    button.click();
  });
  await page.waitForFunction(() => !document.querySelector('.modal'), { timeout: 15000 });
  await page.waitForFunction((expected) => {
    return [...document.querySelectorAll('.item__name')]
      .some((node) => node.textContent === expected);
  }, { timeout: 15000 }, name);
}

async function addItem(page, name, description) {
  await addButton(page);
  await fillItem(page, name, description);
  await saveItem(page, name);
}

async function openItem(page, name) {
  await page.evaluate((expected) => {
    const row = [...document.querySelectorAll('.item')]
      .find((node) => node.querySelector('.item__name')?.textContent === expected);
    if (!row) throw new Error(`Barang "${expected}" tidak ditemukan.`);
    row.querySelector('.item__open').click();
  }, name);
  await page.waitForSelector('.modal .detail', { timeout: 5000 });
}

async function closeModal(page) {
  await page.evaluate(() => {
    const modals = [...document.querySelectorAll('.modal')];
    const last = modals[modals.length - 1];
    last?.querySelector('.modal__head .iconbtn')?.click();
  });
  await page.waitForFunction(() => !document.querySelector('.modal'), { timeout: 5000 });
}

async function clickChip(page, label) {
  await page.evaluate((text) => {
    const chip = [...document.querySelectorAll('.chip')]
      .find((node) => node.textContent.startsWith(text));
    if (!chip) throw new Error(`Filter "${text}" tidak ditemukan.`);
    chip.click();
  }, label);
}

async function itemCount(page) {
  return page.$$eval('.item', (nodes) => nodes.length);
}

// Istilah sistem yang tidak boleh terlihat oleh pengguna awam: layar mana pun
// harus bisa dibaca orang yang tidak paham teknologi.
const JARGON = ['Rust', 'WebAssembly', 'WASM', 'Supabase', 'mesin', 'server',
  'API', 'SQL', 'token', 'cargo'];

async function assertNoJargon(page, label) {
  const text = await page.$eval('body', (node) => node.innerText);
  for (const word of JARGON) {
    ok(!new RegExp(`\\b${word}\\b`, 'i').test(text), `${label}: tanpa istilah "${word}"`);
  }
}

// ---------------------------------------------------------------------------
// Tests — shell
// ---------------------------------------------------------------------------

suite('Shell dan keamanan');

test('memuat inventaris tanpa istilah teknis', async ({ page }) => {
  is(await page.title(), 'Inventaris · OPTIMUS', 'judul halaman');
  is(await page.evaluate(() => location.hash), '#/inventaris', 'rute awal');
  includes(await page.$eval('h1', (node) => node.textContent), 'Semua barang', 'judul utama');
  await assertNoJargon(page, 'halaman utama');
});

test('tidak mengekspos berkas server atau kunci rahasia', async () => {
  const env = await fetch(`${BASE}/.env.example`);
  const envText = await env.text();
  includes(env.headers.get('content-type') || '', 'text/html', '.env.example tidak disajikan sebagai berkas');
  ok(!envText.includes('SUPABASE_ANON_KEY='), 'kunci Supabase tidak bocor lewat .env.example');

  const sql = await fetch(`${BASE}/server/supabase/schema.sql`);
  const sqlText = await sql.text();
  ok(!sqlText.includes('create table'), 'SQL server tidak dapat diunduh');

  const main = await fetch(`${BASE}/assets/js/main.js`).then((response) => response.text());
  ok(!main.includes('service_role'), 'tidak ada service-role di bundel peramban');
  ok(!main.includes('SUPABASE_ANON_KEY'), 'tidak ada nama kunci Supabase di bundel peramban');
});

test('header keamanan ketat pada setiap respons', async () => {
  const response = await fetch(`${BASE}/`);
  const html = await response.text();
  const csp = response.headers.get('content-security-policy') || '';
  const scriptSrc = csp
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('script-src')) || '';

  ok(csp.length > 0, 'Content-Security-Policy terpasang');
  includes(csp, "default-src 'self'", 'CSP default-src self');
  includes(scriptSrc, "'wasm-unsafe-eval'", 'WASM tetap boleh dimuat');
  ok(!scriptSrc.includes("'unsafe-inline'"), 'script-src tanpa unsafe-inline');
  ok(!scriptSrc.includes("'unsafe-eval'"), 'script-src tanpa unsafe-eval');
  is(response.headers.get('x-content-type-options'), 'nosniff', 'nosniff');
  is(response.headers.get('x-frame-options'), 'DENY', 'x-frame-options');
  ok(
    (response.headers.get('referrer-policy') || '').length > 0,
    'referrer-policy terpasang',
  );
  ok(!/<script(?![^>]*\ssrc=)/i.test(html), 'index.html tanpa script inline');
});

test('pembatas laju membatasi IP yang membanjiri jalur login', async () => {
  const ip = '203.0.113.9';
  let limited = null;
  for (let attempt = 1; attempt <= 16; attempt += 1) {
    const res = await fetch(`${BASE}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify({ refresh_token: 'token-ngawur' }),
    });
    const body = await res.json().catch(() => null);
    if (res.status === 429) { limited = { attempt, body }; break; }
    is(res.status, 401, `percobaan ${attempt} masih ditolak dengan 401`);
  }
  ok(limited !== null, 'permintaan ke-16 atau lebih dibatasi 429');
  if (limited) is(limited.body.error.code, 'rate_limited', 'kode rate_limited');

  // IP lain tidak ikut terkena.
  const other = await fetch(`${BASE}/api/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
    body: JSON.stringify({ refresh_token: 'token-ngawur' }),
  });
  is(other.status, 401, 'IP lain tidak kena pembatasan');
});

test('rute tidak dikenal kembali ke inventaris', async ({ page }) => {
  await page.evaluate(() => { location.hash = '#/tidak-ada'; });
  await page.waitForFunction(() => location.hash === '#/inventaris', { timeout: 5000 });
  includes(await page.$eval('h1', (node) => node.textContent), 'Semua barang', 'halaman inventaris tampil');
});

test('rute masuk dialihkan saat mode lokal', async ({ page }) => {
  await page.evaluate(() => { location.hash = '#/masuk'; });
  await page.waitForFunction(() => location.hash === '#/inventaris', { timeout: 5000 });
  ok(await page.$('.page-head'), 'inventaris terbuka tanpa login di mode lokal');
});

// ---------------------------------------------------------------------------
// Tests — add
// ---------------------------------------------------------------------------

suite('Tambah barang');

test('form utama meminta nama, deskripsi, dan nilai opsional', async ({ page }) => {
  await addButton(page);
  is(await page.$$eval('.modal input', (nodes) => nodes.length), 2, 'dua input (nama dan nilai)');
  is(await page.$$eval('.modal textarea', (nodes) => nodes.length), 1, 'satu textarea');
  is(await page.$$eval('.modal input[type="date"]', (nodes) => nodes.length), 0, 'tidak ada input tanggal manual');
  is(
    await page.$$eval('.modal input[type="number"]', (nodes) => nodes.length),
    1,
    'nilai barang boleh dikosongkan',
  );
  await assertNoJargon(page, 'form tambah');
  await closeModal(page);
});

test('nilai barang tersimpan dan dihitung jadi kerugian', async ({ page }) => {
  await addButton(page);
  await fillItem(page, 'Susu Mahal', `kedaluwarsa ${longDate(isoOffset(-2))}`);
  await page.type('.modal input[name="estimated_value"]', '25000');
  await saveItem(page, 'Susu Mahal');
  const text = await page.$eval('.item', (node) => node.textContent);
  includes(text, '25.000', 'nilai barang tampil di daftar');

  const stats = await page.$$eval('.stat', (nodes) => nodes.map((node) => node.textContent));
  ok(
    stats.some((entry) => entry.includes('Potensi kerugian') && entry.includes('25.000')),
    'statistik potensi kerugian menghitung nilai barang',
  );
});

test('pratinjau mesin Rust menampilkan tanggal yang ditulis', async ({ page }) => {
  const expiry = isoOffset(30);
  await addButton(page);
  await fillItem(page, 'Susu UHT', `2 liter, kedaluwarsa ${longDate(expiry)}, simpan di kulkas`);
  await page.waitForFunction(() => document.querySelector('.preview')?.textContent.includes('Kedaluwarsa'), { timeout: 5000 });
  const preview = await page.$eval('.preview', (node) => node.textContent);
  includes(preview, shortDate(expiry), 'tanggal pratinjau');
  includes(preview, 'Kedaluwarsa', 'jenis tanggal');
  includes(preview, '2 liter', 'jumlah pratinjau');
  includes(preview, 'Makanan', 'kategori pratinjau');
  includes(preview, 'Kulkas', 'lokasi pratinjau');
  await closeModal(page);
});

test('pratinjau mesin memahami jumlah di nama dan desimal', async ({ page }) => {
  await addButton(page);
  await fillItem(page, 'Beras 5 kg', 'di gudang, kedaluwarsa tidak disebutkan');
  await page.waitForFunction(() => document.querySelector('.preview')?.textContent.includes('Gudang'), { timeout: 5000 });
  let preview = await page.$eval('.preview', (node) => node.textContent);
  includes(preview, '5 kg', 'jumlah dari nama');
  includes(preview, 'Gudang', 'lokasi dari deskripsi');
  await closeModal(page);

  await addButton(page);
  await fillItem(page, 'Susu', '2,5 liter di kulkas');
  await page.waitForFunction(() => document.querySelector('.preview')?.textContent.includes('2,5 liter'), { timeout: 5000 });
  preview = await page.$eval('.preview', (node) => node.textContent);
  includes(preview, '2,5 liter', 'desimal Indonesia');
  await closeModal(page);

  await addButton(page);
  await fillItem(page, 'Tas Ransel', 'warna hitam, 2 pcs');
  await page.waitForFunction(() => document.querySelector('.preview')?.textContent.includes('2 pcs'), { timeout: 5000 });
  preview = await page.$eval('.preview', (node) => node.textContent);
  includes(preview, 'Pakaian & Aksesori', 'kategori dari nama barang');
  // The location chip would read `Tas` if the product name were mistaken for
  // a storage place; the name itself is never rendered in the preview.
  ok(!preview.includes('Tas') && !preview.includes('Ransel'), 'nama barang tidak jadi lokasi simpan');
  await closeModal(page);
});

test('menyimpan barang dengan metadata hasil analisis', async ({ page }) => {
  const expiry = isoOffset(30);
  await addItem(page, 'Susu UHT', `2 liter, kedaluwarsa ${longDate(expiry)}, simpan di kulkas`);
  const listed = await api('/api/items');
  const item = listed.body.items[0];
  is(item.expiration_date, expiry, 'tanggal kedaluwarsa tersimpan');
  is(item.extracted_metadata.quantity, 2, 'jumlah');
  is(item.extracted_metadata.unit, 'liter', 'satuan');
  is(item.extracted_metadata.storage_location, 'Kulkas', 'lokasi');
  is(item.extracted_metadata.category, 'Makanan', 'kategori');
  is(item.status.status, 'ok', 'status aman');
});

test('barang tanpa tanggal tetap tersimpan tanpa dikarang', async ({ page }) => {
  await addItem(page, 'Obat generik', 'Disimpan di laci dapur, isi 10 tablet');
  const item = (await api('/api/items')).body.items[0];
  is(item.expiration_date, null, 'tidak ada tanggal');
  is(item.status.status, 'no_expiry', 'status tanpa tanggal');
  is(item.extracted_metadata.date_confidence, 'none', 'tanpa tanggal tidak dikonfirmasi');
  includes(await page.$eval('.item', (node) => node.textContent), 'Tanpa tanggal', 'label tanpa tanggal');
});

test('tanggal tanpa konteks tidak dipakai sebagai kedaluwarsa', async ({ page }) => {
  await addItem(page, 'Samsung Galaxy A55', 'Ponsel bekas, 12/12/2027, warna hitam');
  const item = (await api('/api/items')).body.items[0];
  is(item.expiration_date, null, 'tanggal ambigu tidak dipakai');
  is(item.extracted_metadata.date_confidence, 'unconfirmed', 'status belum dikonfirmasi');
  is(item.status.status, 'unconfirmed', 'status barang belum dikonfirmasi');
  is(item.extracted_metadata.ambiguous_dates.length, 1, 'tanggal ambigu disimpan');
  ok(item.extracted_metadata.warnings.length > 0, 'ada peringatan untuk pengguna');
  await openItem(page, 'Samsung Galaxy A55');
  const detail = await page.$eval('.detail', (node) => node.textContent);
  includes(detail, 'Tanggal perlu dikonfirmasi', 'detail memperingatkan tanggal ambigu');
});

test('tanggal hanya bulan dan tahun tidak dianggap pasti', async ({ page }) => {
  await addItem(page, 'Susu Bubuk', 'kedaluwarsa Desember 2026, 1 kg di pantry');
  const item = (await api('/api/items')).body.items[0];
  is(item.expiration_date, null, 'tanggal bulanan tidak dipakai');
  is(item.status.status, 'unconfirmed', 'status belum dikonfirmasi');
  ok(item.extracted_metadata.ambiguous_dates.includes('2026-12-31'), 'tanggal perkiraan disimpan');
  await openItem(page, 'Susu Bubuk');
  const detail = await page.$eval('.detail', (node) => node.textContent);
  includes(detail, 'Belum dikonfirmasi', 'detail jujur soal presisi');
  includes(detail, 'bulan dan tahun', 'catatan presisi tampil');
});

test('deskripsi asli dipertahankan', async ({ page }) => {
  const description = 'Kabel HDMI 2 meter, garansi sampai 12 Desember 2028, disimpan di lemari.';
  await addItem(page, 'Kabel HDMI', description);
  const item = (await api('/api/items')).body.items[0];
  is(item.description, description, 'deskripsi tidak diubah');
  await openItem(page, 'Kabel HDMI');
  includes(await page.$eval('.detail', (node) => node.textContent), description, 'deskripsi tampil utuh');
});

test('nama kosong ditolak di klien tanpa membuat barang', async ({ page }) => {
  await addButton(page);
  await page.type('.modal input[name="name"]', '   ');
  await page.type('.modal textarea[name="description"]', 'tanpa nama');
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.modal__foot button')]
      .find((node) => /Analisis|Simpan/.test(node.textContent));
    button.click();
  });
  await page.waitForFunction(() => document.querySelector('.modal .field__error')?.textContent.includes('wajib'), { timeout: 3000 });
  is((await api('/api/items')).body.items.length, 0, 'tidak ada barang tersimpan');
  await closeModal(page);
});

test('nama barang dirender sebagai teks, bukan HTML', async ({ page }) => {
  const name = '<img src=x onerror="window.__xss=1">';
  await addItem(page, name, 'uji keamanan');
  is(await page.evaluate(() => window.__xss), undefined, 'skrip tidak dieksekusi');
  includes(await page.$eval('.item__name', (node) => node.textContent), '<img', 'nama tampil sebagai teks');
});

// ---------------------------------------------------------------------------
// Tests — list
// ---------------------------------------------------------------------------

suite('Daftar inventaris');

test('pencarian menyaring barang', async ({ page }) => {
  await addItem(page, 'Susu Sapi', '1 liter di kulkas');
  await addItem(page, 'Baterai AA', '4 pcs di laci');
  await page.type('input[type="search"]', 'susu');
  await page.waitForFunction(() => document.querySelectorAll('.item').length === 1, { timeout: 5000 });
  is(await itemCount(page), 1, 'hasil pencarian');
  includes(await page.$eval('.item__name', (node) => node.textContent), 'Susu', 'barang yang cocok');
});

test('filter segera dan kedaluwarsa menghitung status', async ({ page }) => {
  await addItem(page, 'Barang lampau', `kedaluwarsa ${longDate(isoOffset(-4))}`);
  await addItem(page, 'Barang dekat', `kedaluwarsa ${longDate(isoOffset(3))}`);
  await addItem(page, 'Barang aman', `kedaluwarsa ${longDate(isoOffset(40))}`);

  await clickChip(page, 'Perlu perhatian');
  await page.waitForFunction(() => document.querySelectorAll('.item').length === 2, { timeout: 5000 });
  is(await itemCount(page), 2, 'dua barang perlu perhatian');

  await clickChip(page, 'Kedaluwarsa');
  await page.waitForFunction(() => document.querySelectorAll('.item').length === 1, { timeout: 5000 });
  is(await itemCount(page), 1, 'satu barang kedaluwarsa');
});

test('inventaris bersama terlihat: kartu kontributor dan saringannya', async ({ page }) => {
  const stats = await page.$$eval('.stat', (nodes) => nodes.map((node) => node.textContent));
  ok(stats.some((text) => text.includes('Kontributor')), 'kartu kontributor tampil');
  const options = await page.$$eval(
    'select[aria-label="Saring berdasarkan siapa yang menambah"] option',
    (nodes) => nodes.map((node) => node.textContent),
  );
  includes(options.join(' '), 'Semua orang', 'pilihan "Semua orang" tersedia');
});

test('riwayat mencatat siapa menambah dan menghapus', async ({ page }) => {
  await addItem(page, 'Barang Riwayat', 'catatan uji riwayat');
  const listed = await api('/api/items');
  const item = (listed.body.items || []).find((row) => row.name === 'Barang Riwayat');
  ok(!!item, 'barang uji riwayat ada');
  const deleted = await api(`/api/items/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
  is(deleted.status, 200, 'barang uji riwayat dihapus');

  const events = await api('/api/events');
  const actions = (events.body.events || []).map((event) => event.action);
  ok(actions.includes('added'), 'riwayat mencatat penambahan');
  ok(actions.includes('deleted'), 'riwayat mencatat penghapusan');
});

test('halaman riwayat menampilkan kejadian untuk semua orang', async ({ page }) => {
  await page.evaluate(() => { location.hash = '#/riwayat'; });
  await page.waitForSelector('#riwayat-list', { timeout: 10000 });
  await page.waitForFunction(() => {
    const list = document.querySelector('#riwayat-list');
    return list && list.children.length > 0;
  }, { timeout: 10000 });
  const text = await page.$eval('#riwayat-list', (node) => node.textContent);
  includes(text, 'menambahkan', 'riwayat menampilkan penambahan barang');
  includes(text, 'menghapus', 'riwayat menampilkan penghapusan barang');
});

test('impor berkas menambah barang ke inventaris', async ({ page }) => {
  const file = join(tmpdir(), `optimus-import-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify([
    { name: 'Barang Impor', description: 'dari berkas uji' },
  ]));
  const input = await page.$('input[type="file"]');
  ok(!!input, 'pemilih berkas tersedia');
  await input.uploadFile(file);
  await page.waitForFunction(() => {
    return [...document.querySelectorAll('.item__name')]
      .some((node) => node.textContent === 'Barang Impor');
  }, { timeout: 15000 });
  const listed = await api('/api/items');
  ok(
    (listed.body.items || []).some((row) => row.name === 'Barang Impor'),
    'barang impor tersimpan di server',
  );
  rmSync(file, { force: true });
});

test('filter gabungan: status, kontributor, dan pencarian', async ({ page }) => {
  await addItem(page, 'Kopi Expired Gabung', `kedaluwarsa ${longDate(isoOffset(-3))}`);
  await page.select('select[aria-label="Saring berdasarkan siapa yang menambah"]', 'uitest');
  await clickChip(page, 'Kedaluwarsa');
  await page.type('input[type="search"]', 'Gabung');
  await page.waitForFunction(() => document.querySelectorAll('.item').length === 1, { timeout: 5000 });
  is(await itemCount(page), 1, 'satu barang cocok untuk semua filter');
  const summary = await page.$eval('.filter-summary', (node) => node.textContent);
  includes(summary, 'Filter aktif', 'ringkasan filter aktif tampil');
});

test('urutkan berdasarkan kedaluwarsa terdekat', async ({ page }) => {  await addItem(page, 'Cokelat', `kedaluwarsa ${longDate(isoOffset(20))}`);
  await addItem(page, 'Apel', `kedaluwarsa ${longDate(isoOffset(5))}`);
  await addItem(page, 'Buku', 'tanpa tanggal');
  await page.select('select[aria-label="Urutkan barang"]', 'expiry');
  await page.waitForFunction(() => document.querySelectorAll('.item').length === 3, { timeout: 5000 });
  const names = await itemNames(page);
  is(names[0], 'Apel', 'tanggal paling dekat lebih dulu');
  is(names[names.length - 1], 'Buku', 'tanpa tanggal di akhir');
});

test('data bertahan setelah halaman dimuat ulang', async ({ page }) => {
  await addItem(page, 'Kopi Bubuk', '250 gram di rak dapur');
  await page.reload({ waitUntil: 'networkidle0' });
  await waitReady(page);
  is(await itemCount(page), 1, 'barang tetap ada');
  is((await itemNames(page))[0], 'Kopi Bubuk', 'nama tetap sama');
});

test('detail menampilkan metadata terstruktur', async ({ page }) => {
  const expiry = isoOffset(25);
  await addItem(page, 'Susu UHT', `2 liter, kedaluwarsa ${longDate(expiry)}, simpan di kulkas`);
  await openItem(page, 'Susu UHT');
  const detail = await page.$eval('.detail', (node) => node.textContent);
  includes(detail, '2 liter', 'jumlah dan satuan');
  includes(detail, 'Kulkas', 'lokasi');
  includes(detail, longDate(expiry), 'tanggal panjang');
  includes(detail, 'Deskripsi asli', 'deskripsi asli');
  await assertNoJargon(page, 'detail barang');
});

test('ubah barang menganalisis ulang dan menghapus tanggal', async ({ page }) => {
  await addItem(page, 'Kopi', `1 kg, kedaluwarsa ${longDate(isoOffset(-3))}`);
  await openItem(page, 'Kopi');
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.modal__foot button')]
      .find((node) => node.textContent.includes('Ubah'));
    button.click();
  });
  await page.waitForSelector('.modal input[name="name"]');
  await page.$eval('.modal textarea[name="description"]', (element) => {
    element.value = '1 kg, disimpan di rak dapur';
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await saveItem(page, 'Kopi');
  const item = (await api('/api/items')).body.items[0];
  is(item.expiration_date, null, 'tanggal lama dihapus setelah analisis ulang');
  is(item.status.status, 'no_expiry', 'status diperbarui');
});

test('hapus barang meminta konfirmasi lalu menghilangkan data', async ({ page }) => {
  await addItem(page, 'Tisu', '2 pak di lemari');
  await openItem(page, 'Tisu');
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.modal__foot button')]
      .find((node) => node.textContent === 'Hapus');
    button.click();
  });
  await page.waitForFunction(() => document.querySelectorAll('.modal').length === 2, { timeout: 3000 });
  await page.evaluate(() => {
    const modals = [...document.querySelectorAll('.modal')];
    const last = modals[modals.length - 1];
    const button = [...last.querySelectorAll('.modal__foot button')]
      .find((node) => node.textContent === 'Hapus');
    button.click();
  });
  await page.waitForFunction(() => !document.querySelector('.modal'), { timeout: 5000 });
  await page.waitForFunction(() => document.querySelectorAll('.item').length === 0, { timeout: 5000 });
  is((await api('/api/items')).body.items.length, 0, 'data terhapus di server');
});

test('Escape menutup dialog', async ({ page }) => {
  await addButton(page);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.modal'), { timeout: 5000 });
  ok(true, 'dialog tertutup');
});

// ---------------------------------------------------------------------------
// Tests — API
// ---------------------------------------------------------------------------

suite('Validasi API');

test('menolak nama kosong dan nama terlalu panjang', async () => {
  const empty = await api('/api/items', {
    method: 'POST',
    body: JSON.stringify({ name: '   ', description: 'x' }),
  });
  is(empty.status, 400, 'nama kosong ditolak');
  is(empty.body.error.code, 'bad_request', 'kode kesalahan');

  const long = await api('/api/items', {
    method: 'POST',
    body: JSON.stringify({ name: 'a'.repeat(121), description: 'x' }),
  });
  is(long.status, 400, 'nama terlalu panjang ditolak');
});

test('mengembalikan 404 untuk barang yang tidak ada', async () => {
  const missing = await api('/api/items/tidak-ada', {
    method: 'PATCH',
    body: JSON.stringify({ name: 'Baru', description: '' }),
  });
  is(missing.status, 404, 'barang hilang');
  is(missing.body.error.code, 'not_found', 'kode not_found');
});

test('konfigurasi publik tidak memuat rahasia', async () => {
  const config = await api('/api/config');
  is(config.status, 200, 'config tersedia');
  is(config.body.schema, 'optimus.inventory.v1', 'skema');
  is(config.body.engine.mode, 'deterministic', 'mode mesin');
  is(config.body.engine.runtime, 'rust', 'runtime mesin');
  ok(!('ai' in config.body), 'tidak ada konfigurasi AI');
  ok(!('service_role' in config.body), 'tidak ada service role');
});

test('logout mencabut sesi di server', async () => {
  const out = await api('/api/auth/logout', { method: 'POST' });
  is(out.status, 200, 'logout diterima');
  is(out.body && out.body.ok, true, 'logout sukses');

  if (USE_VERCEL) {
    const old = session.access;
    const stale = await fetch(`${BASE}/api/items`, {
      headers: { authorization: `Bearer ${old}` },
    });
    is(stale.status, 401, 'token lama tidak berlaku setelah logout');
    await ensureSession(); // sesi baru untuk sisa rangkaian uji
    const fresh = await api('/api/items');
    is(fresh.status, 200, 'sesi baru bekerja');
  }
});

// ---------------------------------------------------------------------------
// Tests — login username (hanya mode Vercel; mode lokal sengaja tanpa login)
// ---------------------------------------------------------------------------

if (USE_VERCEL) {
  suite('Login username & sesi');

  test('API menuntut sesi dan memakai kata sandi 5 angka', async () => {
    const bad = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'x', password: '12' }),
    });
    is(bad.status, 400, 'data tidak valid ditolak');
    is(bad.body.error.code, 'bad_request', 'kode bad_request');

    const wrong = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'uitest', password: '99999' }),
    });
    is(wrong.status, 401, 'kata sandi salah ditolak');
    is(wrong.body.error.code, 'unauthorized', 'kode unauthorized');

    const anon = await fetch(`${BASE}/api/items`);
    is(anon.status, 401, 'barang tanpa sesi ditolak');

    const config = await api('/api/config');
    is(config.body.auth.mode, 'username', 'mode autentikasi username');
    const health = await api('/api/health');
    is(health.body.auth, 'username', 'health melaporkan mode username');
  });

  test('layar masuk dari nol, lalu barang menampilkan siapa yang menambah', async () => {
    const page = await browser.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    const loginAttempts = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    page.on('request', (request) => {
      if (request.url().includes('/api/auth/login')) loginAttempts.push(request.postData());
    });
    try {
      await page.setViewport({ width: 1280, height: 900 });
      // Profil browser dipakai bersama oleh semua halaman uji: tanpa ini,
      // token sesi dari tes sebelumnya masih ada dan layar masuk dilewati.
      await page.evaluateOnNewDocument(() => {
        try { localStorage.clear(); } catch { /* ignore */ }
      });
      await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
      await page.waitForFunction(() => !document.querySelector('#boot'), { timeout: 20000 });
      await page.waitForSelector('.auth__card input[name="username"]', { timeout: 10000 });
      is(await page.evaluate(() => location.hash), '#/masuk', 'pengunjung baru diarahkan ke masuk');

      // Halaman pertama harus langsung menjelaskan masalah yang diselesaikan.
      const problems = await page.$$eval('.problems__item', (nodes) => nodes.map((node) => node.textContent));
      is(problems.length, 3, 'tiga masalah yang diselesaikan tampil di halaman masuk');
      includes(problems.join(' '), 'inventaris bersama', 'catatan barang tercecer dijelaskan di halaman masuk');
      includes(problems.join(' '), 'kedaluwarsa', 'barang kedaluwarsa dijelaskan di halaman masuk');

      await page.type('.auth__card input[name="username"]', 'uitest');
      await page.type('.auth__card input[name="password"]', '99999');
      await page.click('.auth__card button[type="submit"]');
      await page.waitForFunction(
        () => (document.querySelector('.field__error') || {}).textContent?.includes('salah'),
        { timeout: 5000 },
      );
      ok(true, 'kata sandi salah menampilkan pesan');

      await page.$eval('.auth__card input[name="password"]', (element) => { element.value = ''; });
      await page.type('.auth__card input[name="password"]', '12345');
      await page.click('.auth__card button[type="submit"]');
      try {
        await page.waitForFunction(
          () => {
            const list = document.querySelector('#item-list');
            return list && !list.querySelector('.loading');
          },
          { timeout: 15000 },
        );
      } catch (waitError) {
        const diag = await page.evaluate(() => ({
          hash: location.hash,
          galat: (document.querySelector('.field__error') || {}).textContent || '',
          user: (document.querySelector('.auth__card input[name="username"]') || {}).value,
          pass: (document.querySelector('.auth__card input[name="password"]') || {}).value,
          adaDaftar: !!document.querySelector('#item-list'),
          memuat: !!document.querySelector('#item-list .loading'),
          boot: !!document.querySelector('#boot'),
        }));
        throw new Error(
          `inventaris tidak terbuka: ${JSON.stringify(diag)}`
          + ` | percobaan=${JSON.stringify(loginAttempts)}`
          + ` | konsol=${consoleErrors.join(' ~ ') || '-'}`
          + ` | halaman=${pageErrors.join(' ~ ') || '-'}`,
        );
      }

      await addItem(page, 'Barang Uji Login', 'dibuat saat uji login username');
      includes(
        await page.$eval('.item', (node) => node.textContent),
        'Ditambahkan oleh uitest',
        'nama pengguna tampil di daftar barang',
      );
      const listed = await api('/api/items');
      is(listed.body.items[0].added_by, 'uitest', 'added_by tersimpan di server');

      // Inventaris bersama: kartu kontributor + sarang per kontributor.
      const cards = await page.$$eval('.stat', (nodes) => nodes.map((node) => node.textContent));
      ok(
        cards.some((text) => text.includes('Kontributor') && text.includes('1')),
        'kartu kontributor menghitung satu akun',
      );
      const opsi = await page.$$eval(
        'select[aria-label="Saring berdasarkan siapa yang menambah"] option',
        (nodes) => nodes.map((node) => node.textContent),
      );
      includes(opsi.join(' '), 'uitest', 'saringan menampilkan nama kontributor');

      await page.evaluate(() => { location.hash = '#/profil'; });
      await page.waitForSelector('.auth__title', { timeout: 5000 });
      includes(
        await page.$eval('.auth__card', (node) => node.textContent),
        'uitest',
        'profil menampilkan nama pengguna',
      );
      includes(
        await page.$eval('.auth__card', (node) => node.textContent),
        'Peran',
        'profil menampilkan peran',
      );
      includes(
        await page.$eval('.auth__card', (node) => node.textContent),
        'Anggota',
        'uitest tercatat sebagai anggota, bukan admin',
      );
      includes(
        await page.$eval('.auth__card', (node) => node.textContent),
        'Minta ke Neo',
        'anggota diarahkan meminta admin ke Neo',
      );
      ok(pageErrors.length === 0, `tanpa kesalahan halaman (${pageErrors[0] || '-'})`);
    } finally {
      await page.close().catch(() => {});
    }
  });

  test('riwayat terlihat oleh akun lain', async () => {
    let loginOther = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'other', password: '12345' }),
    });
    if (loginOther.status === 401) {
      loginOther = await api('/api/auth/signup', {
        method: 'POST',
        body: JSON.stringify({ username: 'other', password: '12345' }),
      });
    }
    is(loginOther.status, 200, 'akun lain bisa masuk');
    const seen = await api('/api/events', {
      headers: { authorization: `Bearer ${loginOther.body.access_token}` },
    });
    is(seen.status, 200, 'akun lain bisa membuka riwayat');
    const actors = (seen.body.events || []).map((event) => event.actor);
    ok(actors.includes('uitest'), 'riwayat milik akun lain ikut terlihat');
  });

  test('ringkasan kontributor menghitung barang per orang', async ({ page }) => {
    await addItem(page, 'Barang Kontributor', 'untuk ringkasan');
    await page.evaluate(() => {
      const card = [...document.querySelectorAll('.stat')]
        .find((node) => node.textContent.includes('Kontributor'));
      if (!card) throw new Error('Kartu kontributor tidak ditemukan.');
      card.click();
    });
    await page.waitForSelector('.kontributor', { timeout: 5000 });
    const text = await page.$eval('.kontributor-list', (node) => node.textContent);
    includes(text, 'uitest', 'ringkasan menyebut nama kontributor');
    includes(text, 'barang', 'ringkasan menyebut jumlah barang');
  });

  suite('Peran admin');

  test('hapus dibatasi: pembuat barang atau admin saja', async () => {
    const asUser = async (username) => {
      let res = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password: '12345' }),
      });
      if (res.status === 401) {
        res = await api('/api/auth/signup', {
          method: 'POST',
          body: JSON.stringify({ username, password: '12345' }),
        });
      }
      is(res.status, 200, `masuk sebagai ${username}`);
      return res.body.access_token;
    };

    const tokenOther = await asUser('other');
    const created = await api('/api/items', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenOther}` },
      body: JSON.stringify({ name: 'Barang Orang Lain', description: 'milik other' }),
    });
    is(created.status, 201, 'other membuat barang');
    const id = created.body.item.id;

    // uitest (bukan admin, bukan pembuat) → ditolak.
    const denied = await api(`/api/items/${encodeURIComponent(id)}`, { method: 'DELETE' });
    is(denied.status, 403, 'pengguna lain ditolak menghapus');
    is(denied.body.error.code, 'forbidden', 'kode forbidden');
    includes(denied.body.error.message, 'admin', 'pesan menyebut admin');

    // Neo (admin) → boleh menghapus barang milik orang lain.
    const tokenNeo = await asUser('Neo');
    const allowed = await api(`/api/items/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${tokenNeo}` },
    });
    is(allowed.status, 200, 'admin menghapus barang orang lain');

    // other tetap bisa menghapus barangnya sendiri.
    const own = await api('/api/items', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenOther}` },
      body: JSON.stringify({ name: 'Barang Kedua', description: 'milik other lagi' }),
    });
    const ownDelete = await api(`/api/items/${encodeURIComponent(own.body.item.id)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${tokenOther}` },
    });
    is(ownDelete.status, 200, 'pembuat barang menghapus barangnya sendiri');

    await ensureSession(); // sesi utest dipulihkan untuk sisa rangkaian uji
  });
}

// ---------------------------------------------------------------------------
// Tests — boot
// ---------------------------------------------------------------------------

suite('Layar muat');

test('layar muat tidak menggantung saat server macet', async () => {
  // The boot overlay must reach a verdict on its own. A `/api/config` that
  // accepts the socket and then stays silent used to freeze the app forever on
  // "Menghubungi server inventaris…".
  const page = await browser.newPage();
  const started = Date.now();
  try {
    await page.setViewport({ width: 1280, height: 900 });
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      if (request.url().includes('/api/config')) return; // never answer
      request.continue();
    });
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => document.getElementById('boot-retry')?.hidden === false,
      { timeout: 20000 },
    );
    const elapsed = Date.now() - started;
    const state = await page.evaluate(() => ({
      message: document.getElementById('boot-msg')?.textContent || '',
      detail: document.getElementById('boot-detail')?.textContent || '',
    }));
    ok(elapsed < 15000, `gagal cepat (${elapsed}ms)`);
    includes(state.message, 'tidak dapat dihubungi', 'pesan kegagalan jelas');
    includes(state.detail, 'merespons', 'detail menyebut batas waktu');
  } finally {
    await page.close().catch(() => {});
  }
});

test('server yang menolak koneksi juga memberi pesan jelas', async () => {
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 1280, height: 900 });
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      if (request.url().includes('/api/')) {
        request.abort('connectionrefused');
        return;
      }
      request.continue();
    });
    const started = Date.now();
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => document.getElementById('boot-retry')?.hidden === false,
      { timeout: 20000 },
    );
    const elapsed = Date.now() - started;
    ok(elapsed < 15000, `gagal cepat (${elapsed}ms)`);
    const message = await page.$eval('#boot-msg', (node) => node.textContent);
    includes(message, 'tidak dapat dihubungi', 'pesan kegagalan jelas');
  } finally {
    await page.close().catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Tests — responsive
// ---------------------------------------------------------------------------

suite('Tata letak responsif');

test('360px tidak meluap dan aksi utama terlihat', async ({ page }) => {
  await addItem(page, 'Susu', '1 liter di kulkas');
  await page.setViewport({ width: 360, height: 780 });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    columns: getComputedStyle(document.querySelector('.stat-grid')).gridTemplateColumns.split(' ').length,
    addVisible: !!document.querySelector('.page-head button'),
  }));
  ok(metrics.scrollWidth <= metrics.innerWidth + 1, 'tidak ada scroll horizontal');
  is(metrics.columns, 2, 'statistik dua kolom di ponsel');
  ok(metrics.addVisible, 'tombol tambah terlihat');
});

test('1440px memakai lebar maksimum dan empat kolom', async ({ page }) => {
  await page.setViewport({ width: 1440, height: 900 });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  const metrics = await page.evaluate(() => {
    const grid = document.querySelector('.stat-grid');
    const main = document.querySelector('.main');
    return {
      columns: getComputedStyle(grid).gridTemplateColumns.split(' ').length,
      width: main.getBoundingClientRect().width,
    };
  });
  is(metrics.columns, 5, 'statistik lima kolom di desktop');
  ok(metrics.width <= 1060 + 1, 'konten dibatasi agar mudah dibaca');
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function run() {
  const require = createRequire(join(PUPPETEER_DIR, 'package.json'));
  const puppeteer = require('puppeteer');

  sweepChrome();
  console.log(`Menjalankan server uji pada ${BASE}…`);
  await startServer();
  if (USE_VERCEL) await ensureSession();
  browser = await puppeteer.launch({
    headless: !HEADED,
    // This host runs inside proot: when Chrome fans out too far, syscall
    // emulation starts returning ENOSYS for fork/pipe and every daemon on the
    // box dies with it. Keep the renderer count and heap deliberately small.
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--renderer-process-limit=2',
      '--js-flags=--max-old-space-size=192',
    ],
  });

  const queue = tests.filter((item) => !GREP
    || `${item.suite} ${item.name}`.toLowerCase().includes(GREP.toLowerCase()));

  try {
    for (const item of queue) {
      suiteName = item.suite;
      if (!GREP) console.log(`\n${item.suite} › ${item.name}`);
      await resetData();
      const { page, consoleErrors, pageErrors } = await newPage();
      try {
        const outcome = await item.fn({ page });
        if (outcome && outcome.skip) {
          results.skipped += 1;
          console.log(`    – ${outcome.skip}`);
          continue;
        }
        if (pageErrors.length) throw new Error(`Kesalahan halaman: ${pageErrors[0]}`);
        if (consoleErrors.length) throw new Error(`Konsol error: ${consoleErrors[0]}`);
      } catch (error) {
        results.failed += 1;
        results.failures.push(`${item.suite} › ${item.name}: ${error.message}`);
        console.error(`    ✗ ${error.message}`);
      } finally {
        await page.close().catch(() => {});
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopServer();
    sweepChrome();
  }

  const total = results.passed + results.failed;
  console.log(`\n${results.passed}/${total} pemeriksaan lulus`
    + (results.skipped ? `, ${results.skipped} dilewati` : ''));
  if (results.failed) {
    console.error('\nKegagalan:');
    for (const failure of results.failures) console.error(` - ${failure}`);
    process.exitCode = 1;
  }
}

run().catch(async (error) => {
  console.error(error);
  await stopServer();
  sweepChrome();
  process.exit(2);
});

// An interrupted run (SIGINT/SIGTERM from a killed session) would otherwise
// leave Chrome spinning forever, so tear the browser down on the way out.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, async () => {
    if (browser) await browser.close().catch(() => {});
    await stopServer();
    sweepChrome();
    process.exit(130);
  });
}
process.on('exit', sweepChrome);
