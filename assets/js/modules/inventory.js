/**
 * Inventory screen: overview stats, search, filters and the item list.
 * The server has already validated every item; this module only presents it.
 */

import { h, clear } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { modal, confirmDialog, notify } from '../ui/overlay.js';
import { api } from '../core/api.js';
import { app, requiresLogin } from '../core/app.js';
import {
  formatDate, formatDateLong, formatQuantity, plural,
} from '../core/format.js';
import { openItemForm } from './item-form.js';

const TONES = {
  expired: 'err',
  expiring: 'warn',
  ok: 'ok',
  no_expiry: 'muted',
  unconfirmed: 'info',
};

const state = {
  items: [],
  loading: true,
  error: null,
  query: '',
  filter: 'all',
  sort: 'recent',
  contributor: 'all',
};

let page = null;
let statsHost = null;
let listHost = null;
let chipsHost = null;
let countLabel = null;
let searchInput = null;
let sortSelect = null;
let contributorSelect = null;
let loadToken = 0;

function statusOf(item) {
  if (item && item.status && item.status.status) return item.status.status;
  return item && item.expiration_date ? 'ok' : 'no_expiry';
}

function isAttention(item) {
  const status = statusOf(item);
  return status === 'expired' || status === 'expiring';
}

const FILTERS = [
  { id: 'all', label: 'Semua', match: () => true },
  { id: 'attention', label: 'Perlu perhatian', match: isAttention },
  { id: 'expired', label: 'Kedaluwarsa', match: (item) => statusOf(item) === 'expired' },
  { id: 'undated', label: 'Tanpa tanggal', match: (item) => statusOf(item) === 'no_expiry' },
  { id: 'unconfirmed', label: 'Belum dikonfirmasi', match: (item) => statusOf(item) === 'unconfirmed' },
];

function filterCount(filter) {
  return state.items.filter(filter.match).length;
}

function matchesQuery(item) {
  const q = state.query.trim().toLowerCase();
  if (!q) return true;
  const meta = item.extracted_metadata || {};
  return [item.name, item.description, meta.category, meta.storage_location, meta.condition]
    .filter(Boolean)
    .some((value) => String(value).toLowerCase().includes(q));
}

/** Nama akun yang pernah menambah barang — sumber daya inventaris bersama. */
function contributors() {
  const names = state.items
    .map((item) => item.added_by)
    .filter(Boolean)
    .map((name) => String(name));
  return [...new Set(names)].sort((a, b) => a.localeCompare(b, 'id'));
}

function visibleItems() {
  const filter = FILTERS.find((entry) => entry.id === state.filter) || FILTERS[0];
  const rows = state.items.filter((item) => filter.match(item) && matchesQuery(item)
    && (state.contributor === 'all' || item.added_by === state.contributor));

  if (state.sort === 'name') {
    rows.sort((a, b) => String(a.name).localeCompare(String(b.name), 'id'));
  } else if (state.sort === 'expiry') {
    rows.sort((a, b) => {
      const da = a.expiration_date || '';
      const db = b.expiration_date || '';
      if (da && db) return da.localeCompare(db);
      if (da) return -1;
      if (db) return 1;
      return String(a.name).localeCompare(String(b.name), 'id');
    });
  } else {
    rows.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  }
  return rows;
}

function badge(item) {
  const status = item.status || {};
  const tone = TONES[status.status] || 'muted';
  return h('span.badge', { dataset: { tone } }, status.label || 'Tanpa tanggal');
}

function setFilter(id) {
  state.filter = id;
  paint();
}

