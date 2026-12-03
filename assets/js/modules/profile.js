/**
 * Household profile editor — the inputs every calculation reads from.
 *
 * The optimizer is only as good as this form: period length, meal frequency,
 * budget, coverage priority and the preference/exclusion lists travel verbatim
 * into the Rust engine. The page therefore validates before saving, warns when
 * a smaller period or budget would invalidate an existing plan, and never
 * clears the form when a save fails.
 */

import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import {
  pageHead, card, field, textInput, numberInput, checkbox,
  select, choiceCards, emptyState, alert, badge,
} from '../ui/components.js';
import { notify, confirmDialog, promptDialog } from '../ui/overlay.js';
import {
  session, getProfile, createProfile, selectProfile, updateProfile, deleteProfile,
  effectiveMeals, getFlag, setFlag, SETTINGS,
} from '../core/session.js';
import {
  SAMPLE_INGREDIENTS, PRICE_DISCLAIMER, DATASET_DISCLAIMER,
} from '../data/dataset.js';
import { rupiah } from '../core/format.js';
import { refresh } from '../core/router.js';

export const route = 'profile';
export const title = 'Profil Rumah Tangga';
export const iconName = 'profile';

/** The two dataset switches rendered on this page, kept for flag syncing. */
let datasetChecks = null;

/**
 * Strategy presets. Each one maps to real engine inputs only:
 * `planner.strategy` chooses the marginal-score weights, `variety` scales the
 * repetition penalty, `coverage_priority` is the LP penalty beta and
 * `risk_days` is the marking window. None of them changes what is feasible.
 */
const STRATEGY_PRESETS = [
  {
    value: 'seimbang',
    title: 'Seimbang',
    text: 'Biaya belanja, pemanfaatan stok, dan variasi ditimbang sama. Titik awal yang aman.',
    beta: 0.25,
    risk: 3,
    variety: 1,
  },
  {
    value: 'hemat',
    title: 'Hemat ketat',
    text: 'Biaya belanja diberi bobot lebih besar. Menu boleh mengulang masakan murah.',
    beta: 0.15,
    risk: 3,
    variety: 0.7,
  },
  {
    value: 'stok',
    title: 'Selamatkan stok',
    text: 'Stok yang mendekati kedaluwarsa dipakai lebih dulu. Jendela risiko diperlebar ke 7 hari.',
    beta: 0.3,
    risk: 7,
    variety: 1,
  },
  {
    value: 'variasi',
    title: 'Variasi menu',
    text: 'Penalti pengulangan dinaikkan agar menu lebih beragam, walau kadang lebih mahal.',
    beta: 0.25,
    risk: 3,
    variety: 1.6,
  },
];

