/**
 * Application session: the single source of truth every view reads from.
 *
 * The session owns the active household profile and everything scoped to it
 * (inventory lots, prices, meals, the authored menu, recorded runs, recorded
 * waste and purchases, saved scenarios). It persists through `storage.js` and
 * announces changes on the shared bus so open views can refresh themselves.
 *
 * Data shapes are documented inline because the Rust engine's
 * `HouseholdInput` is built from exactly these records — a mismatch shows up
 * as a validation error rather than a wrong number, and that is deliberate.
 */

import * as db from './storage.js';
import { bus } from './events.js';
import { todayISO } from './format.js';
import {
  SAMPLE_INGREDIENTS,
  SAMPLE_MEALS,
  SAMPLE_PRICES,
  sampleInventory,
} from '../data/dataset.js';

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

/**
 * @typedef {object} Profile
 * @property {string} id
 * @property {string} name
 * @property {number} household_size   >= 1
 * @property {number} period_days      1..365
 * @property {number} meals_per_day    >= 1
 * @property {number} budget_idr       >= 0
 * @property {string[]} preferences    ingredient ids
 * @property {string[]} exclusions     ingredient ids, never planned/bought
 * @property {number} coverage_priority beta, >= 0 (default 0.25)
 * @property {number} risk_days        days-before-expiry "at risk" window
 * @property {'seimbang'|'hemat'|'stok'|'variasi'} planner_strategy
 * @property {number} planner_variety  repetition penalty multiplier, 0..3
 * @property {string} created_at
 * @property {string} updated_at
 */

export const session = {
  ready: false,
  /** True when IndexedDB opened; false means in-memory only for this visit. */
  storageOk: true,
  /** Last storage failure message, shown in Settings when non-null. */
  storageError: null,

  profiles: [],
  profile: null,

  inventory: [],
  prices: [],
  meals: [],
  menu: [],
  runs: [],
  waste: [],
  purchases: [],
  scenarios: [],
};

/** Settings keys used across the app. */
export const SETTINGS = {
  ACTIVE_PROFILE: 'activeProfileId',
  USE_SAMPLE_MEALS: 'useSampleMeals',
  USE_SAMPLE_PRICES: 'useSamplePrices',
  TUTORIAL_DONE: 'tutorialDone',
  ONBOARDING_STEP: 'onboardingStep',
};

