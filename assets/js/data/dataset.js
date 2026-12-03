/**
 * Transparent sample dataset: ingredients, meals and a starter inventory.
 *
 * Everything here is *sample data the user can edit or replace*. Prices are
 * illustrative Indonesian rupiah figures for planning convenience — they are
 * not live market prices and the UI always labels them as such. No nutritional
 * values, health claims or medical suitability are included anywhere: the app
 * plans quantities and costs, not nutrition.
 *
 * Quantities are per single serving. The engine multiplies by the household's
 * serving count.
 */

/** Shown wherever sample prices appear. */
export const PRICE_DISCLAIMER =
  'Harga pada dataset contoh adalah perkiraan yang bisa diedit, bukan harga pasar langsung. '
  + 'Ganti dengan harga beli Anda sendiri agar perhitungan sesuai.';

/** Shown wherever the meal dataset appears. */
export const DATASET_DISCLAIMER =
  'Dataset masakan transparan: setiap masakan hanya menyebut bahan dan jumlah per porsi. '
  + 'Tidak ada klaim gizi atau kesesuaian medis.';

export const CATEGORIES = [
  'Bahan pokok',
  'Protein',
  'Sayuran',
  'Bumbu',
  'Produk susu',
  'Karbohidrat',
  'Lainnya',
];

/**
 * `discrete` is derived from the unit by the engine; it is stated here only so
 * the UI can pre-fill the right unit options.
 */
export const SAMPLE_INGREDIENTS = [
  { id: 'beras', name: 'Beras', category: 'Bahan pokok', unit: 'kg', price: 14000 },
  { id: 'telur', name: 'Telur', category: 'Protein', unit: 'butir', price: 2000 },
  { id: 'minyak_goreng', name: 'Minyak goreng', category: 'Bumbu', unit: 'liter', price: 18000 },
  { id: 'bawang_merah', name: 'Bawang merah', category: 'Bumbu', unit: 'kg', price: 40000 },
  { id: 'bawang_putih', name: 'Bawang putih', category: 'Bumbu', unit: 'kg', price: 36000 },
  { id: 'cabai', name: 'Cabai', category: 'Bumbu', unit: 'kg', price: 50000 },
  { id: 'tomat', name: 'Tomat', category: 'Sayuran', unit: 'kg', price: 12000 },
  { id: 'bayam', name: 'Bayam', category: 'Sayuran', unit: 'ikat', price: 5000 },
  { id: 'sawi', name: 'Sawi', category: 'Sayuran', unit: 'ikat', price: 6000 },
  { id: 'wortel', name: 'Wortel', category: 'Sayuran', unit: 'kg', price: 14000 },
  { id: 'kentang', name: 'Kentang', category: 'Sayuran', unit: 'kg', price: 16000 },
  { id: 'tahu', name: 'Tahu', category: 'Protein', unit: 'pcs', price: 3000 },
  { id: 'tempe', name: 'Tempe', category: 'Protein', unit: 'pcs', price: 3500 },
  { id: 'ayam', name: 'Ayam', category: 'Protein', unit: 'kg', price: 38000 },
  { id: 'ikan', name: 'Ikan', category: 'Protein', unit: 'kg', price: 40000 },
  { id: 'daging', name: 'Daging sapi', category: 'Protein', unit: 'kg', price: 120000 },
  { id: 'susu', name: 'Susu', category: 'Produk susu', unit: 'liter', price: 18000 },
  { id: 'keju', name: 'Keju', category: 'Produk susu', unit: 'kg', price: 90000 },
  { id: 'garam', name: 'Garam', category: 'Bumbu', unit: 'kg', price: 3000 },
  { id: 'gula', name: 'Gula', category: 'Bahan pokok', unit: 'kg', price: 15000 },
  { id: 'kecap_manis', name: 'Kecap manis', category: 'Bumbu', unit: 'liter', price: 25000 },
  { id: 'tepung', name: 'Tepung terigu', category: 'Karbohidrat', unit: 'kg', price: 12000 },
  { id: 'mie', name: 'Mie instan', category: 'Karbohidrat', unit: 'bungkus', price: 3500 },
  { id: 'roti', name: 'Roti tawar', category: 'Karbohidrat', unit: 'bungkus', price: 18000 },
];