function statCard(id, label, value, hint, tone = '') {
  // Tanpa `id` = kartu informasi, bukan tombol filter.
  if (!id) {
    return h(`div.stat.stat--info${tone ? `.stat--${tone}` : ''}`, {},
      h('span.stat__label', {}, label),
      h('span.stat__value', {}, String(value)),
      h('span.stat__hint', {}, hint),
    );
  }
  return h(`button.stat${tone ? `.stat--${tone}` : ''}`, {
    type: 'button',
    'aria-pressed': String(state.filter === id),
    on: { click: () => setFilter(id) },
  },
    h('span.stat__label', {}, label),
    h('span.stat__value', {}, String(value)),
    h('span.stat__hint', {}, hint),
  );
}

function renderStats() {
  if (!statsHost) return;
  const total = state.items.length;
  const attention = state.items.filter(isAttention).length;
  const expired = state.items.filter((item) => statusOf(item) === 'expired').length;
  const undated = state.items.filter((item) => statusOf(item) === 'no_expiry').length;
  const risk = state.items.find((item) => item.status && item.status.risk_days);
  const riskDays = risk ? risk.status.risk_days : 7;

  clear(statsHost);
  statsHost.append(
    statCard('all', 'Total barang', total, 'Seluruh inventaris'),
    statCard(null, 'Kontributor', contributors().length, 'akun yang menambah barang'),
    statCard('attention', 'Segera', attention, `Dalam ${riskDays} hari`, 'warn'),
    statCard('expired', 'Kedaluwarsa', expired, 'Sudah lewat', 'err'),
    statCard('undated', 'Tanpa tanggal', undated, 'Tidak dipaksakan', 'muted'),
  );
}

/** Memilih siapa kontributor yang ditampilkan — inti dari inventaris bersama. */
function renderContributorSelect() {
  if (!contributorSelect) return;
  const names = contributors();
  clear(contributorSelect);
  contributorSelect.append(
    h('option', { value: 'all' }, 'Semua orang'),
    ...names.map((name) => h('option', { value: name }, name)),
  );
  contributorSelect.value = names.includes(state.contributor) ? state.contributor : 'all';
  state.contributor = contributorSelect.value;
}

function renderChips() {
  if (!chipsHost) return;
  clear(chipsHost);
  for (const filter of FILTERS) {
    const count = filterCount(filter);
    const show = filter.id !== 'unconfirmed' || count > 0;
    if (!show) continue;
    chipsHost.appendChild(
      h('button.chip', {
        type: 'button',
        'aria-pressed': String(state.filter === filter.id),
        on: { click: () => setFilter(filter.id) },
      }, `${filter.label}${filter.id === 'all' ? '' : ` (${count})`}`),
    );
  }
}

function itemMeta(item) {
  const meta = item.extracted_metadata || {};
  const parts = [];
  if (meta.category) parts.push(meta.category);
  if (meta.quantity !== null && meta.quantity !== undefined) {
    parts.push(formatQuantity(meta.quantity, meta.unit));
  }
  if (meta.storage_location) parts.push(meta.storage_location);
  if (item.expiration_date) {
    parts.push(`Kedaluwarsa ${formatDate(item.expiration_date)}`);
  } else if (meta.ambiguous_dates && meta.ambiguous_dates.length) {
    parts.push(`Tanggal belum jelas: ${formatDate(meta.ambiguous_dates[0])}`);
  }
  if (item.added_by) parts.push(`Ditambahkan oleh ${item.added_by}`);
  return parts;
}

