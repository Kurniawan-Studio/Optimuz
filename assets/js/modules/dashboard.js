/**
 * Dashboard — the first screen after login.
 *
 * Answers three questions immediately: can this household afford the period,
 * how much of the plan is actually covered, and how much food is at risk of
 * being thrown away. Every figure is read from the Rust engine's last run or
 * from stored records; nothing is estimated in the browser.
 */

import { h, $ } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import {
  pageHead, card, stat, kpi, verdict, badge, alert, emptyState,
  notesList, algorithmPanel, meter,
} from '../ui/components.js';
import { hbarChart, stackedBar, donutChart } from '../ui/charts.js';
import { notify } from '../ui/overlay.js';
import { session, getProfile } from '../core/session.js';
import { runOptimize, summarize, lastRun, isSuccess } from '../core/engine.js';
import { rupiah, rupiahShort, pct, num } from '../core/format.js';
import { navigate } from '../core/router.js';
import { bus } from '../core/events.js';

export const route = 'dashboard';
export const title = 'Dashboard';
export const iconName = 'dashboard';

/** Cached envelope from the most recent optimization of this visit. */
let lastEnvelope = null;
let busy = false;
let unsubscribe = null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function inventoryValue() {
  return session.inventory.reduce(
    (sum, row) => sum + (Number(row.quantity) || 0) * (Number(row.unit_price_idr) || 0),
    0,
  );
}

function actualWasteTotal() {
  return session.waste.reduce((sum, row) => sum + (Number(row.value_idr) || 0), 0);
}

function actualSpendTotal() {
  return session.purchases.reduce((sum, row) => sum + (Number(row.amount_idr) || 0), 0);
}

function lowStockRows() {
  return session.inventory
    .filter((row) => row.min_stock !== null && row.min_stock !== undefined
      && Number(row.quantity) <= Number(row.min_stock))
    .sort((a, b) => (Number(a.quantity) - Number(a.min_stock)) - (Number(b.quantity) - Number(b.min_stock)));
}