/** Meal definitions. `qty` is the amount needed for one serving. */
export const SAMPLE_MEALS = [
  {
    id: 'nasi_putih',
    name: 'Nasi putih',
    category: 'Bahan pokok',
    requires: [{ ingredient_id: 'beras', qty: 0.15 }],
  },
  {
    id: 'bubur',
    name: 'Bubur ayam',
    category: 'Bahan pokok',
    requires: [
      { ingredient_id: 'beras', qty: 0.1 },
      { ingredient_id: 'ayam', qty: 0.05 },
      { ingredient_id: 'bawang_merah', qty: 0.01 },
    ],
  },
  {
    id: 'nasi_goreng',
    name: 'Nasi goreng',
    category: 'Bahan pokok',
    requires: [
      { ingredient_id: 'beras', qty: 0.15 },
      { ingredient_id: 'telur', qty: 1 },
      { ingredient_id: 'minyak_goreng', qty: 0.03 },
      { ingredient_id: 'kecap_manis', qty: 0.02 },
      { ingredient_id: 'bawang_merah', qty: 0.015 },
    ],
  },
  {
    id: 'telur_orak_arik',
    name: 'Telur orak-arik',
    category: 'Protein',
    requires: [
      { ingredient_id: 'telur', qty: 2 },
      { ingredient_id: 'minyak_goreng', qty: 0.03 },
      { ingredient_id: 'bawang_merah', qty: 0.015 },
    ],
  },
  {
    id: 'telur_rebus',
    name: 'Telur rebus',
    category: 'Protein',
    requires: [{ ingredient_id: 'telur', qty: 2 }],
  },
  {
    id: 'ayam_goreng',
    name: 'Ayam goreng',
    category: 'Protein',
    requires: [
      { ingredient_id: 'ayam', qty: 0.15 },
      { ingredient_id: 'minyak_goreng', qty: 0.08 },
      { ingredient_id: 'bawang_putih', qty: 0.01 },
      { ingredient_id: 'garam', qty: 0.005 },
    ],
  },
  {
    id: 'sup_ayam',
    name: 'Sup ayam',
    category: 'Protein',
    requires: [
      { ingredient_id: 'ayam', qty: 0.1 },
      { ingredient_id: 'wortel', qty: 0.05 },
      { ingredient_id: 'bawang_putih', qty: 0.01 },
      { ingredient_id: 'garam', qty: 0.004 },
    ],
  },
  {
    id: 'ikan_bakar',
    name: 'Ikan bakar',
    category: 'Protein',
    requires: [
      { ingredient_id: 'ikan', qty: 0.2 },
      { ingredient_id: 'cabai', qty: 0.03 },
      { ingredient_id: 'tomat', qty: 0.03 },
      { ingredient_id: 'minyak_goreng', qty: 0.02 },
    ],
  },
  {
    id: 'tumis_daging',
    name: 'Tumis daging',
    category: 'Protein',
    requires: [
      { ingredient_id: 'daging', qty: 0.12 },
      { ingredient_id: 'bawang_merah', qty: 0.02 },
      { ingredient_id: 'bawang_putih', qty: 0.01 },
      { ingredient_id: 'minyak_goreng', qty: 0.04 },
      { ingredient_id: 'kecap_manis', qty: 0.02 },
    ],
  },
  {
    id: 'tempe_goreng',
    name: 'Tempe goreng',
    category: 'Protein',
    requires: [
      { ingredient_id: 'tempe', qty: 2 },
      { ingredient_id: 'minyak_goreng', qty: 0.05 },
      { ingredient_id: 'garam', qty: 0.004 },
    ],
  },
  {
    id: 'tahu_goreng',
    name: 'Tahu goreng',
    category: 'Protein',
    requires: [
      { ingredient_id: 'tahu', qty: 2 },
      { ingredient_id: 'minyak_goreng', qty: 0.05 },
      { ingredient_id: 'garam', qty: 0.004 },
    ],
  },
  {
    id: 'sayur_bayam',
    name: 'Sayur bayam',
    category: 'Sayuran',
    requires: [
      { ingredient_id: 'bayam', qty: 0.15 },
      { ingredient_id: 'bawang_merah', qty: 0.01 },
      { ingredient_id: 'minyak_goreng', qty: 0.02 },
    ],
  },
  {
    id: 'tumis_sawi',
    name: 'Tumis sawi',
    category: 'Sayuran',
    requires: [
      { ingredient_id: 'sawi', qty: 0.2 },
      { ingredient_id: 'bawang_merah', qty: 0.02 },
      { ingredient_id: 'minyak_goreng', qty: 0.03 },
    ],
  },
  {
    id: 'sayur_sup',
    name: 'Sayur sup',
    category: 'Sayuran',
    requires: [
      { ingredient_id: 'wortel', qty: 0.06 },
      { ingredient_id: 'kentang', qty: 0.06 },
      { ingredient_id: 'bawang_putih', qty: 0.01 },
      { ingredient_id: 'minyak_goreng', qty: 0.02 },
    ],
  },
  {
    id: 'capcay',
    name: 'Capcay',
    category: 'Sayuran',
    requires: [
      { ingredient_id: 'wortel', qty: 0.04 },
      { ingredient_id: 'sawi', qty: 0.06 },
      { ingredient_id: 'bawang_merah', qty: 0.02 },
      { ingredient_id: 'minyak_goreng', qty: 0.03 },
      { ingredient_id: 'garam', qty: 0.003 },
    ],
  },
  {
    id: 'kentang_goreng',
    name: 'Kentang goreng',
    category: 'Sayuran',
    requires: [
      { ingredient_id: 'kentang', qty: 0.15 },
      { ingredient_id: 'minyak_goreng', qty: 0.06 },
      { ingredient_id: 'garam', qty: 0.004 },
    ],
  },
  {
    id: 'sambal_tomat',
    name: 'Sambal tomat',
    category: 'Bumbu',
    requires: [
      { ingredient_id: 'tomat', qty: 0.08 },
      { ingredient_id: 'cabai', qty: 0.03 },
      { ingredient_id: 'minyak_goreng', qty: 0.02 },
    ],
  },
  {
    id: 'mie_goreng',
    name: 'Mie goreng',
    category: 'Karbohidrat',
    requires: [
      { ingredient_id: 'mie', qty: 1 },
      { ingredient_id: 'telur', qty: 1 },
      { ingredient_id: 'minyak_goreng', qty: 0.03 },
      { ingredient_id: 'sawi', qty: 0.05 },
    ],
  },
  {
    id: 'roti_telur',
    name: 'Roti telur',
    category: 'Karbohidrat',
    requires: [
      { ingredient_id: 'roti', qty: 2 },
      { ingredient_id: 'telur', qty: 1 },
      { ingredient_id: 'minyak_goreng', qty: 0.02 },
    ],
  },
  {
    id: 'susu_pagi',
    name: 'Susu hangat',
    category: 'Produk susu',
    requires: [
      { ingredient_id: 'susu', qty: 0.25 },
      { ingredient_id: 'gula', qty: 0.01 },
    ],
  },
  {
    id: 'sup_keju',
    name: 'Sup keju',
    category: 'Produk susu',
    requires: [
      { ingredient_id: 'keju', qty: 0.04 },
      { ingredient_id: 'susu', qty: 0.2 },
      { ingredient_id: 'tepung', qty: 0.03 },
      { ingredient_id: 'garam', qty: 0.003 },
    ],
  },
];