function openDetail(item) {
  const meta = item.extracted_metadata || {};
  const attributes = meta.attributes && typeof meta.attributes === 'object'
    ? Object.entries(meta.attributes)
    : [];
  const warnings = (Array.isArray(meta.warnings) ? meta.warnings : [])
    .filter((warning) => !/^Tanggal \d{4}-\d{2}-\d{2} belum jelas/.test(warning));

  const ambiguous = Array.isArray(meta.ambiguous_dates) ? meta.ambiguous_dates : [];
  const expiryCell = item.expiration_date
    ? formatDateLong(item.expiration_date)
    : ambiguous.length
      ? `Belum dikonfirmasi: ${formatDateLong(ambiguous[0])}`
      : 'Tidak ada tanggal';

  const cells = [
    ['Kedaluwarsa', expiryCell],
    ['Jumlah', formatQuantity(meta.quantity, meta.unit) || 'Tidak disebutkan'],
    ['Kategori', meta.category || 'Tidak disebutkan'],
    ['Lokasi', meta.storage_location || 'Tidak disebutkan'],
    ['Kondisi', meta.condition || 'Tidak disebutkan'],
    ['Garansi', meta.warranty_until ? formatDateLong(meta.warranty_until) : 'Tidak ada'],
    ['Tanggal beli', meta.purchase_date ? formatDateLong(meta.purchase_date) : 'Tidak ada'],
    ['Ditambahkan oleh', item.added_by || 'Tidak dicatat'],
    ['Ditambahkan', formatDate(String(item.created_at || '').slice(0, 10)) || '—'],
  ];

  const detail = h('div.detail', {},
    h('div.detail__top', {},
      h('div', {},
        h('div.item__title', {}, h('span.item__name', {}, item.name)),
        h('p.detail__desc', {}, item.description || 'Tidak ada deskripsi.'),
      ),
      h('div.detail__status', {},
        badge(item),
        h('small', {}, statusOf(item) === 'no_expiry'
          ? 'Barang tetap tersimpan tanpa tanggal.'
          : 'Tanggal dihitung dari tulisan Anda.'),
      ),
    ),

    h('div', {},
      h('h4', {}, 'Detail'),
      h('div.meta-grid', {}, ...cells.map(([label, value]) => h('div.meta', {},
        h('span.meta__label', {}, label),
        h('span.meta__value', {}, value),
      ))),
    ),

    attributes.length
      ? h('div', {},
          h('h4', {}, 'Atribut tambahan'),
          h('dl.attr-list', {}, ...attributes.map(([key, value]) => h('div.attr', {},
            h('dt', {}, key),
            h('dd', {}, String(value)),
          ))),
        )
      : null,

    meta.ambiguous_dates && meta.ambiguous_dates.length
      ? h('div.alert.alert--warn', {},
          icon('warning', { size: 17 }),
          h('div', {},
            h('div.alert__title', {}, 'Tanggal perlu dikonfirmasi'),
            h('div', {}, `Teks menyebut ${meta.ambiguous_dates.map(formatDate).join(', ')} tanpa menjelaskan artinya. Tanggal ini tidak dipakai sebagai kedaluwarsa.`),
          ),
        )
      : null,

    warnings.length
      ? h('div', {},
          h('h4', {}, 'Catatan'),
          h('ul.warnlist', {}, ...warnings.map((warning) => h('li', {}, warning))),
        )
      : null,

    h('div', {},
      h('h4', {}, 'Deskripsi asli'),
      h('p.detail__desc', {}, item.description || 'Tidak ada deskripsi.'),
    ),
  );

  const dlg = modal({
    title: 'Detail barang',
    body: detail,
    wide: true,
    actions: [
      ...(canDelete(item) ? [
        h('button.btn.btn--danger', {
          type: 'button',
          on: {
            click: async () => {
              const confirmed = await confirmDialog({
                title: 'Hapus barang?',
                message: `"${item.name}" akan dihapus dari inventaris. Tindakan ini tidak dapat dibatalkan.`,
                confirmLabel: 'Hapus',
                cancelLabel: 'Batal',
                danger: true,
              });
              if (!confirmed) return;
              try {
                await api.deleteItem(item.id);
                dlg.close();
                notify.ok('Barang dihapus', item.name);
                await load();
              } catch (err) {
                notify.err('Gagal menghapus', err && err.message ? err.message : 'Coba lagi.');
              }
            },
          },
        }, 'Hapus'),
      ] : []),
      h('button.btn', {
        type: 'button',
        on: {
          click: () => {
            dlg.close();
            openItemForm({ item, onSaved: () => load() });
          },
        },
      }, icon('edit', { size: 15 }), 'Ubah'),
      h('button.btn.btn--primary', { type: 'button', on: { click: () => dlg.close() } }, 'Tutup'),
    ],
  });
}

