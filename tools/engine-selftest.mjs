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
