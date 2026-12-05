#!/usr/bin/env node
/**
 * Turns wasm-bindgen's Node glue into a single self-contained module.
 *
 * The generated glue reads `engine_bg.wasm` from disk with `fs`. Vercel traces
 * `require`d files when it bundles a function, but a traced binary is one more
 * thing that can silently go missing in production. Embedding the 262 KB module
 * as base64 keeps the whole engine inside one JavaScript file, so the bundle is
 * complete by construction.
 *
 *   node tools/embed-wasm.mjs <glue.js> <engine_bg.wasm> <out.js>
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const [gluePath, wasmPath, outPath] = process.argv.slice(2);
if (!gluePath || !wasmPath || !outPath) {
  console.error('Pemakaian: node tools/embed-wasm.mjs <glue.js> <engine_bg.wasm> <out.js>');
  process.exit(2);
}

const glue = readFileSync(gluePath, 'utf8');
const base64 = readFileSync(wasmPath).toString('base64');

// wasm-bindgen emits exactly these two lines to load the module from disk.
const DISK_LOAD = /const wasmPath =[\s\S]*?readFileSync\(wasmPath\);/;
const matches = glue.match(new RegExp(DISK_LOAD.source, 'g')) || [];
if (matches.length !== 1) {
  console.error(
    `Bentuk glue wasm-bindgen tidak dikenali (${matches.length} kandidat). `
    + 'Perbarui pola DISK_LOAD di tools/embed-wasm.mjs agar cocok dengan wasm-bindgen yang terpasang.',
  );
  process.exit(1);
}

const patched = glue.replace(
  DISK_LOAD,
  `const wasmBytes = Buffer.from('${base64}', 'base64');`,
);

if (!patched.includes("Buffer.from('")) {
  console.error('Gagal menyisipkan berkas WebAssembly.');
  process.exit(1);
}
if (patched.includes('readFileSync(wasmPath)')) {
  console.error('Pemuat berkas lama masih tersisa dalam glue.');
  process.exit(1);
}

mkdirSync(dirname(resolve(outPath)), { recursive: true });
writeFileSync(
  outPath,
  '// GENERATED FILE — jangan diedit tangan.\n'
  + '// Sumber: cargo build --target wasm32-unknown-unknown + wasm-bindgen --target nodejs\n'
  + '// Hasilkan ulang dengan: bash tools/build-engine-node.sh\n'
  + '//\n'
  + patched,
  'utf8',
);

console.log(`==> ${outPath} (${(base64.length / 1024).toFixed(0)} KB wasm tertanam)`);