/** Hanya pembuat barang atau admin yang boleh menghapus. Mode lokal (tanpa
 *  masuk) selalu diizinkan karena hanya ada satu pengguna. */
function canDelete(item) {
  const user = app.user;
  if (!user) return true;
  if (user.admin) return true;
  return !!user.username && item.added_by === user.username;
}

function itemRow(item) {
  const meta = itemMeta(item);
  return h('article.item', {},
    h('div.item__main', {},
      h('button.item__open', {
        type: 'button',
        'aria-label': `Buka detail ${item.name}`,
        on: { click: () => openDetail(item) },
      },
        h('span.item__title', {}, h('span.item__name', {}, item.name)),
        h('span.item__meta', {},
          ...meta.map((part) => h('span', {}, part)),
        ),
      ),
    ),
    h('div.item__side', {},
      badge(item),
      h('div.item__actions', {},
        h('button.iconbtn', {
          type: 'button',
          'aria-label': `Ubah ${item.name}`,
          title: 'Ubah',
          on: { click: () => openItemForm({ item, onSaved: () => load() }) },
        }, icon('edit', { size: 15 })),
        ...(canDelete(item) ? [
          h('button.iconbtn.iconbtn--danger', {
            type: 'button',
            'aria-label': `Hapus ${item.name}`,
            title: 'Hapus',
            on: {
              click: async () => {
                const confirmed = await confirmDialog({
                  title: 'Hapus barang?',
                  message: `"${item.name}" akan dihapus dari inventaris.`,
                  confirmLabel: 'Hapus',
                  cancelLabel: 'Batal',
                  danger: true,
                });
                if (!confirmed) return;
                try {
                  await api.deleteItem(item.id);
                  notify.ok('Barang dihapus', item.name);
                  await load();
                } catch (err) {
                  notify.err('Gagal menghapus', err && err.message ? err.message : 'Coba lagi.');
                }
              },
            },
          }, icon('trash', { size: 15 })),
        ] : []),
      ),
    ),
  );
}

function renderList() {
  if (!listHost) return;
  const rows = visibleItems();

  if (countLabel) {
    countLabel.textContent = state.items.length
      ? `${rows.length} dari ${plural(state.items.length, 'barang', 'barang')}`
      : 'Belum ada barang';
  }

  clear(listHost);

  if (state.loading) {
    listHost.appendChild(h('div.loading', {},
      h('div.skeleton'), h('div.skeleton'), h('div.skeleton'),
    ));
    return;
  }

  if (state.error) {
    listHost.appendChild(h('div.alert.alert--err', {},
      icon('error', { size: 18 }),
      h('div', {},
        h('div.alert__title', {}, 'Inventaris gagal dimuat'),
        h('div', {}, state.error.message || 'Coba lagi.'),
        h('button.btn.btn--sm', {
          type: 'button',
          style: { marginTop: '10px' },
          on: { click: () => load() },
        }, 'Coba lagi'),
      ),
    ));
    return;
  }

  if (!rows.length) {
    const hasItems = state.items.length > 0;
    listHost.appendChild(h('div.empty', {},
      h('div.empty__icon', {}, icon(hasItems ? 'search' : 'inventory', { size: 22 })),
      h('div.empty__title', {}, hasItems ? 'Tidak ada barang yang cocok' : 'Inventaris masih kosong'),
      h('p.empty__text', {}, hasItems
        ? 'Ubah kata pencarian atau pilih filter lain.'
        : 'Tambahkan barang pertama. Tulis nama dan deskripsi, detailnya tersusun sendiri.'),
      hasItems
        ? h('button.btn', {
            type: 'button',
            on: {
              click: () => {
                state.query = '';
                state.filter = 'all';
                state.contributor = 'all';
                if (searchInput) searchInput.value = '';
                paint();
              },
            },
          }, 'Reset pencarian')
        : h('button.btn.btn--primary', { type: 'button', on: { click: addItem } }, 'Tambah barang'),
    ));
    return;
  }

  listHost.appendChild(h('div.list', {}, ...rows.map(itemRow)));
}

