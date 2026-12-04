#!/usr/bin/env node
/**
 * Shipped-artifact self-test for the OPTIMUS inventory engine.
 *
 * `cargo test` proves the Rust logic. This script rebuilds a Node-loadable
 * bundle from the exact WebAssembly artifact the browser downloads and checks
 * the serialised boundary: extraction, ambiguity handling and expiry status.
 *
 *   node tools/engine-selftest.mjs
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WASM = join(ROOT, 'target/wasm32-unknown-unknown/release/optimus_engine.wasm');

let passed = 0;
let failed = 0;
const failures = [];

function ok(condition, message) {
  if (condition) passed += 1;
  else {
    failed += 1;
    failures.push(message);
    console.error(`  ✗ ${message}`);
  }
}

function is(actual, expected, message) {
  const same = Object.is(actual, expected)
    || (typeof actual === 'number' && typeof expected === 'number'
      && Math.abs(actual - expected) < 1e-6);
  ok(same, `${message} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function section(name) {
  console.log(`\n${name}`);
}

async function main() {
  if (!existsSync(WASM)) {
    console.error(`Artefak WASM tidak ditemukan: ${WASM}`);
    console.error('Jalankan bash tools/build-engine.sh terlebih dahulu.');
    process.exit(2);
  }

  const outDir = mkdtempSync(join(tmpdir(), 'optimus-engine-selftest-'));
  const bundle = join(outDir, 'engine.js');
  try {
    const result = spawnSync(
      'wasm-bindgen',
      [WASM, '--target', 'nodejs', '--no-typescript', '--out-dir', outDir, '--out-name', 'engine'],
      { encoding: 'utf8', env: process.env },
    );
    if (result.status !== 0) {
      console.error('wasm-bindgen gagal:');
      console.error(result.stderr || result.stdout);
      process.exit(2);
    }

    const require = createRequire(import.meta.url);
    const mod = require(bundle);
    if (typeof mod.default === 'function') await mod.default();

    const extract = (name, description, today = '2026-12-04') =>
      mod.inventory_extract({ name, description, today });
    const preview = (name, description, today = '2026-12-04') =>
      mod.inventory_preview({ name, description, today });
    const attribute = (metadata, key) => {
      const value = metadata.attributes;
      return value instanceof Map ? value.get(key) : value[key];
    };
    const status = (expiration_date, date_confidence = 'confirmed', today = '2026-12-04') =>
      mod.inventory_status({ expiration_date, date_confidence, today, risk_days: null });

    section('Identitas engine');
    const info = mod.engine_info();
    is(info.schema, 'optimus.inventory.v1', 'skema inventaris');
    ok(Array.isArray(info.solvers) && info.solvers.includes('inventory_extract'), 'mengekspor inventory_extract');
    ok(Array.isArray(info.solvers) && info.solvers.includes('inventory_preview'), 'mengekspor inventory_preview');
    is(mod.engine_schema(), 'optimus.inventory.v1', 'engine_schema()');

    section('Ekstraksi tanggal');
    let out = extract('Susu', '2 liter, kedaluwarsa 12 Desember 2026, simpan di kulkas');
    is(out.dates.length, 1, 'satu tanggal terdeteksi');
    is(out.dates[0].date, '2026-12-12', 'bulan Indonesia');
    is(out.dates[0].kind, 'expiration', 'konteks kedaluwarsa');
    is(out.dates[0].confidence, 'confirmed', 'tanggal dikonfirmasi');

    out = extract('Kabel', 'garansi sampai 12/12/2028, dibeli 1 Maret 2025');
    ok(out.dates.some((d) => d.kind === 'warranty' && d.date === '2028-12-12'), 'garansi terpisah');
    ok(out.dates.some((d) => d.kind === 'purchase' && d.date === '2025-03-01'), 'tanggal pembelian terpisah');

    out = extract('Susu', 'expires in 7 days');
    is(out.dates[0].date, '2026-12-11', 'tanggal relatif memakai today eksplisit');

    out = extract('Susu', 'Susu di kulkas');
    is(out.dates.length, 0, 'tidak mengarang tanggal tanpa sinyal');

    out = extract('Galaxy', 'Samsung Galaxy A55, 12/12/2027');
    is(out.dates[0].kind, 'unknown', 'tanggal tanpa konteks ditandai tidak jelas');
    is(out.dates[0].confidence, 'unconfirmed', 'tanggal tidak jelas tidak dikonfirmasi');
    ok(out.warnings.length > 0, 'memberi peringatan untuk tanggal ambigu');

    section('Metadata deterministik');
    out = preview('Susu UHT', '2 liter, kedaluwarsa 12 Desember 2026, simpan di kulkas');
    is(out.metadata.quantity, 2, 'jumlah');
    is(out.metadata.unit, 'liter', 'satuan');
    is(out.metadata.category, 'Makanan', 'kategori');
    is(out.metadata.storage_location, 'Kulkas', 'lokasi');
    is(out.metadata.expiration_date, '2026-12-12', 'tanggal kedaluwarsa');
    is(out.metadata.date_confidence, 'confirmed', 'tanggal pasti');

    out = preview('Kabel HDMI', '2 meter, warna hitam, kondisi mulus, garansi 12 Desember 2028, di laci ruang kerja');
    is(out.metadata.category, 'Elektronik', 'kategori elektronik');
    is(out.metadata.storage_location, 'Ruang kerja', 'lokasi kerja');
    is(out.metadata.condition, 'Mulus', 'kondisi');
    is(out.metadata.warranty_until, '2028-12-12', 'garansi');
    is(attribute(out.metadata, 'Warna'), 'Hitam', 'atribut warna');
    is(out.metadata.expiration_date ?? null, null, 'garansi bukan kedaluwarsa');

    out = preview('Beras', 'dua puluh kg, simpan di gudang');
    is(out.metadata.quantity, 20, 'angka kata');
    is(out.metadata.unit, 'kg', 'satuan berat');
    is(out.metadata.storage_location, 'Gudang', 'lokasi gudang');

    out = preview('Susu', 'kedaluwarsa Desember 2026');
    is(out.metadata.expiration_date ?? null, null, 'bulan saja tidak dipakai');
    is(out.metadata.date_confidence, 'unconfirmed', 'bulan saja belum pasti');
    ok(out.metadata.ambiguous_dates.includes('2026-12-31'), 'tanggal perkiraan disimpan');

    out = preview('Tisu', '2 pak di lemari');
    is(out.metadata.expiration_date ?? null, null, 'tanpa tanggal');
    is(out.metadata.quantity, 2, 'jumlah tanpa tanggal');
    is(out.metadata.warnings.length, 0, 'tanpa tanggal bukan masalah');

    section('Audit: jumlah, satuan, dan batas kejujuran');

    out = preview('Susu', '2,5 liter di kulkas');
    is(out.metadata.quantity, 2.5, 'desimal Indonesia');
    is(out.metadata.unit, 'liter', 'satuan desimal');

    out = preview('Sirup', '500ml di kulkas');
    is(out.metadata.quantity, 500, 'satuan rapat 500ml');
    is(out.metadata.unit, 'ml', 'satuan rapat ml');

    out = preview('Gula', '1/2 kg di pantry');
    is(out.metadata.quantity, 0.5, 'pecahan 1/2');
    is(out.metadata.unit, 'kg', 'pecahan satuan kg');

    out = preview('Susu', '0 botol di kulkas');
    is(out.metadata.quantity, 0, 'stok nol tetap terbaca');
    is(out.metadata.warnings.length, 0, 'stok nol bukan masalah');

    out = preview('Kotak', 'kotak 20x30 cm');
    is(out.metadata.quantity ?? null, null, 'dimensi bukan jumlah stok');
    is(attribute(out.metadata, 'Ukuran'), '20 x 30 cm', 'dimensi dinormalkan');

    out = preview('Beras', '2000 gram di gudang');
    is(out.metadata.quantity, 2000, '2000 gram bukan tahun');
    is(out.metadata.unit, 'g', 'gram disatukan');

    section('Audit: tanggal relatif dan rentang');

    out = extract('Susu', 'dibeli 2 minggu lalu');
    is(out.dates.length, 1, 'durasi tidak jadi dua tanggal');
    is(out.dates[0].date, '2026-11-20', '2 minggu lalu dari today');
    is(out.dates[0].kind, 'purchase', 'durasi memakai sinyalnya');

    out = extract('Susu', 'dibeli dua minggu kemarin');
    is(out.dates.length, 1, 'angka kata kemarin tanpa duplikat');
    is(out.dates[0].date, '2026-11-20', 'dua minggu kemarin');

    out = extract('Susu', 'kedaluwarsa besok lusa');
    is(out.dates.length, 1, 'besok lusa jadi satu tanggal');
    is(out.dates[0].date, '2026-12-06', 'besok lusa = +2 hari');

    out = extract('Susu', 'kedaluwarsa kemarin lusa');
    is(out.dates.length, 1, 'kemarin lusa jadi satu tanggal');
    is(out.dates[0].date, '2026-12-02', 'kemarin lusa = -2 hari');

    out = extract('Susu', 'best before 12 – 15 Desember 2026');
    is(out.dates.length, 1, 'rentang jadi satu tanggal');
    is(out.dates[0].date, '2026-12-15', 'rentang memakai tanggal akhir');

    out = extract('Susu', 'kedaluwarsa 1,5 hari lagi');
    is(out.dates.length, 0, 'fraksi hari tidak dibulatkan jadi tanggal');

    out = extract('Susu', 'kedaluwarsa 32/12/2026');
    is(out.dates.length, 0, 'tanggal mustahil tidak dipotong jadi valid');

    section('Audit: arti tanggal dan isolasi klausa');

    out = extract('Kabel', 'dibeli 12 Desember 2026, garansi 12 Desember 2026');
    is(out.dates.length, 2, 'hari yang sama bisa beli sekaligus garansi');
    ok(out.dates.some((d) => d.kind === 'purchase'), 'sisi pembelian terbaca');
    ok(out.dates.some((d) => d.kind === 'warranty'), 'sisi garansi terbaca');

    out = extract('Susu', 'kedaluwarsa 20 Desember 2026, kemasan lain 10 Desember 2026');
    is(out.dates.find((d) => d.date === '2026-12-20').kind, 'expiration', 'sinyal di klausa sendiri');
    is(out.dates.find((d) => d.date === '2026-12-10').kind, 'unknown', 'klausa lain tidak ikut terbaca');
    is(out.dates.find((d) => d.date === '2026-12-10').confidence, 'unconfirmed', 'arti belum pasti');
    ok(out.warnings.some((w) => w.includes('belum jelas')), 'peringatan arti belum pasti');

    out = extract('Susu', 'dibeli 1 Maret 2025. 12 Desember 2027');
    is(out.dates.find((d) => d.date === '2027-12-12').kind, 'unknown', 'batas kalimat tidak dilangkahi');

    section('Audit: kategori, lokasi, kondisi');

    out = preview('Sarung tangan kerja', '');
    is(out.metadata.category, 'Pakaian & Aksesori', 'sarung tangan bukan kendaraan');

    out = preview('Minyak kayu putih', '');
    is(out.metadata.category, 'Obat & Kesehatan', 'minyak kayu putih = obat');

    out = preview('Tas Ransel', 'warna hitam, 2 pcs');
    is(out.metadata.storage_location ?? null, null, 'nama barang bukan lokasi simpan');
    is(out.metadata.quantity, 2, 'jumlah dari nama tetap terbaca');
    is(attribute(out.metadata, 'Warna'), 'Hitam', 'warna dari deskripsi');

    out = preview('Susu UHT Cokelat', '2 liter di kulkas');
    is(out.metadata.category, 'Makanan', 'nama produk tetap makanan');
    is(attribute(out.metadata, 'Warna') ?? null, null, 'rasa bukan warna');

    out = preview('Besi', 'anti karat, tidak bocor');
    is(out.metadata.condition ?? null, null, 'klaim anti/tidak tidak jadi kondisi');

    out = preview('Besi', 'berkarat, bodi penyok');
    is(out.metadata.condition, 'Berkarat', 'kondisi kerusakan terbaca');

    out = preview('Kabel', 'segel sudah dibuka');
    is(out.metadata.condition, 'Sudah dibuka', 'segel yang sudah dibuka = terbuka');

    out = preview('Obat', 'di kamar tidur, bukan di kulkas');
    is(out.metadata.storage_location, 'Kamar tidur', 'lokasi positif terbaca');

    section('Status kedaluwarsa');
    is(status('2026-12-01').status, 'expired', 'kemarin = kedaluwarsa');
    is(status('2026-12-04').status, 'expiring', 'hari ini = segera');
    is(status('2026-12-11').status, 'expiring', 'dalam 7 hari = segera');
    is(status('2026-12-20').status, 'ok', 'lebih dari 7 hari = aman');
    is(status('2027-12-20').label, 'Lebih dari setahun', 'label panjang untuk tanggal jauh');
    is(status(null).status, 'no_expiry', 'tanpa tanggal tetap valid');
    is(status('2026-12-01', 'unconfirmed').status, 'unconfirmed', 'tanggal belum pasti tidak dianggap final');
    is(status('2026-02-30').status, 'no_expiry', 'tanggal mustahil ditolak');

    console.log(`\n${passed} lulus, ${failed} gagal`);
    if (failed) {
      console.error('\nKegagalan:');
      for (const item of failures) console.error(` - ${item}`);
      process.exitCode = 1;
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