/** Preset chips keep a short list of common values one click away. */
function presetPicker({ label, items, getValue, onPick }) {
  const buttons = items.map((item) => h('button.btn.btn--sm.preset', {
    type: 'button',
    'aria-pressed': 'false',
    on: { click: () => onPick(item.value) },
  }, item.label));

  const node = h('div.presetrow', { role: 'group', 'aria-label': label }, ...buttons);

  function sync() {
    const current = String(getValue());
    buttons.forEach((btn, i) => {
      btn.setAttribute('aria-pressed', String(String(items[i].value) === current));
    });
  }

  sync();
  return { node, sync };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Writes or clears a message inside a `field()` error slot. */
function setFieldError(fieldNode, message) {
  if (!fieldNode) return;
  const slot = fieldNode.querySelector('.field__error');
  if (slot) slot.textContent = message || '—';
  fieldNode.classList.toggle('is-invalid', !!message);
}

/** Raw trimmed value of an input node. */
function raw(node) {
  return String(node.value || '').trim();
}

/**
 * Every ingredient id the app knows about: the sample dataset, anything the
 * profile already stores (so custom ids are never dropped on save) and
 * anything the household's meals actually require.
 */
function ingredientOptions(profile) {
  const list = SAMPLE_INGREDIENTS.map((i) => ({ id: i.id, name: i.name }));
  const known = new Set(list.map((i) => i.id));

  const extra = [
    ...(Array.isArray(profile.preferences) ? profile.preferences : []),
    ...(Array.isArray(profile.exclusions) ? profile.exclusions : []),
  ];
  for (const meal of effectiveMeals()) {
    for (const req of meal.requires || []) extra.push(req.ingredient_id);
  }
  for (const id of extra) {
    if (id && !known.has(id)) {
      list.push({ id, name: id });
      known.add(id);
    }
  }
  return list;
}

// ---------------------------------------------------------------------------
// Profile form
// ---------------------------------------------------------------------------

function profileForm(profile) {
  const inputs = {
    name: textInput({ value: profile.name || '', name: 'name', placeholder: 'Mis. Keluarga Pak Budi' }),
    household_size: numberInput({ value: profile.household_size, min: 1, step: 1, name: 'household_size' }),
    period_days: numberInput({ value: profile.period_days, min: 1, max: 365, step: 1, name: 'period_days' }),
    meals_per_day: numberInput({ value: profile.meals_per_day, min: 1, max: 6, step: 1, name: 'meals_per_day' }),
    budget_idr: numberInput({ value: profile.budget_idr, min: 0, step: 1000, name: 'budget_idr' }),
    coverage_priority: numberInput({
      value: profile.coverage_priority ?? 0.25, min: 0, step: 0.05, name: 'coverage_priority',
    }),
    risk_days: numberInput({ value: profile.risk_days ?? 3, min: 0, max: 30, step: 1, name: 'risk_days' }),
    planner_variety: select({
      value: profile.planner_variety ?? 1,
      name: 'planner_variety',
      options: [
        [0.6, 'Rendah — boleh mengulang'],
        [1, 'Normal'],
        [1.6, 'Tinggi — hindari pengulangan'],
        [2.4, 'Sangat tinggi'],
      ],
    }),
  };

  let selectedStrategy = profile.planner_strategy || 'seimbang';

  const prefs = new Set(Array.isArray(profile.preferences) ? profile.preferences : []);
  const excl = new Set(Array.isArray(profile.exclusions) ? profile.exclusions : []);
  const choices = ingredientOptions(profile);

  const fields = {
    name: field({
      label: 'Nama rumah tangga',
      hint: 'Dipakai pada judul dashboard dan laporan.',
      input: inputs.name,
      required: true,
    }),
    household_size: field({
      label: 'Jumlah anggota',
      hint: 'Berapa orang yang diberi makan pada periode ini.',
      input: inputs.household_size,
      required: true,
    }),
    period_days: field({
      label: 'Panjang periode (hari)',
      hint: 'Rentang 1–365 hari. Menyusutkan periode memaksa rencana disusun ulang.',
      input: inputs.period_days,
      required: true,
    }),
    meals_per_day: field({
      label: 'Porsi makan per hari',
      hint: 'Jumlah kali makan setiap hari, 1–6.',
      input: inputs.meals_per_day,
      required: true,
    }),
    budget_idr: field({
      label: 'Anggaran belanja periode (Rp)',
      hint: 'Total belanja untuk seluruh periode.',
      input: inputs.budget_idr,
      required: true,
    }),
    coverage_priority: field({
      label: 'Prioritas cakupan (beta)',
      hint: 'Beta yang lebih tinggi mendahulukan bahan pokok yang menjadi sandaran '
        + 'banyak masakan lebih dulu saat anggaran ketat. Nilai bawaan 0,25.',
      input: inputs.coverage_priority,
    }),
    risk_days: field({
      label: 'Jendela risiko kedaluwarsa (hari)',
      hint: 'Bahan yang kedaluwarsa dalam N hari ditandai berisiko.',
      input: inputs.risk_days,
    }),
    planner_variety: field({
      label: 'Variasi menu',
      hint: 'Pengali penalti pengulangan pada perencana. Rendah boleh mengulang masakan murah; '
        + 'tinggi mendorong menu lebih beragam.',
      input: inputs.planner_variety,
    }),
  };

  // Shortcut chips sit under their real inputs: they set the value, never
  // replace the validation path or add extra number fields.
  const periodPresets = presetPicker({
    label: 'Periode cepat',
    items: [
      { value: 7, label: '7 hari' },
      { value: 14, label: '14 hari' },
      { value: 30, label: '30 hari' },
    ],
    getValue: () => inputs.period_days.value,
    onPick: (value) => {
      inputs.period_days.value = String(value);
      periodPresets.sync();
      syncDerived();
    },
  });
  const mealPresets = presetPicker({
    label: 'Porsi cepat',
    items: [
      { value: 2, label: '2× sehari' },
      { value: 3, label: '3× sehari' },
      { value: 4, label: '4× sehari' },
    ],
    getValue: () => inputs.meals_per_day.value,
    onPick: (value) => {
      inputs.meals_per_day.value = String(value);
      mealPresets.sync();
      syncDerived();
    },
  });
  fields.period_days.appendChild(periodPresets.node);
  fields.meals_per_day.appendChild(mealPresets.node);

  const derived = h('p.derived', { 'aria-live': 'polite' }, '');
  function syncDerived() {
    const people = Number(inputs.household_size.value);
    const days = Number(inputs.period_days.value);
    const meals = Number(inputs.meals_per_day.value);
    const budget = Number(inputs.budget_idr.value);
    if (!(people >= 1 && days >= 1 && meals >= 1 && budget >= 0)) {
      derived.textContent = 'Isi angka yang valid untuk melihat turunan anggaran.';
      return;
    }
    const perPersonDay = budget / days / people;
    const perMeal = perPersonDay / meals;
    derived.textContent = `Turunan: ${rupiah(perPersonDay)} per orang per hari · `
      + `${rupiah(perMeal)} per porsi. Bukan target harga pasar.`;
  }
  fields.budget_idr.appendChild(derived);

  for (const input of [
    inputs.household_size, inputs.period_days, inputs.meals_per_day, inputs.budget_idr,
  ]) {
    input.addEventListener('input', syncDerived);
    input.addEventListener('change', syncDerived);
  }
  syncDerived();

  const strategyCards = choiceCards({
    name: 'planner_strategy',
    value: selectedStrategy,
    label: 'Strategi perencana',
    options: STRATEGY_PRESETS.map((s) => ({
      value: s.value,
      title: s.title,
      text: s.text,
      badgeText: s.value === 'seimbang' ? 'bawaan' : '',
      badgeTone: 'info',
    })),
    onChange: (value) => {
      selectedStrategy = value;
      const preset = STRATEGY_PRESETS.find((s) => s.value === value);
      if (!preset) return;
      inputs.coverage_priority.value = String(preset.beta);
      inputs.risk_days.value = String(preset.risk);
      inputs.planner_variety.value = String(preset.variety);
      syncDerived();
    },
  });

  const strategyBlock = h('div.form-block', {},
    h('p.form-block__title', {}, 'Cara mesin memilih menu'),
    h('p.form-block__hint', {},
      'Strategi mengubah bobot pencarian menu, bukan aturan keras. Pantangan dan anggaran '
      + 'tetap tidak bisa dilanggar.'),
    strategyCards,
  );

  const advancedBlock = h('details.advanced-inline', {},
    h('summary', {}, 'Kendali lanjutan'),
    h('div.grid.grid--3', {},
      fields.coverage_priority,
      fields.risk_days,
      fields.planner_variety,
    ),
    h('p.muted.tiny.mt-3', {},
      'Prioritas cakupan (beta) menaikkan penalti bahan yang menjadi sandaran banyak masakan. '
      + 'Jendela risiko hanya menentukan bahan mana yang ditandai berisiko; urutan pemakaian stok '
      + 'tetap FEFO (paling cepat kedaluwarsa lebih dulu).'),
  );

  const checkboxGroup = (label, hint, selected, ariaLabel) => field({
    label,
    hint,
    input: h('div.chips', { role: 'group', 'aria-label': ariaLabel },
      ...choices.map((ing) => checkbox({
        label: ing.name,
        checked: selected.has(ing.id),
        on: {
          change: (e) => {
            if (e.target.checked) selected.add(ing.id);
            else selected.delete(ing.id);
          },
        },
      }))),
  });

  const prefBox = checkboxGroup(
    'Bahan yang disukai',
    'Bahan ini diprioritaskan saat menyeimbangkan cakupan dan anggaran.',
    prefs,
    'Bahan yang disukai',
  );
  const exclBox = checkboxGroup(
    'Daftar pantang (eksklusi)',
    'Bahan ini tidak akan pernah direncanakan maupun dibeli.',
    excl,
    'Daftar pantang (eksklusi)',
  );

  async function save() {
    const errors = {};

    if (!raw(inputs.name)) errors.name = 'Nama rumah tangga wajib diisi.';

    const household = Number(inputs.household_size.value);
    if (raw(inputs.household_size) === '' || !Number.isInteger(household) || household < 1) {
      errors.household_size = 'Jumlah anggota harus bilangan bulat minimal 1.';
    }

    const period = Number(inputs.period_days.value);
    if (raw(inputs.period_days) === '' || !Number.isInteger(period) || period < 1 || period > 365) {
      errors.period_days = 'Periode harus bilangan bulat antara 1 dan 365 hari.';
    }

    const meals = Number(inputs.meals_per_day.value);
    if (raw(inputs.meals_per_day) === '' || !Number.isInteger(meals) || meals < 1 || meals > 6) {
      errors.meals_per_day = 'Porsi makan per hari harus bilangan bulat antara 1 dan 6.';
    }

    const budget = Number(inputs.budget_idr.value);
    if (raw(inputs.budget_idr) === '' || !Number.isFinite(budget) || budget < 0) {
      errors.budget_idr = 'Anggaran harus angka nol atau lebih.';
    }

    const beta = Number(inputs.coverage_priority.value);
    if (raw(inputs.coverage_priority) === '' || !Number.isFinite(beta) || beta < 0) {
      errors.coverage_priority = 'Prioritas cakupan harus angka nol atau lebih.';
    }

    const risk = Number(inputs.risk_days.value);
    if (raw(inputs.risk_days) === '' || !Number.isFinite(risk) || risk < 0 || risk > 30) {
      errors.risk_days = 'Jendela risiko harus antara 0 dan 30 hari.';
    }

    // Show every problem at once, inside the field's own error slot.
    for (const [key, node] of Object.entries(fields)) setFieldError(node, errors[key] || '');
    if (Object.keys(errors).length) {
      notify.err('Periksa kembali isian', 'Beberapa nilai belum valid, belum ada yang disimpan.');
      const first = inputs[Object.keys(errors)[0]];
      if (first) first.focus();
      return;
    }

    // A shorter period or smaller budget invalidates any plan already computed.
    if (period < Number(profile.period_days) || budget < Number(profile.budget_idr)) {
      const ok = await confirmDialog({
        title: 'Periode atau anggaran mengecil?',
        message: `Periode atau anggaran lebih kecil daripada sebelumnya (${profile.period_days} hari, `
          + `${rupiah(profile.budget_idr)}). Rencana yang sudah ada perlu disusun ulang dan hasil `
          + 'optimasi sebelumnya menjadi tidak berlaku. Simpan perubahan?',
        confirmLabel: 'Simpan perubahan',
      });
      if (!ok) return; // the form keeps exactly what the user typed
    }

    try {
      await updateProfile({
        name: raw(inputs.name),
        household_size: household,
        period_days: period,
        meals_per_day: meals,
        budget_idr: budget,
        coverage_priority: beta,
        risk_days: risk,
        planner_strategy: selectedStrategy,
        planner_variety: Number(inputs.planner_variety.value),
        preferences: choices.filter((i) => prefs.has(i.id)).map((i) => i.id),
        exclusions: choices.filter((i) => excl.has(i.id)).map((i) => i.id),
      });
      notify.ok('Profil tersimpan', 'Angka baru langsung dipakai oleh seluruh perhitungan.');
      refresh();
      // The view was rebuilt: keep the keyboard user on the save button.
      requestAnimationFrame(() => {
        const btn = document.getElementById('profile-save');
        if (btn) btn.focus();
      });
    } catch (err) {
      // Storage failure must never wipe what the user typed.
      notify.err('Profil gagal disimpan', err.message);
    }
  }

  const node = card({
    title: 'Parameter rumah tangga',
    hint: 'Semua angka ini menjadi masukan langsung engine Rust. Perubahan berlaku pada optimasi berikutnya.',
    body: [
      // The application validates every field itself so the message appears in
      // the page (in Indonesian, styled, announced) instead of as a browser
      // tooltip that assistive technology never reads.
      h('form', { novalidate: true, on: { submit: (e) => { e.preventDefault(); save(); } } },
        h('div.grid.grid--2', {},
          fields.name,
          fields.household_size,
          fields.period_days,
          fields.meals_per_day,
          fields.budget_idr),
        strategyBlock,
        advancedBlock,
        prefBox,
        exclBox,
        h('div.row.row--between.mt-4', {},
          h('p.muted.tiny', {}, 'Tersimpan pada penyimpanan lokal perangkat ini.'),
          h('button.btn.btn--primary', { type: 'submit', id: 'profile-save' },
            icon('save', { size: 15 }), ' Simpan perubahan'),
        ),
      ),
    ],
  });

  return node;
}

// ---------------------------------------------------------------------------
// Profiles list
// ---------------------------------------------------------------------------

function createButton() {
  return h('button.btn.btn--primary', {
    type: 'button',
    on: { click: createNewProfile },
  }, icon('plus', { size: 15 }), ' Buat profil baru');
}

async function createNewProfile() {
  const name = await promptDialog({
    title: 'Profil baru',
    label: 'Nama profil',
    placeholder: 'Mis. Rumah tangga kantor',
    hint: 'Profil baru dimulai tanpa stok; Anda bisa menambahnya sendiri.',
    validate: (v) => (!v || !v.trim() ? 'Nama profil wajib diisi.' : null),
  });
  if (name === null) return;

  try {
    await createProfile({ name: name.trim() }, { seedSample: false });
    notify.ok('Profil dibuat', 'Profil baru kini menjadi profil aktif.');
    refresh();
  } catch (err) {
    notify.err('Profil gagal dibuat', err.message);
  }
}

async function chooseProfile(id) {
  try {
    await selectProfile(id);
    notify.ok('Profil dipilih', 'Seluruh halaman kini memakai data profil tersebut.');
    refresh();
  } catch (err) {
    notify.err('Gagal memilih profil', err.message);
  }
}

async function removeProfile(profile) {
  const ok = await confirmDialog({
    title: 'Hapus profil?',
    message: `Profil "${profile.name}" beserta seluruh stok, menu, harga dan riwayatnya akan dihapus permanen.`,
    confirmLabel: 'Hapus permanen',
    danger: true,
  });
  if (!ok) return;

  try {
    await deleteProfile(profile.id);
    notify.ok('Profil dihapus', 'Data profil tidak dapat dipulihkan.');
    refresh();
  } catch (err) {
    notify.err('Gagal menghapus profil', err.message);
  }
}

function profilesCard() {
  const activeId = session.profile ? session.profile.id : null;

  const list = session.profiles.length
    ? h('div.list', {}, ...session.profiles.map((p) => h('div.list__item', {},
      h('div.list__main', {},
        h('div.list__title', {}, p.name),
        h('div.list__meta', {},
          h('span', {}, `${p.household_size} orang · ${p.period_days} hari · ${p.meals_per_day} makan/hari`),
          h('span', {}, rupiah(p.budget_idr)),
        ),
      ),
      h('div.list__end', {},
        p.id === activeId ? badge('Aktif', 'dark') : null,
        h('button.btn.btn--sm', {
          type: 'button',
          disabled: p.id === activeId,
          on: { click: () => chooseProfile(p.id) },
        }, 'Pilih'),
        h('button.btn.btn--sm.btn--danger', {
          type: 'button',
          on: { click: () => removeProfile(p) },
        }, 'Hapus'),
      ),
    )))
    : emptyState({
      iconName: 'profile',
      title: 'Belum ada profil lain',
      text: 'Buat profil tambahan untuk memisahkan anggaran rumah tangga yang berbeda.',
      action: createButton(),
    });

  return card({
    title: 'Daftar profil',
    hint: 'Setiap profil menyimpan stok, harga, menu dan riwayatnya sendiri.',
    actions: session.profiles.length ? [createButton()] : [],
    body: [list],
  });
}

// ---------------------------------------------------------------------------
// Sample dataset switches
// ---------------------------------------------------------------------------

function setChecked(node, value) {
  if (!node || !node.isConnected) return;
  const input = node.querySelector('input');
  if (input) input.checked = value !== false;
}

async function toggleFlag(key, value, label, checkNode) {
  try {
    await setFlag(key, value);
    notify.ok('Pengaturan disimpan', `${label} ${value ? 'aktif' : 'nonaktif'}.`);
  } catch (err) {
    // Roll back so the checkbox never disagrees with what is stored.
    setChecked(checkNode, !value);
    notify.err('Pengaturan gagal disimpan', err.message);
  }
}

/** Reads the stored flags back into the checkboxes (they load asynchronously). */
async function syncDatasetFlags() {
  try {
    const [meals, prices] = await Promise.all([
      getFlag(SETTINGS.USE_SAMPLE_MEALS, true),
      getFlag(SETTINGS.USE_SAMPLE_PRICES, true),
    ]);
    if (!datasetChecks) return;
    setChecked(datasetChecks.meals, meals);
    setChecked(datasetChecks.prices, prices);
  } catch (err) {
    console.error('[OPTIMUS] gagal membaca setelan dataset', err);
  }
}

function datasetCard() {
  const mealsCheck = checkbox({
    label: 'Gunakan dataset masakan contoh',
    sub: 'Masakan transparan bawaan; matikan bila Anda hanya memakai masakan sendiri.',
    checked: session.useSampleMeals !== false,
    on: {
      change: (e) => toggleFlag(SETTINGS.USE_SAMPLE_MEALS, e.target.checked, 'Dataset masakan contoh', mealsCheck),
    },
  });
  const pricesCheck = checkbox({
    label: 'Gunakan harga contoh',
    sub: 'Harga perkiraan untuk bahan yang belum Anda kutip sendiri.',
    checked: session.useSamplePrices !== false,
    on: {
      change: (e) => toggleFlag(SETTINGS.USE_SAMPLE_PRICES, e.target.checked, 'Harga contoh', pricesCheck),
    },
  });
  datasetChecks = { meals: mealsCheck, prices: pricesCheck };

  return card({
    title: 'Dataset contoh',
    hint: 'Semua data contoh bisa diedit atau dihapus seperti data Anda sendiri.',
    body: [
      h('div.stack.stack--tight', {}, mealsCheck, pricesCheck),
      h('p.muted.tiny.mt-3', {},
        'Harga pada dataset contoh bukan harga pasar langsung: semuanya perkiraan yang boleh Anda ganti dengan harga beli Anda sendiri.'),
      h('p.muted.tiny', {}, PRICE_DISCLAIMER),
      h('p.muted.tiny', {}, DATASET_DISCLAIMER),
    ],
  });
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

export function render() {
  const profile = getProfile();

  if (!profile) {
    return h('div.stack', {},
      pageHead({
        eyebrow: 'OPTIMUS',
        title: 'Profil Rumah Tangga',
        sub: 'Profil menyimpan angka-angka yang menjadi masukan utama optimizer.',
      }),
      emptyState({
        iconName: 'profile',
        title: 'Belum ada profil rumah tangga',
        text: 'Profil menyimpan jumlah anggota, periode rencana, anggaran, prioritas cakupan dan daftar pantang Anda.',
        action: h('button.btn.btn--primary', {
          type: 'button',
          on: { click: createNewProfile },
        }, 'Buat profil'),
      }),
    );
  }

  return h('div.stack', {},
    pageHead({
      eyebrow: `Profil aktif · ${profile.name}`,
      title: 'Profil Rumah Tangga',
      sub: 'Angka pada halaman ini menjadi masukan utama optimizer: periode, porsi makan, anggaran, '
        + 'prioritas cakupan dan daftar pantang menentukan seluruh rencana belanja dan konsumsi.',
    }),
    !session.storageOk
      ? alert({
        tone: 'err',
        title: 'Penyimpanan lokal tidak tersedia',
        body: session.storageError
          || 'Perubahan hanya bertahan selama tab ini terbuka. Salin data Anda dari halaman Pengaturan sebelum menutup browser.',
      })
      : null,
    profileForm(profile),
    profilesCard(),
    datasetCard(),
  );
}

export function onMount() {
  // Flags load from IndexedDB after the checkboxes are already on screen.
  syncDatasetFlags();
}

export function cleanup() {
  datasetChecks = null;
}
