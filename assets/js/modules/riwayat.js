/**
 * Riwayat inventaris bersama: siapa menambah, mengubah, atau menghapus barang.
 * Halaman ini terbuka untuk semua akun — jejak perubahan bisa dilihat semua.
 */

import { h, clear } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { api } from '../core/api.js';
import { requiresLogin } from '../core/app.js';
import { navigate } from '../core/router.js';
import { formatDateLong, plural } from '../core/format.js';

const ACTIONS = {
  added: { label: 'menambahkan', tone: 'ok' },
  updated: { label: 'mengubah', tone: 'info' },
  deleted: { label: 'menghapus', tone: 'err' },
};

let listHost = null;
let countLabel = null;

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return formatDateLong(value);
  const waktu = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return `${formatDateLong(value)} · ${waktu}`;
}

function eventRow(event) {
  const action = ACTIONS[event.action] || { label: 'mengubah', tone: 'info' };
  const actor = event.actor || 'Tanpa nama';
  return h('li.timeline__item', {},
    h('span.timeline__dot', { dataset: { tone: action.tone } }),
    h('div.timeline__body', {},
      h('p.timeline__text', {},
        h('strong', {}, actor), ' ', action.label, ' ',
        h('span.timeline__name', {}, event.item_name || 'barang tanpa nama')),
      h('span.timeline__time', {}, formatTime(event.created_at)),
    ),
  );
}

export function render() {
  if (requiresLogin()) {
    queueMicrotask(() => navigate('masuk', { replace: true }));
    return h('div');
  }

  countLabel = h('p.small.muted', { style: { margin: '14px 2px 8px' } }, 'Memuat riwayat…');
  listHost = h('ul.timeline', { id: 'riwayat-list' });

  return h('section.page', {},
    h('div.page-head', {},
      h('div.page-head__text', {},
        h('span.eyebrow', {}, 'Inventaris bersama'),
        h('h1', {}, 'Riwayat perubahan'),
        h('p.lede', {},
          'Siapa menambah, mengubah, atau menghapus barang. Riwayat ini '
          + 'bisa dilihat semua orang.'),
      ),
    ),
    countLabel,
    listHost,
  );
}

export function onMount() {
  if (!listHost) return;
  api.listEvents()
    .then((payload) => {
      if (!listHost) return;
      const events = payload && Array.isArray(payload.events) ? payload.events : [];
      clear(listHost);
      if (countLabel) {
        countLabel.textContent = events.length
          ? `${plural(events.length, 'kejadian', 'kejadian')}`
          : 'Belum ada riwayat';
      }
      if (!events.length) {
        listHost.appendChild(h('li.empty', {},
          h('div.empty__icon', {}, icon('inventory', { size: 22 })),
          h('div.empty__title', {}, 'Riwayat masih kosong'),
          h('p.empty__text', {}, 'Setiap barang yang ditambah atau dihapus akan muncul di sini.'),
        ));
        return;
      }
      events.forEach((event) => listHost.appendChild(eventRow(event)));
    })
    .catch((error) => {
      if (!listHost) return;
      clear(listHost);
      listHost.appendChild(h('li.alert.alert--err', {}, 'Riwayat gagal dimuat. Coba lagi.'));
    });
}

export function cleanup() {
  listHost = null;
  countLabel = null;
}