function paint() {
  renderContributorSelect();
  renderStats();
  renderChips();
  renderList();
}

async function load() {
  const token = (loadToken += 1);
  state.loading = true;
  state.error = null;
  paint();
  try {
    const payload = await api.listItems();
    if (token !== loadToken) return;
    state.items = Array.isArray(payload && payload.items) ? payload.items : [];
  } catch (err) {
    if (token !== loadToken) return;
    state.error = err;
  } finally {
    if (token === loadToken) {
      state.loading = false;
      paint();
    }
  }
  return state.items;
}

export function addItem() {
  if (requiresLogin()) return;
  openItemForm({ onSaved: () => load() });
}

export function refreshInventory() {
  return load();
}

export function render() {
  if (requiresLogin()) {
    return h('div.empty', {},
      h('div.empty__title', {}, 'Masuk diperlukan'),
      h('p.empty__text', {}, 'Masuk untuk membuka inventaris Anda.'),
    );
  }

  page = h('section.page');

  const head = h('div.page-head', {},
    h('div.page-head__text', {},
      h('span.eyebrow', {}, 'Inventaris'),
      h('h1', {}, 'Semua barang, satu tempat.'),
      h('p.lede', {},
        'Satu inventaris bersama: siapa pun menambah barang, semua orang '
        + 'melihatnya. Tulis nama dan deskripsi, detailnya terbaca otomatis '
        + 'dari tulisan Anda.'),
    ),
    h('div.page-head__actions', {},
      h('button.btn.btn--primary', { type: 'button', on: { click: addItem } },
        icon('plus', { size: 16 }), 'Tambah barang'),
    ),
  );

  statsHost = h('div.stat-grid', { 'aria-label': 'Ringkasan inventaris' });

  searchInput = h('input.input', {
    type: 'search',
    placeholder: 'Cari barang…',
    'aria-label': 'Cari barang',
    autocomplete: 'off',
    on: {
      input: () => {
        state.query = searchInput.value;
        renderList();
      },
    },
  });

  chipsHost = h('div.chips', { 'aria-label': 'Filter inventaris' });

  sortSelect = h('select.select', {
    'aria-label': 'Urutkan barang',
    on: {
      change: () => {
        state.sort = sortSelect.value;
        renderList();
      },
    },
  },
    h('option', { value: 'recent' }, 'Terbaru'),
    h('option', { value: 'expiry' }, 'Kedaluwarsa terdekat'),
    h('option', { value: 'name' }, 'Nama A–Z'),
  );

  contributorSelect = h('select.select', {
    'aria-label': 'Saring berdasarkan siapa yang menambah',
    on: {
      change: () => {
        state.contributor = contributorSelect.value;
        renderList();
      },
    },
  },
    h('option', { value: 'all' }, 'Semua orang'),
  );

  const toolbar = h('div.toolbar', {},
    h('div.search', {}, icon('search', { size: 17 }), searchInput),
    chipsHost,
    contributorSelect,
    sortSelect,
  );

  countLabel = h('p.small.muted', { style: { margin: '14px 2px 8px' } }, 'Memuat inventaris…');
  listHost = h('div', { id: 'item-list' });

  page.append(head, statsHost, toolbar, countLabel, listHost);
  return page;
}

export function onMount() {
  load();
}

export function cleanup() {
  page = null;
  statsHost = null;
  listHost = null;
  chipsHost = null;
  countLabel = null;
  searchInput = null;
  sortSelect = null;
  contributorSelect = null;
}