export const DEFAULTS = {
  household_size: 4,
  period_days: 7,
  meals_per_day: 3,
  budget_idr: 500_000,
  coverage_priority: 0.25,
  risk_days: 3,
  planner_strategy: 'seimbang',
  planner_variety: 1,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nowISO() {
  return new Date().toISOString();
}

function emit(event, payload) {
  bus.emit(event, payload);
}

/** Throws a readable error when storage is unavailable. */
function ensureStorage() {
  if (!session.storageOk) {
    throw new Error(
      session.storageError
        || 'Penyimpanan lokal tidak tersedia. Data hanya bertahan sampai tab ini ditutup.',
    );
  }
}

function byUpdatedDesc(a, b) {
  return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

/**
 * Loads the persisted session. Safe to call twice; the second call is a no-op.
 * Resolves with the session so `main.js` can branch on `storageOk`.
 */
export async function initSession() {
  if (session.ready) return session;

  try {
    const profiles = await db.getAll(db.STORES.profiles);

    session.profiles = profiles.sort(byUpdatedDesc);
    session.storageOk = true;
    session.storageError = null;

    const wanted = await db.getSetting('activeProfileId', null);
    const active = session.profiles.find((p) => p.id === wanted) || session.profiles[0] || null;

    if (active) {
      // `loadProfileData` only fills the profile-scoped collections; the
      // active profile itself must be adopted here or `getProfile()` stays
      // null after a reload and the app offers to create a duplicate one.
      session.profile = active;
      await loadProfileData(active.id);
    } else {
      session.profile = null;
      clearProfileData();
    }
    await loadFlags();
  } catch (err) {
    session.storageOk = false;
    session.storageError = err.message;
    session.profiles = [];
    session.profile = null;
    clearProfileData();
    console.error('[OPTIMUS] gagal memuat sesi', err);
  }

  session.ready = true;
  emit('session:ready', { storageOk: session.storageOk });
  return session;
}

function clearProfileData() {
  session.inventory = [];
  session.prices = [];
  session.meals = [];
  session.menu = [];
  session.runs = [];
  session.waste = [];
  session.purchases = [];
  session.scenarios = [];
}

async function loadProfileData(profileId) {
  const [
    inventory, prices, meals, menus, runs, waste, purchases, scenarios,
  ] = await Promise.all([
    db.getAllByProfile(db.STORES.inventory, profileId),
    db.getAllByProfile(db.STORES.prices, profileId),
    db.getAllByProfile(db.STORES.meals, profileId),
    db.getAllByProfile(db.STORES.menus, profileId),
    db.getAllByProfile(db.STORES.runs, profileId),
    db.getAllByProfile(db.STORES.waste, profileId),
    db.getAllByProfile(db.STORES.purchases, profileId),
    db.getAllByProfile(db.STORES.scenarios, profileId),
  ]);

  session.inventory = inventory;
  session.prices = prices;
  session.meals = meals;
  session.menu = menus.sort((a, b) => (a.day - b.day) || String(a.meal_id).localeCompare(b.meal_id));
  session.runs = runs.sort(byUpdatedDesc);
  session.waste = waste.sort(byUpdatedDesc);
  session.purchases = purchases.sort(byUpdatedDesc);
  session.scenarios = scenarios.sort(byUpdatedDesc);
}

/** Reloads every scoped collection from disk. */
export async function refreshSession() {
  if (session.profile) await loadProfileData(session.profile.id);
  session.profiles = (await db.getAll(db.STORES.profiles)).sort(byUpdatedDesc);
  emit('session:changed', {});
  return session;
}

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------

export function getProfile() {
  return session.profile;
}

/** The profile used when none exists yet — a fresh, empty household. */
function blankProfile(name = 'Rumah tangga saya') {
  const t = nowISO();
  return {
    id: db.newId('prof'),
    name,
    household_size: DEFAULTS.household_size,
    period_days: DEFAULTS.period_days,
    meals_per_day: DEFAULTS.meals_per_day,
    budget_idr: DEFAULTS.budget_idr,
    preferences: [],
    exclusions: [],
    coverage_priority: DEFAULTS.coverage_priority,
    risk_days: DEFAULTS.risk_days,
    planner_strategy: DEFAULTS.planner_strategy,
    planner_variety: DEFAULTS.planner_variety,
    created_at: t,
    updated_at: t,
  };
}

/**
 * Creates a profile and makes it active.
 * @param {Partial<Profile>} patch
 * @param {{seedSample?: boolean}} [opts] seed the labelled sample dataset
 */
export async function createProfile(patch = {}, { seedSample = false } = {}) {
  ensureStorage();
  const profile = { ...blankProfile(patch.name), ...patch, id: db.newId('prof') };
  profile.updated_at = nowISO();

  await db.put(db.STORES.profiles, profile);
  session.profiles.unshift(profile);
  session.profile = profile;
  clearProfileData();

  if (seedSample) {
    await seedSampleData(profile.id);
    await loadProfileData(profile.id);
  }

  await db.setSetting('activeProfileId', profile.id);
  emit('profile:changed', { profile });
  emit('session:changed', {});
  return profile;
}

/** Switches the active profile, loading its data. */
export async function selectProfile(id) {
  const profile = session.profiles.find((p) => p.id === id);
  if (!profile) throw new Error('Profil rumah tangga tidak ditemukan.');
  if (session.profile && session.profile.id === id) return profile;

  session.profile = profile;
  await loadProfileData(id);
  await db.setSetting('activeProfileId', id);
  emit('profile:changed', { profile });
  emit('session:changed', {});
  return profile;
}

/** Merges a patch into the active profile and persists it. */
export async function updateProfile(patch) {
  ensureStorage();
  if (!session.profile) throw new Error('Belum ada profil rumah tangga yang aktif.');

  const next = { ...session.profile, ...patch, updated_at: nowISO() };
  await db.put(db.STORES.profiles, next);
  session.profile = next;

  const i = session.profiles.findIndex((p) => p.id === next.id);
  if (i >= 0) session.profiles[i] = next;
  else session.profiles.unshift(next);

  emit('profile:changed', { profile: next });
  emit('session:changed', {});
  return next;
}

/** Deletes a profile and everything scoped to it. */
export async function deleteProfile(id) {
  ensureStorage();
  const scoped = [
    db.STORES.inventory, db.STORES.prices, db.STORES.meals, db.STORES.menus,
    db.STORES.runs, db.STORES.waste, db.STORES.purchases, db.STORES.scenarios,
  ];
  for (const store of scoped) {
    await db.delWhere(store, (row) => row.profileId === id);
  }
  await db.del(db.STORES.profiles, id);

  session.profiles = session.profiles.filter((p) => p.id !== id);

  if (session.profile && session.profile.id === id) {
    const next = session.profiles[0] || null;
    session.profile = next;
    if (next) {
      await loadProfileData(next.id);
      await db.setSetting('activeProfileId', next.id);
    } else {
      clearProfileData();
      await db.setSetting('activeProfileId', null);
    }
  }

  emit('profile:deleted', { id });
  emit('session:changed', {});
}

/**
 * Seeds the clearly labelled sample dataset into a new profile.
 * Everything created here is editable and deletable like user data.
 */
async function seedSampleData(profileId) {
  const t = nowISO();
  const lots = sampleInventory().map((row) => ({
    ...row,
    id: db.newId('inv'),
    profileId,
    ingredient_id: row.id,
    source: 'sample',
    created_at: t,
    updated_at: t,
  }));

  const prices = SAMPLE_PRICES.map((p) => ({
    id: db.newId('prc'),
    profileId,
    ingredient_id: p.ingredient_id,
    unit_price_idr: p.unit_price_idr,
    source: 'sample',
    created_at: t,
    updated_at: t,
  }));

  await Promise.all([
    db.putAll(db.STORES.inventory, lots),
    db.putAll(db.STORES.prices, prices),
  ]);
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

/**
 * Adds one stock lot.
 * @param {object} row must carry `ingredient_id`, `name`, `quantity`, `unit`
 */
export async function addInventory(row) {
  ensureStorage();
  if (!session.profile) throw new Error('Buat profil rumah tangga terlebih dahulu.');

  const t = nowISO();
  const record = {
    category: 'Lainnya',
    unit_price_idr: 0,
    purchased_on: null,
    expires_on: null,
    usable_days: null,
    min_stock: null,
    source: 'user',
    ...row,
    id: db.newId('inv'),
    profileId: session.profile.id,
    created_at: t,
    updated_at: t,
  };

  await db.put(db.STORES.inventory, record);
  session.inventory.push(record);
  emit('inventory:changed', { record, action: 'add' });
  emit('session:changed', {});
  return record;
}

/** Replaces one lot. */
export async function updateInventory(id, patch) {
  ensureStorage();
  const i = session.inventory.findIndex((r) => r.id === id);
  if (i < 0) throw new Error('Lot stok tidak ditemukan.');

  const next = { ...session.inventory[i], ...patch, id, updated_at: nowISO() };
  await db.put(db.STORES.inventory, next);
  session.inventory[i] = next;
  emit('inventory:changed', { record: next, action: 'update' });
  emit('session:changed', {});
  return next;
}

export async function removeInventory(id) {
  ensureStorage();
  await db.del(db.STORES.inventory, id);
  session.inventory = session.inventory.filter((r) => r.id !== id);
  emit('inventory:changed', { id, action: 'remove' });
  emit('session:changed', {});
}

/** Removes several lots in one transaction (bulk delete in the table). */
export async function removeInventoryMany(ids) {
  ensureStorage();
  const set = new Set(ids);
  await db.delWhere(db.STORES.inventory, (r) => set.has(r.id));
  session.inventory = session.inventory.filter((r) => !set.has(r.id));
  emit('inventory:changed', { ids, action: 'removeMany' });
  emit('session:changed', {});
}

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

/** Effective price map: user quotes override the sample dataset. */
export function effectivePrices({ includeSample = true } = {}) {
  const map = new Map();
  if (includeSample !== false) {
    for (const p of SAMPLE_PRICES) map.set(p.ingredient_id, p.unit_price_idr);
  }
  for (const p of session.prices) map.set(p.ingredient_id, p.unit_price_idr);
  return map;
}

export async function setPrice(ingredientId, unitPriceIdr) {
  ensureStorage();
  if (!session.profile) throw new Error('Belum ada profil aktif.');

  const existing = session.prices.find((p) => p.ingredient_id === ingredientId);
  const t = nowISO();

  if (existing) {
    if (unitPriceIdr === null || unitPriceIdr === undefined) {
      await db.del(db.STORES.prices, existing.id);
      session.prices = session.prices.filter((p) => p.id !== existing.id);
    } else {
      const next = { ...existing, unit_price_idr: unitPriceIdr, updated_at: t };
      await db.put(db.STORES.prices, next);
      Object.assign(existing, next);
    }
  } else if (unitPriceIdr !== null && unitPriceIdr !== undefined) {
    const record = {
      id: db.newId('prc'),
      profileId: session.profile.id,
      ingredient_id: ingredientId,
      unit_price_idr: unitPriceIdr,
      source: 'user',
      created_at: t,
      updated_at: t,
    };
    await db.put(db.STORES.prices, record);
    session.prices.push(record);
  }

  emit('prices:changed', { ingredientId });
  emit('session:changed', {});
}

// ---------------------------------------------------------------------------
// Meals
// ---------------------------------------------------------------------------

/**
 * Effective meal dataset: the user's meals override sample meals with the
 * same id, and the sample set can be switched off entirely in Settings.
 */
export function effectiveMeals({ includeSample = null } = {}) {
  const useSample = includeSample === null ? session.useSampleMeals !== false : includeSample;
  const map = new Map();

  if (useSample) {
    for (const m of SAMPLE_MEALS) map.set(m.id, m);
  }
  for (const m of session.meals) {
    map.set(m.id, {
      id: m.id,
      name: m.name,
      category: m.category || 'Lainnya',
      requires: Array.isArray(m.requires) ? m.requires : [],
    });
  }
  return Array.from(map.values());
}

export async function saveMeal(meal) {
  ensureStorage();
  if (!session.profile) throw new Error('Belum ada profil aktif.');
  if (!meal || !meal.id || !meal.name) throw new Error('Masakan wajib memiliki id dan nama.');

  const t = nowISO();
  const existing = session.meals.find((m) => m.id === meal.id);
  const record = {
    category: 'Lainnya',
    requires: [],
    ...meal,
    profileId: session.profile.id,
    created_at: existing ? existing.created_at : t,
    updated_at: t,
  };

  await db.put(db.STORES.meals, record);
  if (existing) Object.assign(existing, record);
  else session.meals.push(record);

  emit('meals:changed', { id: record.id });
  emit('session:changed', {});
  return record;
}

export async function removeMeal(id) {
  ensureStorage();
  await db.del(db.STORES.meals, id);
  session.meals = session.meals.filter((m) => m.id !== id);
  emit('meals:changed', { id, action: 'remove' });
  emit('session:changed', {});
}

// ---------------------------------------------------------------------------
// Authored menu
// ---------------------------------------------------------------------------

/**
 * Replaces the whole authored consumption plan.
 * An empty array means "let the engine generate one".
 * @param {{day: number, meal_id: string, servings: number}[]} entries
 */
export async function setMenu(entries) {
  ensureStorage();
  if (!session.profile) throw new Error('Belum ada profil aktif.');

  const profileId = session.profile.id;
  await db.delWhere(db.STORES.menus, (r) => r.profileId === profileId);

  const t = nowISO();
  const records = entries.map((e, i) => ({
    id: db.newId('menu'),
    profileId,
    day: Number(e.day),
    meal_id: String(e.meal_id),
    servings: Number(e.servings),
    order: i,
    created_at: t,
    updated_at: t,
  }));

  if (records.length) await db.putAll(db.STORES.menus, records);
  session.menu = records;
  emit('menu:changed', { count: records.length });
  emit('session:changed', {});
  return records;
}

/** Clears the authored menu so the planner generates one again. */
export async function clearMenu() {
  return setMenu([]);
}

// ---------------------------------------------------------------------------
// Engine input
// ---------------------------------------------------------------------------

/**
 * Builds the exact `HouseholdInput` payload the Rust engine expects.
 *
 * Inventory rows sharing an `ingredient_id` become multiple lots of the same
 * ingredient, which is how the engine models FEFO across purchase dates.
 *
 * @param {{menu?: 'authored'|'auto'|object[], today?: string,
 *          recordSteps?: boolean, riskDays?: number, seed?: number}} [opts]
 */
export function buildInput(opts = {}) {
  const {
    menu = 'authored',
    today = null,
    recordSteps = true,
    riskDays = null,
    seed = 42,
  } = opts;

  const profile = session.profile;
  if (!profile) throw new Error('Belum ada profil rumah tangga yang aktif.');

  const includeSample = session.useSampleMeals !== false;
  const priceMap = effectivePrices();

  const inventory = session.inventory
    .filter((r) => Number(r.quantity) > 0)
    .map((r) => ({
      id: String(r.ingredient_id),
      name: String(r.name),
      category: String(r.category || ''),
      quantity: Number(r.quantity),
      unit: String(r.unit || 'unit'),
      unit_price_idr: Number(r.unit_price_idr) || 0,
      purchased_on: r.purchased_on || null,
      expires_on: r.expires_on || null,
      usable_days: r.usable_days === null || r.usable_days === undefined
        ? null
        : Number(r.usable_days),
      min_stock: r.min_stock === null || r.min_stock === undefined
        ? null
        : Number(r.min_stock),
    }));

  const meals = effectiveMeals({ includeSample }).map((m) => ({
    id: String(m.id),
    name: String(m.name),
    category: String(m.category || ''),
    requires: (m.requires || []).map((n) => ({
      ingredient_id: String(n.ingredient_id),
      qty: Number(n.qty),
    })),
  }));

  const prices = Array.from(priceMap.entries()).map(([ingredient_id, unit_price_idr]) => ({
    ingredient_id: String(ingredient_id),
    unit_price_idr: Number(unit_price_idr),
  }));

  let menuEntries = [];
  if (Array.isArray(menu)) {
    menuEntries = menu;
  } else if (menu === 'authored' && session.menu.length) {
    menuEntries = session.menu.map((m) => ({
      day: Number(m.day),
      meal_id: String(m.meal_id),
      servings: Number(m.servings),
    }));
  }

  return {
    profile: {
      household_size: Number(profile.household_size),
      period_days: Number(profile.period_days),
      meals_per_day: Number(profile.meals_per_day),
      budget_idr: Number(profile.budget_idr),
      preferences: Array.isArray(profile.preferences) ? profile.preferences.slice() : [],
      exclusions: Array.isArray(profile.exclusions) ? profile.exclusions.slice() : [],
      coverage_priority: Number(profile.coverage_priority ?? DEFAULTS.coverage_priority),
      planner: {
        strategy: String(profile.planner_strategy || DEFAULTS.planner_strategy),
        variety: Number(profile.planner_variety ?? DEFAULTS.planner_variety),
      },
    },
    inventory,
    meals,
    prices,
    menu: menuEntries,
    today: today || todayISO(),
    risk_days: Number(riskDays ?? profile.risk_days ?? DEFAULTS.risk_days),
    options: {
      record_steps: !!recordSteps,
      max_iterations: null,
      seed: Number(seed),
    },
  };
}

/** `buildInput` with an empty menu, forcing the planner to generate one. */
export function buildGeneratedInput(opts = {}) {
  return buildInput({ ...opts, menu: 'auto' });
}

// ---------------------------------------------------------------------------
// Runs, outcomes and scenarios
// ---------------------------------------------------------------------------

/**
 * Persists one engine result so History and the dashboard can read it back.
 * @param {object} run must carry `status` and the raw `envelope`
 */
export async function recordRun(run) {
  ensureStorage();
  if (!session.profile) throw new Error('Belum ada profil aktif.');

  const t = nowISO();
  const record = {
    ...run,
    id: db.newId('run'),
    profileId: session.profile.id,
    created_at: run.created_at || t,
    updated_at: t,
  };

  await db.put(db.STORES.runs, record);
  session.runs.unshift(record);
  emit('run:completed', { run: record });
  emit('session:changed', {});
  return record;
}

export async function removeRun(id) {
  ensureStorage();
  await db.del(db.STORES.runs, id);
  session.runs = session.runs.filter((r) => r.id !== id);
  emit('runs:changed', { id, action: 'remove' });
  emit('session:changed', {});
}

/**
 * Records an actual observed outcome — real waste or a real purchase.
 * These are measurements, kept strictly separate from engine estimates.
 * @param {'waste'|'purchases'} kind
 * @param {object} row
 */
export async function recordActual(kind, row) {
  ensureStorage();
  if (!session.profile) throw new Error('Belum ada profil aktif.');

  const store = kind === 'waste' ? db.STORES.waste : db.STORES.purchases;
  const t = nowISO();
  const record = {
    ...row,
    id: db.newId(kind === 'waste' ? 'wst' : 'pch'),
    profileId: session.profile.id,
    recorded_on: row.recorded_on || todayISO(),
    created_at: t,
    updated_at: t,
  };

  await db.put(store, record);
  const list = kind === 'waste' ? session.waste : session.purchases;
  list.unshift(record);
  emit('actual:changed', { kind, record });
  emit('session:changed', {});
  return record;
}

export async function removeActual(kind, id) {
  ensureStorage();
  const store = kind === 'waste' ? db.STORES.waste : db.STORES.purchases;
  await db.del(store, id);
  if (kind === 'waste') session.waste = session.waste.filter((r) => r.id !== id);
  else session.purchases = session.purchases.filter((r) => r.id !== id);
  emit('actual:changed', { kind, id, action: 'remove' });
  emit('session:changed', {});
}

export async function saveScenario(scenario) {
  ensureStorage();
  if (!session.profile) throw new Error('Belum ada profil aktif.');

  const t = nowISO();
  const existing = session.scenarios.find((s) => s.id === scenario.id);
  const record = {
    ...scenario,
    id: scenario.id || db.newId('scn'),
    profileId: session.profile.id,
    created_at: existing ? existing.created_at : t,
    updated_at: t,
  };

  await db.put(db.STORES.scenarios, record);
  if (existing) Object.assign(existing, record);
  else session.scenarios.unshift(record);

  emit('scenario:changed', { id: record.id });
  emit('session:changed', {});
  return record;
}

export async function removeScenario(id) {
  ensureStorage();
  await db.del(db.STORES.scenarios, id);
  session.scenarios = session.scenarios.filter((s) => s.id !== id);
  emit('scenario:changed', { id, action: 'remove' });
  emit('session:changed', {});
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function getFlag(key, fallback = null) {
  return db.getSetting(key, fallback);
}

export async function setFlag(key, value) {
  const ok = await db.setSetting(key, value);
  if (key === SETTINGS.USE_SAMPLE_MEALS) session.useSampleMeals = value !== false;
  if (key === SETTINGS.USE_SAMPLE_PRICES) session.useSamplePrices = value !== false;
  emit('settings:changed', { key, value });
  return ok;
}

/** Reads the two dataset switches into the session so `buildInput` can see them. */
export async function loadFlags() {
  session.useSampleMeals = (await db.getSetting(SETTINGS.USE_SAMPLE_MEALS, true)) !== false;
  session.useSamplePrices = (await db.getSetting(SETTINGS.USE_SAMPLE_PRICES, true)) !== false;
  session.tutorialDone = (await db.getSetting(SETTINGS.TUTORIAL_DONE, false)) === true;
  return session;
}

// ---------------------------------------------------------------------------
// Import / export
// ---------------------------------------------------------------------------

/** Full database document, suitable for `JSON.stringify`. */
export async function exportData() {
  const doc = await db.exportAll();
  return {
    ...doc,
    app: 'OPTIMUS',
    kind: 'optimus.household.backup',
  };
}

/**
 * Imports a backup document.
 * @returns {Promise<{written: number, skipped: number, errors: string[]}>}
 */
export async function importData(doc) {
  if (!doc || doc.kind !== 'optimus.household.backup') {
    throw new Error('Berkas ini bukan cadangan OPTIMUS (field "kind" tidak cocok).');
  }
  const result = await db.importAll(doc);
  // Reload everything from disk so the UI reflects the imported records.
  session.ready = false;
  await initSession();
  emit('session:changed', {});
  emit('data:imported', result);
  return result;
}

/** Deletes every record of every store. Cannot be undone. */
export async function resetAll() {
  ensureStorage();
  for (const store of Object.values(db.STORES)) {
    await db.clear(store);
  }
  session.profiles = [];
  session.profile = null;
  clearProfileData();
  emit('session:changed', {});
}

/** Total record count, shown in Settings as a storage health indicator. */
export async function storageStats() {
  const out = { total: 0, stores: {} };
  for (const [name, store] of Object.entries(db.STORES)) {
    const n = await db.count(store);
    out.stores[name] = n;
    out.total += n;
  }
  return out;
}

export { db, SAMPLE_INGREDIENTS, SAMPLE_MEALS, SAMPLE_PRICES };