function expiringRows() {
  const today = new Date();
  return session.inventory
    .filter((row) => row.expires_on)
    .map((row) => {
      const d = new Date(`${row.expires_on}T00:00:00`);
      const days = Math.round((d.getTime() - today.setHours(0, 0, 0, 0)) / 86_400_000);
      return { row, days };
    })
    .filter((x) => x.days <= 7)
    .sort((a, b) => a.days - b.days);
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function kpiRow(summary, profile) {
  const budget = summary.budget;
  const coverage = summary.coverage;

  if (!budget) {
    return kpi(
      stat('Anggaran periode', rupiah(profile ? profile.budget_idr : 0)),
      stat('Nilai inventori', rupiah(inventoryValue())),
      stat('Sampah tercatat', rupiah(actualWasteTotal())),
      stat('Belanja tercatat', rupiah(actualSpendTotal())),
    );
  }

  return kpi(
    stat('Anggaran periode', rupiah(budget.budget_idr)),
    stat('Belanja direncanakan', rupiah(budget.planned_cost_idr), {
      delta: budget.binding ? 'Anggaran mengikat (binding)' : `Utilisasi ${pct(budget.utilization)}`,
    }),
    stat('Sisa anggaran', rupiah(budget.headroom_idr), {
      delta: budget.shortfall_idr > 0 ? `Kurang ${rupiah(budget.shortfall_idr)}` : 'Tidak ada kekurangan',
    }),
    stat('Cakupan kebutuhan', pct(coverage ? coverage.covered_pct : 0), {
      delta: coverage
        ? `${coverage.servings_covered}/${coverage.servings_total} porsi tercukupi`
        : '',
    }),
    stat('Nilai inventori', rupiah(summary.metrics ? summary.metrics.inventory_value_idr : inventoryValue())),
    stat('Perkiraan sampah', rupiah(summary.metrics ? summary.metrics.expired_value_idr : 0), {
      delta: `Tercatat nyata ${rupiah(actualWasteTotal())}`,
      title: 'Angka mesin adalah perkiraan; angka tercatat berasal dari input Anda',
    }),
  );
}

function budgetChart(summary) {
  const budget = summary.budget;
  if (!budget) return null;

  const used = budget.planned_cost_idr;
  const free = budget.headroom_idr;
  const short = budget.shortfall_idr;

  const segments = [
    { label: 'Direncanakan', value: used, tone: '' },
    { label: 'Sisa anggaran', value: free, tone: 'surface' },
  ];
  if (short > 0) segments.push({ label: 'Belum tercukupi', value: short, tone: 'err' });

  return stackedBar({
    segments,
    caption: `Pembagian anggaran periode: terpakai ${rupiah(used)}, sisa ${rupiah(free)}`,
    format: rupiah,
  });
}

function spendingChart(summary) {
  const purchases = summary.purchases;
  if (!purchases.length) return null;

  const top = [...purchases]
    .sort((a, b) => b.cost_idr - a.cost_idr)
    .slice(0, 8);

  return hbarChart({
    items: top.map((p) => ({
      label: p.name,
      value: p.cost_idr,
      tone: '',
    })),
    caption: 'Bahan belanja termahal pada rencana ini',
    format: rupiah,
  });
}

function categoryChart() {
  const byCategory = new Map();
  for (const row of session.inventory) {
    const key = row.category || 'Lainnya';
    const value = (Number(row.quantity) || 0) * (Number(row.unit_price_idr) || 0);
    byCategory.set(key, (byCategory.get(key) || 0) + value);
  }
  const items = Array.from(byCategory.entries())
    .map(([label, value]) => ({ label, value }))
    .filter((i) => i.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, 6);

  if (!items.length) return null;

  return donutChart({
    items,
    caption: 'Nilai inventori per kategori bahan',
    format: rupiah,
    centerValue: rupiahShort(items.reduce((s, i) => s + i.value, 0)),
    centerLabel: 'nilai stok',
  });
}

function attentionList() {
  const low = lowStockRows();
  const exp = expiringRows();
  const items = [];

  for (const { row, days } of exp.slice(0, 4)) {
    items.push({
      name: row.name,
      badge: days < 0 ? badge('Lewat tanggal', 'err')
        : days === 0 ? badge('Hari ini', 'err')
        : badge(`${days} hari`, days <= 3 ? 'warn' : 'ok'),
      detail: `${num(row.quantity)} ${row.unit} · ${rupiah((row.quantity || 0) * (row.unit_price_idr || 0))}`,
      href: '#/inventory',
    });
  }
  for (const row of low.slice(0, 4)) {
    items.push({
      name: row.name,
      badge: badge('Stok menipis', 'warn'),
      detail: `${num(row.quantity)} / min ${num(row.min_stock)} ${row.unit}`,
      href: '#/inventory',
    });
  }

  if (!items.length) {
    return alert({
      tone: 'ok',
      title: 'Tidak ada bahan yang perlu perhatian',
      body: 'Tidak ada stok yang akan kedaluwarsa dalam 7 hari dan tidak ada bahan di bawah batas stok minimum.',
    });
  }

  return h('div.list', {}, ...items.slice(0, 6).map((it) =>
    h('a.list__item', { href: it.href },
      h('div.list__main', {},
        h('div.list__title', {}, it.name),
        h('div.list__meta', {}, h('span', {}, it.detail)),
      ),
      h('div.list__end', {}, it.badge, icon('chevronRight', { size: 15 })),
    )));
}

// ---------------------------------------------------------------------------
// Landing / onboarding-in-page
// ---------------------------------------------------------------------------

const FEATURES = [
  { icon: 'cart',     title: 'Rencana belanja',  text: 'Hitung daftar belanja yang pas dengan anggaran dan kebutuhan periode.', href: '#/budget' },
  { icon: 'calendar', title: 'Rencana menu',     text: 'Susun menu 7 hari otomatis atau atur sendiri; stok dipakai lebih dulu.', href: '#/planner' },
  { icon: 'inventory',title: 'Inventori FEFO',   text: 'Pantau stok dan pakai bahan yang paling dekat kedaluwarsa lebih dulu.', href: '#/inventory' },
  { icon: 'waste',    title: 'Cegah sampah',     text: 'Lihat perkiraan sampah dari rencana, lalu catat sampah aktual.', href: '#/waste' },
  { icon: 'scenario', title: 'Bandingkan skenario', text: 'Coba "bagaimana jika" tanpa mengubah riwayat optimasi utama.', href: '#/scenarios' },
  { icon: 'reports',  title: 'Laporan & riwayat', text: 'Simpan hasil, bandingkan rencana vs aktual, cetak atau unduh JSON.', href: '#/reports' },
];

function heroSection(profile, envelope) {
  const hasRun = !!envelope;
  return h('section.card.hero', {},
    h('div.hero__main', {},
      h('p.eyebrow', {}, 'OPTIMUS · Dashboard'),
      h('h1.hero__title', {}, 'Belanja hemat, makanan terpakai.'),
      h('p.hero__sub', {},
        'OPTIMUS menghitung rencana belanja dan konsumsi dari data rumah tangga Anda. '
        + 'Bukan AI resep — semua angka berasal dari mesin optimasi Rust/WebAssembly di peramban ini.'),
      h('div.hero__actions', {},
        h('button.btn.btn--primary', {
          type: 'button', id: 'dash-run',
          on: { click: runFromDashboard },
        }, icon('play', { size: 15 }), hasRun ? ' Optimasi ulang' : ' Optimasi sekarang'),
        h('a.btn', { href: '#/profile' }, icon('profile', { size: 15 }), ' Atur profil'),
        h('a.btn', { href: '#/inventory' }, icon('plus', { size: 15 }), ' Tambah stok'),
      ),
      h('p.tiny.muted.mt-2', {},
        `Aktif: ${profile.name} · ${profile.period_days} hari · ${profile.household_size} orang · ${profile.meals_per_day}× makan/hari · ${rupiah(profile.budget_idr)}.`),
    ),
    h('div.hero__aside', { 'aria-label': 'Fitur utama' },
      h('ul.hero__pills', {},
        ...[
          ['cart', 'Belanja sesuai anggaran'],
          ['calendar', 'Rencana menu periode'],
          ['inventory', 'FEFO: pakai yang dekat kedaluwarsa'],
          ['waste', 'Perkiraan vs sampah aktual'],
        ].map(([ic, label]) =>
          h('li.hero__pill', {}, icon(ic, { size: 14 }), h('span', {}, label)))),
    ),
  );
}

function howToSection(envelope) {
  const hasProfile = !!getProfile();
  const hasInventory = session.inventory.length > 0;
  const hasRun = !!envelope;
  const steps = [
    {
      n: '1', title: 'Isi profil & anggaran',
      text: 'Atur anggota, periode, porsi, dan anggaran rumah tangga.',
      href: '#/profile', done: hasProfile,
    },
    {
      n: '2', title: 'Tambah stok bahan',
      text: 'Catat bahan, jumlah, harga, dan tanggal kedaluwarsa jika ada.',
      href: '#/inventory', done: hasInventory,
    },
    {
      n: '3', title: 'Jalankan optimasi',
      text: 'Tekan "Optimasi sekarang" untuk menghitung rencana belanja dan menu.',
      href: '#/budget', done: hasRun,
    },
    {
      n: '4', title: 'Catat hasil nyata',
      text: 'Bandingkan rencana dengan belanja/sampah aktual agar makin akurat.',
      href: '#/waste', done: session.waste.length > 0 || session.purchases.length > 0,
    },
  ];

  return card({
    title: 'Cara pakai cepat',
    hint: 'Ikuti 4 langkah ini. Anda bisa mulai dari data contoh lalu ubah sedikit demi sedikit.',
    body: [
      h('ol.howto', {},
        ...steps.map((s) =>
          h('li.howto__step', { class: s.done ? 'howto__step is-done' : 'howto__step' },
            h('div.howto__num', { 'aria-hidden': 'true' }, s.done ? icon('check', { size: 14 }) : s.n),
            h('div.howto__body', {},
              h('div.howto__title', {}, s.title),
              h('p.howto__text', {}, s.text),
              h('a.howto__link', { href: s.href }, 'Buka ', icon('chevronRight', { size: 13 })),
            ),
          ))),
    ],
  });
}

function featureSection() {
  return h('section.stack.stack--tight', {},
    h('div.row', { style: { justifyContent: 'space-between', alignItems: 'baseline', gap: '12px' } },
      h('h2', { style: { fontSize: '16px', margin: 0 } }, 'Fitur utama'),
      h('span.tiny.muted', {}, 'Klik untuk membuka'),
    ),
    h('div.feature-grid', {},
      ...FEATURES.map((f) =>
        h('a.feature-card', { href: f.href },
          h('div.feature-card__icon', {}, icon(f.icon, { size: 18 })),
          h('div.feature-card__body', {},
            h('div.feature-card__title', {}, f.title),
            h('p.feature-card__text', {}, f.text),
          ),
          h('div.feature-card__arrow', { 'aria-hidden': 'true' }, icon('chevronRight', { size: 15 })),
        ))),
  );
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
        title: 'Selamat datang',
        sub: 'Sistem optimasi belanja dan pangan rumah tangga. Mulai dengan membuat profil rumah tangga.',
      }),
      emptyState({
        iconName: 'profile',
        title: 'Belum ada profil rumah tangga',
        text: 'Profil menyimpan jumlah anggota, periode rencana, anggaran dan daftar pantang Anda.',
        action: h('button.btn.btn--primary', {
          type: 'button',
          on: { click: async () => {
            const { createProfile } = await import('../core/session.js');
            await createProfile({}, { seedSample: true });
            navigate('dashboard');
          } },
        }, 'Buat profil contoh'),
      }),
    );
  }

  const summary = summarize(lastEnvelope || {});
  const stored = lastRun();
  const envelope = lastEnvelope
    || (stored && stored.envelope ? stored.envelope : null);
  const shown = envelope ? summarize(envelope) : summary;

  const actions = [
    h('button.btn.btn--primary', {
      type: 'button',
      id: 'dash-run',
      on: { click: runFromDashboard },
    }, icon('play', { size: 15 }), ' Optimasi sekarang'),
    h('a.btn', { href: '#/inventory' }, icon('plus', { size: 15 }), ' Tambah stok'),
    h('a.btn', { href: '#/waste' }, icon('edit', { size: 15 }), ' Catat sampah'),
  ];

  const body = h('div.stack', {},
    heroSection(profile, envelope),
    howToSection(envelope),
    featureSection(),

    // --- status ---------------------------------------------------------
    envelope
      ? h('div.stack.stack--tight', {},
          verdict(envelope),
          envelope.status === 'invalid' && envelope.violations.length
            ? alert({
                tone: 'warn',
                title: `${envelope.violations.length} masalah pada data input`,
                body: envelope.violations.slice(0, 4).map((v) => `${v.field || 'data'}: ${v.message}`).join(' · '),
              })
            : null,
        )
      : alert({
          tone: 'info',
          title: 'Belum ada optimasi pada sesi ini',
          body: 'Isi profil & stok, lalu tekan "Optimasi sekarang" untuk menghitung rencana belanja, alokasi stok FEFO, dan perkiraan sampah.',
        }),

    // --- headline numbers ------------------------------------------------
    card({
      title: 'Ringkasan periode berjalan',
      hint: profile
        ? `${profile.period_days} hari · ${profile.household_size} orang · ${profile.meals_per_day} makan/hari`
        : '',
      body: [kpiRow(shown, profile)],
    }),

    // --- budget composition ---------------------------------------------
    shown.budget
      ? card({
          title: 'Penggunaan anggaran',
          hint: shown.budget.binding
            ? 'Anggaran mengikat: menambah anggaran akan meningkatkan cakupan.'
            : 'Anggaran belum mengikat — masih ada ruang.',
          body: [
            budgetChart(shown) || h('p.muted.tiny', {}, 'Belum ada angka belanja.'),
            h('div.mt-3', {},
              meter({
                name: 'Utilisasi anggaran',
                value: shown.budget.utilization,
                max: 1,
                display: `${pct(shown.budget.utilization)} · ${rupiah(shown.budget.planned_cost_idr)}`,
                tone: shown.budget.utilization > 0.95 ? 'warn' : '',
              })),
          ],
        })
      : null,

    // --- two column: spending + categories ------------------------------
    h('div.grid.grid--2', {},
      card({
        title: 'Belanja terbesar',
        hint: 'Sumber: keputusan program linier pada optimasi terakhir',
        body: [spendingChart(shown) || emptyState({
          iconName: 'cart',
          title: 'Belum ada daftar belanja',
          text: 'Jalankan optimasi untuk menghasilkan daftar belanja di bawah anggaran.',
        })],
      }),
      card({
        title: 'Nilai stok per kategori',
        body: [categoryChart() || emptyState({
          iconName: 'inventory',
          title: 'Inventori kosong',
          text: 'Tambahkan stok agar nilainya tampil di sini.',
          action: h('a.btn', { href: '#/inventory' }, 'Buka Inventori'),
        })],
      }),
    ),

    // --- attention -------------------------------------------------------
    card({
      title: 'Perlu perhatian',
      hint: 'Kedaluwarsa terdekat dan stok di bawah batas minimum',
      body: [attentionList()],
    }),

    // --- explanation -----------------------------------------------------
    shown.notes && shown.notes.length
      ? card({
          title: 'Mengapa hasilnya begini',
          hint: 'Penjelasan yang dihasilkan mesin untuk optimasi terakhir',
          body: [notesList(shown.notes)],
        })
      : null,

    shown.hasSolution
      ? card({
          title: 'Algoritma yang dijalankan',
          body: [envelope.algorithm
            ? algorithmPanel(envelope.algorithm, { stats: envelope.stats })
            : h('p.muted.tiny', {}, '—')],
        })
      : null,
  );

  return h('div.stack', {}, body);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function runFromDashboard() {
  if (busy) return;
  const btn = $('#dash-run');
  busy = true;
  if (btn) {
    btn.disabled = true;
    btn.classList.add('is-loading');
  }

  try {
    const envelope = await runOptimize({ label: 'Optimasi dari dashboard' });
    lastEnvelope = envelope;

    if (isSuccess(envelope)) {
      notify.ok('Optimasi selesai', envelope.message);
    } else if (envelope.status === 'infeasible') {
      notify.warn('Tidak ada rencana yang layak', envelope.message);
    } else {
      notify.err('Optimasi gagal', envelope.message);
    }

    // Re-render the current view so the new numbers appear immediately.
    bus.emit('dashboard:refreshed', { status: envelope.status });
    navigate('dashboard', { replace: true });
  } catch (err) {
    console.error('[OPTIMUS] optimasi dashboard gagal', err);
    notify.err('Optimasi gagal', err.message);
  } finally {
    busy = false;
    if (btn) {
      btn.disabled = false;
      btn.classList.remove('is-loading');
    }
  }
}

export function onMount() {
  // Keep the dashboard in step with data changes made elsewhere.
  unsubscribe = bus.on('session:changed', () => {
    const ctx = document.getElementById('view');
    if (!ctx) return;
    // Only refresh when the dashboard is the visible route.
    if (location.hash.replace(/^#\/?/, '').split('?')[0] === route
      || location.hash === '' || location.hash === '#/') {
      navigate(route, { replace: true });
    }
  });
}

export function cleanup() {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
}