/**
 * A realistic starter household so a first-time visitor sees a working example
 * immediately. Quantities are ordinary Indonesian kitchen amounts.
 *
 * `daysFromNow` keeps the example meaningful whenever it is loaded, instead of
 * shipping dates that rot in a week.
 */
export function sampleInventory() {
  const day = (offset) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return d.toISOString().slice(0, 10);
  };
  const purchase = day(-3);

  return [
    {
      id: 'beras',
      name: 'Beras',
      category: 'Bahan pokok',
      quantity: 8,
      unit: 'kg',
      unit_price_idr: 14000,
      purchased_on: purchase,
      expires_on: null,
      usable_days: 180,
      min_stock: 3,
    },
    {
      id: 'telur',
      name: 'Telur',
      category: 'Protein',
      quantity: 10,
      unit: 'butir',
      unit_price_idr: 2000,
      purchased_on: purchase,
      expires_on: day(9),
      usable_days: null,
      min_stock: 6,
    },
    {
      id: 'minyak_goreng',
      name: 'Minyak goreng',
      category: 'Bumbu',
      quantity: 1.5,
      unit: 'liter',
      unit_price_idr: 18000,
      purchased_on: purchase,
      expires_on: null,
      usable_days: 120,
      min_stock: 1,
    },
    {
      id: 'bayam',
      name: 'Bayam',
      category: 'Sayuran',
      quantity: 3,
      unit: 'ikat',
      unit_price_idr: 5000,
      purchased_on: day(-1),
      expires_on: day(2),
      usable_days: null,
      min_stock: 1,
    },
    {
      id: 'bawang_merah',
      name: 'Bawang merah',
      category: 'Bumbu',
      quantity: 0.6,
      unit: 'kg',
      unit_price_idr: 40000,
      purchased_on: purchase,
      expires_on: day(14),
      usable_days: null,
      min_stock: 0.3,
    },
    {
      id: 'ayam',
      name: 'Ayam',
      category: 'Protein',
      quantity: 0.5,
      unit: 'kg',
      unit_price_idr: 38000,
      purchased_on: day(-1),
      expires_on: day(2),
      usable_days: null,
      min_stock: 0,
    },
  ];
}

/**
 * Prices for ingredients the starter household does not hold, so the purchase
 * optimizer can price a deficit immediately.
 */
export const SAMPLE_PRICES = SAMPLE_INGREDIENTS.map((i) => ({
  ingredient_id: i.id,
  unit_price_idr: i.price,
}));

/** Looks up a sample ingredient by id. */
export function ingredientById(id) {
  return SAMPLE_INGREDIENTS.find((i) => i.id === id) || null;
}

/** Looks up a sample meal by id. */
export function mealById(id) {
  return SAMPLE_MEALS.find((m) => m.id === id) || null;
}
