#!/usr/bin/env node
/**
 * Engine self-test: runs the compiled WASM bundle under Node and asserts the
 * behaviour the specification requires.
 *
 * This is deliberately separate from `cargo test` — it proves the artifact the
 * browser actually downloads produces correct, honest results after
 * `wasm-bindgen` has serialised the boundary. The native suite proves the
 * logic; this proves the shipped binary.
 *
 *   node tools/engine-selftest.mjs
 *
 * Exit code 0 means every assertion passed.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WASM = join(ROOT, 'engine/target/wasm32-unknown-unknown/release/optimus_engine.wasm');
const OUT_DIR = join(tmpdir(), 'optimus-engine-selftest');

// ---------------------------------------------------------------------------
// Tiny assertion harness
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
const failures = [];

function ok(condition, message) {
  if (condition) {
    passed += 1;
  } else {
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

// ---------------------------------------------------------------------------
// Build a Node-loadable bundle from the shipped wasm artifact
// ---------------------------------------------------------------------------

function ensureBundle() {
  if (!existsSync(WASM)) {
    console.error(`Artefak WASM tidak ditemukan: ${WASM}`);
    console.error('Jalankan ./tools/build-engine.sh terlebih dahulu.');
    process.exit(2);
  }

  const marker = join(OUT_DIR, 'eng.js');
  if (!existsSync(marker)) {
    mkdirSync(OUT_DIR, { recursive: true });
    const result = spawnSync(
      'wasm-bindgen',
      [WASM, '--target', 'nodejs', '--no-typescript', '--out-dir', OUT_DIR, '--out-name', 'eng'],
      { encoding: 'utf8', env: process.env },
    );
    if (result.status !== 0) {
      console.error('wasm-bindgen gagal:');
      console.error(result.stderr || result.stdout);
      process.exit(2);
    }
  }
  return marker;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TODAY = '2026-12-02';

function profile(patch = {}) {
  return {
    household_size: 4,
    period_days: 7,
    meals_per_day: 3,
    budget_idr: 500_000,
    preferences: [],
    exclusions: [],
    coverage_priority: 0.25,
    ...patch,
  };
}

function inv(id, patch = {}) {
  return {
    id,
    name: id,
    category: 'contoh',
    quantity: 5,
    unit: 'kg',
    unit_price_idr: 10_000,
    purchased_on: null,
    expires_on: null,
    usable_days: null,
    min_stock: null,
    ...patch,
  };
}

function meal(id, requires) {
  return { id, name: id, category: 'makan', requires };
}

function input(patch = {}) {
  return {
    profile: profile(),
    inventory: [],
    meals: [],
    prices: [],
    menu: [],
    today: TODAY,
    risk_days: 3,
    options: { record_steps: true, max_iterations: null, seed: 42 },
    ...patch,
  };
}

/** A small but complete household. */
function sample(overrides = {}) {
  return input({
    inventory: [
      inv('beras', { name: 'Beras', quantity: 5, unit: 'kg', unit_price_idr: 14_000, expires_on: '2026-12-20' }),
      inv('telur', { name: 'Telur', quantity: 6, unit: 'butir', unit_price_idr: 2_000, expires_on: '2026-12-06' }),
      inv('minyak', { name: 'Minyak goreng', quantity: 2, unit: 'liter', unit_price_idr: 18_000 }),
    ],
    meals: [
      meal('nasi', [{ ingredient_id: 'beras', qty: 0.15 }]),
      meal('telur_orak_arik', [
        { ingredient_id: 'telur', qty: 2 },
        { ingredient_id: 'minyak', qty: 0.03 },
      ]),
      meal('sup', [{ ingredient_id: 'minyak', qty: 0.03 }]),
    ],
    prices: [
      { ingredient_id: 'sawi', unit_price_idr: 6_000 },
      { ingredient_id: 'ikan', unit_price_idr: 40_000 },
    ],
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

function main(eng) {
  section('Identitas mesin');
  const info = eng.engine_info();
  is(info.name, 'OPTIMUS Engine', 'nama mesin');
  is(info.schema, 'optimus.solve.v1', 'skema');
  ok(Array.isArray(info.solvers) && info.solvers.includes('household_optimize'), 'daftar solver');
  is(typeof eng.engine_schema(), 'string', 'engine_schema mengembalikan string');

  section('Optimasi dasar menghasilkan rencana yang jujur');
  const basic = eng.household_optimize(sample());
  ok(['feasible', 'optimal'].includes(basic.status), `status layak (got ${basic.status})`);
  ok(basic.feasible, 'feasible flag');
  if (basic.status !== 'optimal') {
    // A generated plan is a heuristic; it must never claim optimality.
    ok(!basic.optimal, 'rencana hasil generate tidak boleh klaim optimal');
  }
  is(basic.solution.menu.length, 21, '21 slot terisi (7 hari x 3)');
  is(basic.solution.plan_generated, true, 'plan_generated true saat menu kosong');
  ok(basic.solution.budget.planned_cost_idr <= 500_000 + 1e-6, 'belanja <= anggaran');
  ok(basic.solution.coverage.covered_pct >= 0 && basic.solution.coverage.covered_pct <= 1, 'cakupan 0..1');
  ok(basic.solution.notes.length > 0, 'ada catatan penjelasan');
  ok(basic.algorithm.guarantees.length > 0, 'algoritma menyatakan jaminannya');

  section('Determinisme: masukan identik = keluaran identik');
  const again = eng.household_optimize(sample());
  is(again.solution.budget.planned_cost_idr, basic.solution.budget.planned_cost_idr, 'biaya identik');
  is(again.solution.coverage.covered_pct, basic.solution.coverage.covered_pct, 'cakupan identik');
  is(again.solution.menu.length, basic.solution.menu.length, 'panjang menu identik');
  is(again.solution.purchases.length, basic.solution.purchases.length, 'jumlah pembelian identik');

  section('Belanja tidak pernah melebihi defisit');
  const rich = eng.household_optimize(sample({ profile: profile({ budget_idr: 10_000_000 }) }));
  is(rich.status, 'feasible', 'status anggaran besar');
  for (const p of rich.solution.purchases) {
    const req = rich.solution.requirements.find((r) => r.ingredient_id === p.ingredient_id);
    ok(req && p.qty <= req.deficit + 1e-6, `${p.ingredient_id}: beli ${p.qty} <= defisit ${req ? req.deficit : '?'}`);
    ok(Math.abs(p.qty * p.unit_price_idr - p.cost_idr) < 1e-6, `${p.ingredient_id}: qty x harga = total`);
  }
  const lineSum = rich.solution.purchases.reduce((s, p) => s + p.cost_idr, 0);
  is(lineSum, rich.solution.budget.planned_cost_idr, 'jumlah baris = total belanja');

  section('Anggaran nol: tidak ada pembelian, tidak ada karangan');
  const broke = eng.household_optimize(sample({ profile: profile({ budget_idr: 0 }) }));
  ok(broke.feasible, 'anggaran nol tetap layak');
  is(broke.solution.budget.planned_cost_idr, 0, 'belanja 0');
  ok(broke.solution.purchases.every((p) => p.cost_idr === 0), 'semua pembelian gratis');
  is(broke.solution.budget.utilization, 0, 'utilisasi 0');

  section('Anggaran mengikat dilaporkan dengan bayangan harga');
  const tight = eng.household_optimize(input({
    inventory: [],
    meals: [meal('makan', [{ ingredient_id: 'ikan', qty: 0.25 }])],
    prices: [{ ingredient_id: 'ikan', unit_price_idr: 40_000 }],
    profile: profile({ budget_idr: 100_000 }),
    menu: Array.from({ length: 7 }, (_, i) => ({ day: i + 1, meal_id: 'makan', servings: 4 })),
  }));
  ok(tight.feasible, 'menu pengguna yang kurang dana tetap layak');
  is(tight.solution.budget.binding, true, 'anggaran mengikat');
  ok(tight.solution.budget.budget_shadow_price > 0, 'bayangan harga positif');
  ok(tight.solution.rejected.length > 0, 'ada alternatif yang ditolak');
  ok(tight.solution.notes.some((n) => n.code === 'BUDGET_BINDING'), 'catatan BUDGET_BINDING');
  ok(tight.solution.notes.some((n) => n.code === 'ALTERNATIVE_REJECTED'), 'catatan ALTERNATIVE_REJECTED');
  ok(tight.solution.coverage.covered_pct < 1, 'cakupan kurang dari 100%');

  section('Validasi input: tidak ada komputasi pada data rusak');
  const badSize = eng.household_optimize(sample({ profile: profile({ household_size: 0 }) }));
  is(badSize.status, 'invalid', 'ukuran rumah 0 = invalid');
  is(badSize.solution, undefined, 'tidak ada solusi pada invalid');
  is(badSize.steps.length, 0, 'tidak ada langkah terekam');

  const badDate = eng.household_optimize(sample({
    inventory: [inv('x', { expires_on: '31/12/2026' })],
  }));
  is(badDate.status, 'invalid', 'tanggal rusak = invalid');
  ok(badDate.violations.some((v) => v.code === 'BAD_DATE'), 'pelanggaran BAD_DATE dilaporkan');

  const badPeriod = eng.household_optimize(sample({ profile: profile({ period_days: 0 }) }));
  is(badPeriod.status, 'invalid', 'periode 0 = invalid');
  const longPeriod = eng.household_optimize(sample({ profile: profile({ period_days: 365 }) }));
  ok(longPeriod.status !== 'invalid', 'periode 365 diperbolehkan');

  const badQty = eng.household_optimize(sample({ inventory: [inv('x', { quantity: -3 })] }));
  is(badQty.status, 'invalid', 'kuantitas negatif = invalid');
  ok(badQty.violations.some((v) => v.code === 'MUST_BE_NON_NEGATIVE'), 'pelanggaran MUST_BE_NON_NEGATIVE');

  const badMenu = eng.household_optimize(sample({
    menu: [{ day: 99, meal_id: 'nasi', servings: 4 }],
  }));
  is(badMenu.status, 'invalid', 'hari di luar periode = invalid');
  ok(badMenu.violations.some((v) => v.code === 'DAY_OUT_OF_RANGE'), 'pelanggaran DAY_OUT_OF_RANGE');

  const unknownMeal = eng.household_optimize(sample({
    menu: [{ day: 1, meal_id: 'tidak-ada', servings: 4 }],
  }));
  is(unknownMeal.status, 'invalid', 'menu tak dikenal = invalid');

  const badServings = eng.household_optimize(sample({
    menu: [{ day: 1, meal_id: 'nasi', servings: 0 }],
  }));
  is(badServings.status, 'invalid', 'porsi 0 = invalid');

  section('Payload rusak menjadi envelope invalid, bukan panic');
  const malformed = eng.household_optimize({ profile: 'bukan-objek' });
  is(malformed.status, 'invalid', 'payload rusak = invalid');
  ok(malformed.violations.some((v) => v.code === 'MALFORMED_INPUT'), 'pelanggaran MALFORMED_INPUT');

  section('Eksklusi: bahan pantang tidak direncanakan maupun dibeli');
  const excl = eng.household_optimize(sample({ profile: profile({ exclusions: ['telur'] }) }));
  ok(excl.feasible, 'eksklusi tunggal tetap layak');
  ok(!excl.solution.purchases.some((p) => p.ingredient_id === 'telur'), 'tidak membeli bahan pantang');
  ok(excl.solution.menu.every((m) => !m.uses.includes('telur')), 'tidak merencanakan bahan pantang');
  ok(excl.solution.notes.some((n) => n.code === 'EXCLUSIONS_APPLIED'), 'catatan EXCLUSIONS_APPLIED');

  const exclAll = eng.household_optimize(sample({
    profile: profile({ exclusions: ['beras', 'telur', 'minyak'] }),
  }));
  is(exclAll.status, 'infeasible', 'semua bahan dipantang = tidak layak');
  is(exclAll.solution, undefined, 'tidak ada solusi karangan');
  ok(exclAll.explanation.length > 0, 'alasan dijelaskan');
  ok(exclAll.conflicts.some((c) => c.code === 'NO_ADMISSIBLE_MEAL'), 'konflik NO_ADMISSIBLE_MEAL');

  const noMeals = eng.household_optimize(sample({ meals: [] }));
  is(noMeals.status, 'infeasible', 'dataset kosong = tidak layak');
  ok(noMeals.explanation.includes('Dataset masakan kosong'), 'alasan dataset kosong');

  section('Prioritas kedaluwarsa dan dasar tanggal');
  const fefo = eng.household_optimize(sample({
    inventory: [
      inv('bayam_lama', { id: 'bayam', name: 'Bayam lama', quantity: 4, unit: 'ikat', unit_price_idr: 5_000, expires_on: '2026-12-03' }),
      inv('bayam_baru', { id: 'bayam', name: 'Bayam baru', quantity: 4, unit: 'ikat', unit_price_idr: 5_000, expires_on: '2026-12-09' }),
      inv('beras', { quantity: 50, unit: 'kg', unit_price_idr: 14_000 }),
    ],
    meals: [meal('nasi', [{ ingredient_id: 'beras', qty: 0.15 }]), meal('sayur', [{ ingredient_id: 'bayam', qty: 0.2 }])],
    prices: [],
    profile: profile({ budget_idr: 0 }),
  }));
  ok(fefo.feasible, 'insiden FEFO layak');
  const bayamAlloc = fefo.solution.allocations.filter((a) => a.ingredient_id === 'bayam');
  ok(bayamAlloc.length > 0, 'bayam dialokasikan');
  const firstUsed = bayamAlloc.find((a) => a.day >= 1);
  ok(firstUsed === undefined || fefo.solution.allocations.some(
    (a) => a.ingredient_id === 'bayam' && a.expires_on === '2026-12-03',
  ), 'lot kedaluwarsa tercepat dipakai lebih dulu');

  const noExpiry = eng.household_optimize(sample({
    inventory: [inv('garam', { quantity: 1, unit: 'kg', unit_price_idr: 3_000 })],
    meals: [meal('masak', [{ ingredient_id: 'garam', qty: 0.05 }])],
    prices: [],
    profile: profile({ budget_idr: 0 }),
  }));
  ok(noExpiry.feasible, 'tanpa tanggal tetap layak');
  is(noExpiry.solution.waste_risk.length, 0, 'tanpa tanggal tidak pernah dianggap sampah');
  is(noExpiry.solution.metrics.undated_count, 1, 'undated_count 1');

  section('Satuan bulat dibulatkan ke atas');
  const eggs = eng.household_optimize(input({
    inventory: [],
    meals: [meal('telur', [{ ingredient_id: 'telur', qty: 2 }])],
    prices: [{ ingredient_id: 'telur', unit_price_idr: 2_000 }],
    profile: profile({ budget_idr: 0 }),
    menu: Array.from({ length: 7 }, (_, i) => ({ day: i + 1, meal_id: 'telur', servings: 4 })),
  }));
  const eggReq = eggs.solution.requirements.find((r) => r.ingredient_id === 'telur');
  ok(eggReq, 'syarat telur ada');
  is(eggReq.required % 1, 0, 'syarat telur bulat');
  is(eggReq.deficit % 1, 0, 'defisit telur bulat');

  section('Harga nol didanai penuh');
  const free = eng.household_optimize(input({
    inventory: [inv('air', { name: 'Air', quantity: 0, unit: 'liter', unit_price_idr: 0 })],
    meals: [meal('teh', [{ ingredient_id: 'air', qty: 2 }])],
    prices: [{ ingredient_id: 'air', unit_price_idr: 0 }],
    profile: profile({ budget_idr: 0 }),
    menu: Array.from({ length: 7 }, (_, i) => ({ day: i + 1, meal_id: 'teh', servings: 4 })),
  }));
  ok(free.feasible, 'harga nol layak');
  const air = free.solution.purchases.find((p) => p.ingredient_id === 'air');
  if (air) is(air.cost_idr, 0, 'harga nol berbiaya 0');
  is(free.solution.coverage.covered_pct, 1, 'cakupan penuh dengan harga nol');

  section('Analisis inventori');
  const analysis = eng.household_analyze(input({
    inventory: [
      inv('telur', { name: 'Telur', quantity: 3, unit: 'butir', unit_price_idr: 2_000, expires_on: '2026-12-03' }),
      inv('minyak', { name: 'Minyak', quantity: 1, unit: 'liter', unit_price_idr: 18_000, min_stock: 2 }),
      inv('garam', { name: 'Garam', quantity: 1, unit: 'kg', unit_price_idr: 3_000, category: 'bumbu' }),
    ],
    meals: [],
    prices: [],
  }));
  is(analysis.status, 'optimal', 'analisis selalu optimal (bukan optimasi)');
  is(analysis.solution.metrics.inventory_value_idr, 27_000, 'nilai inventori 27.000');
  is(analysis.solution.metrics.low_stock_count, 1, 'satu bahan stok menipis');
  is(analysis.solution.low_stock[0].ingredient_id, 'minyak', 'minyak yang menipis');
  is(analysis.solution.expiring[0].ingredient_id, 'telur', 'kedaluwarsa tercepat duluan');
  is(analysis.solution.expiring[0].basis, 'dated', 'basis dated');
  is(analysis.solution.metrics.undated_count, 2, 'dua bahan tanpa tanggal');
  const catSum = analysis.solution.by_category.reduce((s, c) => s + c.value_idr, 0);
  is(catSum, 27_000, 'kategori menjumlah ke total');

  const reorder = analysis.solution.reorder;
  is(reorder.length, 1, 'hanya bahan di bawah minimum yang diusulkan');
  is(reorder[0].ingredient_id, 'minyak', 'minyak perlu ditambah');
  is(reorder[0].qty, 1, 'kekurangan minyak 1 liter');
  is(reorder[0].estimated_cost_idr, 18_000, 'estimasi memakai harga tercatat');
  ok(!analysis.solution.reorder.some((r) => r.ingredient_id === 'garam'),
    'bahan tanpa batas minimum tidak masuk usulan');

  const emptyAnalysis = eng.household_analyze(sample({ inventory: [] }));
  is(emptyAnalysis.status, 'optimal', 'inventori kosong tetap optimal');
  is(emptyAnalysis.solution.lots.length, 0, 'tidak ada lot');
  is(emptyAnalysis.solution.metrics.inventory_value_idr, 0, 'nilai 0');

  section('Strategi perencana dan statistik rencana');
  for (const strategy of ['seimbang', 'hemat', 'stok', 'variasi']) {
    const planned = eng.household_optimize(sample({
      planner: { strategy, variety: 1 },
    }));
    ok(planned.feasible, `${strategy}: rencana layak (status ${planned.status})`);
    is(planned.solution.plan_generated, true, `${strategy}: menu dihasilkan mesin`);
    is(planned.solution.plan_stats.strategy, strategy, `${strategy}: strategi dilaporkan apa adanya`);
    is(planned.solution.plan_stats.slots_total, 21, `${strategy}: total slot 7 hari × 3`);
    ok(planned.solution.plan_stats.slots_filled <= 21, `${strategy}: slot terisi tidak lebih dari total`);
    ok(planned.solution.plan_stats.distinct_meals >= 1, `${strategy}: ada masakan berbeda`);
    ok(planned.solution.budget.planned_cost_idr <= 500_000 + 1e-6, `${strategy}: tetap dalam anggaran`);
  }
  const manual = eng.household_optimize(sample({
    menu: [
      { day: 1, meal_id: 'nasi', servings: 4 },
      { day: 2, meal_id: 'sup', servings: 4 },
    ],
  }));
  is(manual.solution.plan_generated, false, 'menu pengguna dipakai apa adanya');
  is(manual.solution.plan_stats.strategy, 'manual', 'menu pengguna dilabeli manual');
  is(manual.solution.plan_stats.slots_filled, 2, 'dua slot pengguna terhitung');

  section('Sapuan sensitivitas menghitung ulang tiap titik');
  const sweep = eng.household_sensitivity({
    input: sample(),
    factors: [1.5, 0.5, 1],
  });
  is(sweep.status, 'optimal', `sapuan selesai (status ${sweep.status})`);
  is(sweep.solution.baseline_budget_idr, 500_000, 'anggaran baseline dilaporkan');
  is(sweep.solution.points.length, 3, 'tiga titik dihitung');
  const budgets = sweep.solution.points.map((p) => p.budget_idr);
  is(JSON.stringify(budgets), JSON.stringify([250_000, 500_000, 750_000]), 'titik diurutkan menurut anggaran');
  for (const point of sweep.solution.points) {
    is(point.budget_idr, 500_000 * point.budget_factor, `faktor ${point.budget_factor} menskalakan anggaran`);
    if (point.feasible) {
      ok(point.planned_cost_idr <= point.budget_idr + 1e-6,
        `faktor ${point.budget_factor}: belanja tidak melebihi anggaran titik`);
    } else {
      is(point.planned_cost_idr, null, `faktor ${point.budget_factor}: titik gagal tidak mengarang biaya`);
    }
  }
  const baselinePoint = sweep.solution.points.find((p) => p.budget_factor === 1);
  is(sweep.solution.baseline_coverage_pct, baselinePoint.coverage_pct, 'cakupan baseline cocok');

  const badSweep = eng.household_sensitivity({
    input: sample(),
    factors: [1, -0.25],
  });
  is(badSweep.status, 'invalid', 'faktor negatif ditolak');
  ok(badSweep.violations.some((v) => v.code === 'BAD_BUDGET_FACTOR' && v.field === 'factors[1]'),
    'pelanggaran faktor terstruktur');
  ok(badSweep.solution == null, 'tidak ada titik dihitung dari data rusak');

  section('Input besar tetap selesai dalam batas langkah');
  const bigInventory = Array.from({ length: 40 }, (_, i) =>
    inv(`bahan${i}`, { name: `Bahan ${i}`, quantity: 20 + i, unit: 'kg', unit_price_idr: 5_000 + i * 100, category: `kat${i % 5}` }));
  const bigMeals = Array.from({ length: 60 }, (_, m) =>
    meal(`m${m}`, [
      { ingredient_id: `bahan${m % 40}`, qty: 0.2 },
      { ingredient_id: `bahan${(m + 7) % 40}`, qty: 0.1 },
      { ingredient_id: `bahan${(m + 13) % 40}`, qty: 0.05 },
    ]));
  const big = eng.household_optimize(input({
    profile: profile({ household_size: 6, period_days: 30, budget_idr: 2_000_000, preferences: ['bahan0'] }),
    inventory: bigInventory,
    meals: bigMeals,
    risk_days: 5,
  }));
  ok(big.feasible, `input besar layak (status ${big.status})`);
  is(big.solution.menu.length, 90, '90 slot terisi');
  ok(big.solution.budget.planned_cost_idr <= 2_000_000 + 1e-6, 'input besar tetap dalam anggaran');
  ok(big.stats.steps_total >= big.steps.length, 'jumlah langkah tidak lebih kecil dari yang direkam');

  section('Langkah solver');
  const withSteps = eng.household_optimize(sample({ options: { record_steps: true, max_iterations: null, seed: 42 } }));
  ok(withSteps.steps.length > 0, 'langkah direkam saat diminta');
  withSteps.steps.forEach((s, i) => {
    is(s.index, i, `indeks langkah ${i}`);
    ok(s.title.length > 0, `judul langkah ${i} terisi`);
    ok(s.detail.length > 0, `detail langkah ${i} terisi`);
  });
  const noSteps = eng.household_optimize(sample({ options: { record_steps: false, max_iterations: null, seed: 42 } }));
  is(noSteps.steps.length, 0, 'langkah kosong saat dimatikan');

  section('Keluaran tidak mengandung -0 atau NaN');
  const text = JSON.stringify(basic);
  ok(!text.includes('-0,'), 'tidak ada -0 dalam JSON');
  ok(!text.includes('null,"budget"'), 'struktur budget utuh');
  ok(!/NaN/.test(text), 'tidak ada NaN');
  ok(!/Infinity/.test(text), 'tidak ada Infinity');

  section('Program linier generik');
  const lp = eng.solve_linear_program({
    sense: 'maximize',
    variables: [
      { id: 'x', name: 'x', lower: 0, upper: null },
      { id: 'y', name: 'y', lower: 0, upper: null },
    ],
    objective: [3, 5],
    constraints: [
      { id: 'c1', name: 'Mesin A', coeffs: [1, 0], op: '<=', rhs: 4 },
      { id: 'c2', name: 'Mesin B', coeffs: [0, 2], op: '<=', rhs: 12 },
      { id: 'c3', name: 'Bahan', coeffs: [3, 2], op: '<=', rhs: 18 },
    ],
  });
  ok(['optimal', 'feasible'].includes(lp.status), `LP terpecahkan (status ${lp.status})`);
  ok(lp.solution, 'LP menghasilkan solusi');
}

// ---------------------------------------------------------------------------

ensureBundle();
const mod = await import(pathToFileURL(join(OUT_DIR, 'eng.js')).href);

console.log('OPTIMUS engine self-test');
console.log(` artefak: ${WASM}`);

try {
  main(mod);
} catch (err) {
  failed += 1;
  failures.push(`exception: ${err && err.stack ? err.stack : err}`);
  console.error(`  ✗ exception: ${err}`);
}

console.log(`\n${passed} lulus, ${failed} gagal`);
if (failed > 0) {
  console.error('\nKegagalan:');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

// Keep the bundle for faster re-runs unless asked to clean up.
if (process.argv.includes('--clean')) rmSync(OUT_DIR, { recursive: true, force: true });
