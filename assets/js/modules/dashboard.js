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
  pageHead, card, stat, kpi, verdict, badge, statusBadge, alert, emptyState,
  notesList, algorithmPanel, meter,
} from '../ui/components.js';
import { hbarChart, stackedBar, donutChart } from '../ui/charts.js';
import { notify } from '../ui/overlay.js';
import { session, getProfile } from '../core/session.js';
import { runOptimize, summarize, lastRun, isSuccess } from '../core/engine.js';
import { rupiah, rupiahShort, pct, num } from '../core/format.js';
import { navigate } from '../core/router.js';
import { bus } from '../core/events.js';
import { openOnboarding } from '../onboarding.js';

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

function heroSection(profile, envelope) {
  return h('section.card.hero.hero--simple', {},
    h('div.hero__main', {},
      h('p.eyebrow', {}, 'Dashboard · OPTIMUS'),
      h('h1.hero__title#dash-title', {}, 'Hitung belanja rumah tangga.'),
      h('p.hero__sub', {},
        'Isi data rumah, catat bahan, lalu tekan Hitung. '
        + 'Sisanya dihitung otomatis.'),
      h('div.hero__meta', {},
        h('span.hero__meta-item', {}, h('b', {}, profile.name)),
        h('span.hero__meta-item', {}, `${profile.period_days} hari`),
        h('span.hero__meta-item', {}, `${profile.household_size} orang`),
        h('span.hero__meta-item', {}, `${profile.meals_per_day}× makan/hari`),
        h('span.hero__meta-item', {}, rupiah(profile.budget_idr)),
        envelope ? statusBadge(envelope) : null,
      ),
    ),
  );
}

function simpleStep(n, { title, text, href, cta, iconName = 'layers', done = false, optional = false }) {
  return h('li.simple-step', { dataset: { done: done ? '1' : '0' } },
    h('span.simple-step__num', { 'aria-hidden': 'true' },
      done ? icon('check', { size: 15 }) : String(n)),
    h('div.simple-step__body', {},
      h('div.simple-step__title', {},
        icon(iconName, { size: 14 }),
        title,
        optional ? ' ' : null,
        optional ? h('span.simple-step__tag', {}, 'opsional') : null,
      ),
      h('p.simple-step__text', {}, text),
    ),
    h('a.btn.btn--sm', { href }, cta),
  );
}

function simpleRunStep(ready) {
  return h('li.simple-step.simple-step--run', { dataset: { done: ready ? '1' : '0' } },
    h('span.simple-step__num', { 'aria-hidden': 'true' },
      ready ? icon('check', { size: 15 }) : '3'),
    h('div.simple-step__body', {},
      h('div.simple-step__title', {}, icon('play', { size: 14 }), 'Hitung sekarang'),
      h('p.simple-step__text', {},
        ready
          ? 'Hasil sudah tersimpan. Tekan Hitung lagi kalau ada data yang berubah.'
          : 'Aplikasi menyusun menu dan daftar belanja untukmu.'),
    ),
    h('button.btn.btn--primary', {
      type: 'button', id: 'dash-run',
      on: { click: runFromDashboard },
    }, icon('play', { size: 15 }), ready ? ' Hitung ulang' : ' Hitung'),
  );
}

function startCard(profile, envelope) {
  const hasInventory = session.inventory.length > 0;
  return card({
    title: 'Mulai dari sini',
    hint: 'Cukup isi dua hal ini, lalu tekan Hitung.',
    actions: [
      h('button.btn.btn--sm', {
        type: 'button',
        on: { click: () => openOnboarding({ restart: true }) },
      }, icon('book', { size: 14 }), ' Panduan'),
    ],
    body: [
      h('ol.simple-steps', {},
        simpleStep(1, {
          title: 'Data rumah',
          text: `${profile.household_size} orang · ${profile.period_days} hari · ${rupiah(profile.budget_idr)}`,
          href: '#/profile',
          cta: 'Ubah',
          iconName: 'profile',
          done: true,
        }),
        simpleStep(2, {
          title: 'Bahan di rumah',
          text: hasInventory
            ? `${session.inventory.length} bahan tercatat.`
            : 'Belum ada bahan. Boleh dilewati dan diisi nanti.',
          href: '#/inventory',
          cta: hasInventory ? 'Ubah' : 'Catat',
          iconName: 'inventory',
          done: hasInventory,
          optional: true,
        }),
        simpleRunStep(!!envelope),
      ),
    ],
  });
}

function resultSummary(envelope, shown) {
  if (!envelope) {
    return alert({
      tone: 'info',
      title: 'Belum ada hasil',
      body: 'Tekan "Hitung" di langkah 3. Kamu tidak perlu mengisi menu dulu.',
    });
  }

  const budget = shown.budget;
  const coverage = shown.coverage;
  return card({
    title: 'Hasil terakhir',
    hint: 'Angka dari hitungan, bukan tebakan.',
    body: [
      verdict(envelope),
      budget
        ? h('div.mt-4', {}, kpi(
            stat('Belanja direncanakan', rupiah(budget.planned_cost_idr)),
            stat('Sisa anggaran', rupiah(budget.headroom_idr)),
            stat('Cakupan', pct(coverage ? coverage.covered_pct : 0)),
          ))
        : null,
      h('div.row.mt-4', {},
        h('a.btn', { href: '#/budget' }, icon('cart', { size: 15 }), ' Lihat rencana'),
        h('a.btn', { href: '#/waste' }, icon('edit', { size: 15 }), ' Catat aktual'),
      ),
    ],
  });
}

function advancedSections(profile, envelope, shown) {
  return [
    envelope && envelope.status === 'invalid' && envelope.violations.length
      ? alert({
          tone: 'warn',
          title: `${envelope.violations.length} masalah pada data input`,
          body: envelope.violations.slice(0, 4)
            .map((v) => `${v.field || 'data'}: ${v.message}`).join(' · '),
        })
      : null,

    card({
      title: 'Ringkasan periode berjalan',
      hint: `${profile.period_days} hari · ${profile.household_size} orang · ${profile.meals_per_day} makan/hari`,
      body: [kpiRow(shown, profile)],
    }),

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

    card({
      title: 'Perlu perhatian',
      hint: 'Kedaluwarsa terdekat dan stok di bawah batas minimum',
      body: [attentionList()],
    }),

    shown.notes && shown.notes.length
      ? card({
          title: 'Mengapa hasilnya begini',
          hint: 'Penjelasan yang dihasilkan mesin untuk optimasi terakhir',
          body: [notesList(shown.notes)],
        })
      : null,

    envelope && shown.hasSolution
      ? card({
          title: 'Algoritma yang dijalankan',
          body: [envelope.algorithm
            ? algorithmPanel(envelope.algorithm, { stats: envelope.stats })
            : h('p.muted.tiny', {}, '—')],
        })
      : null,
  ];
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

  return h('div.stack', {},
    heroSection(profile, envelope),
    startCard(profile, envelope),
    resultSummary(envelope, shown),
    h('details.advanced', {},
      h('summary.advanced__summary', {},
        icon('layers', { size: 15 }),
        h('span', {}, 'Rincian lengkap'),
        h('span.advanced__hint', {}, 'KPI, grafik, catatan mesin'),
        icon('chevronRight', { size: 14, cls: 'advanced__chev' }),
      ),
      h('div.stack.advanced__body', {},
        ...advancedSections(profile, envelope, shown),
      ),
    ),
  );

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
