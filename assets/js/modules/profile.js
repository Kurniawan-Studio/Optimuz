/** Layar profil sederhana: nama pengguna, jumlah barang, tombol keluar. */

import { h, clear } from '../ui/dom.js';
import { confirmDialog, notify } from '../ui/overlay.js';
import { api } from '../core/api.js';
import { app, requiresLogin, setUser } from '../core/app.js';
import { navigate } from '../core/router.js';
import { initials } from '../core/format.js';

let page = null;
let countNode = null;

async function signOut() {
  const yes = await confirmDialog({
    title: 'Keluar dari akun?',
    message: 'Inventaris tetap tersimpan dan bisa dibuka lagi setelah masuk.',
    confirmLabel: 'Keluar',
    cancelLabel: 'Batal',
  });
  if (!yes) return;
  await api.logout();
  setUser(null);
  navigate('masuk', { replace: true });
  notify.info('Anda sudah keluar', 'Sampai jumpa lagi.');
}

function cell(label, value) {
  return h('div.meta', {},
    h('span.meta__label', {}, label),
    h('span.meta__value', {}, value),
  );
}

export function render() {
  if (requiresLogin()) {
    queueMicrotask(() => navigate('masuk', { replace: true }));
    return h('div');
  }

  const user = app.user || {};
  const name = user.username || '—';
  countNode = h('span.meta__value', { id: 'profil-count' }, 'Memuat…');

  page = h('div.auth', {},
    h('div.auth__card', {},
      h('div.auth__brand', {},
        h('span.account__avatar', { 'aria-hidden': 'true' }, initials(name)),
        h('span.brand__name', {}, 'OPTIMUS'),
      ),
      h('h1.auth__title', {}, 'Profil'),
      h('p.auth__sub', {}, 'Akun yang membuka inventaris bersama.'),
      h('div.meta-grid', {},
        cell('Nama pengguna', name),
        cell('Peran', user.admin ? 'Admin' : 'Anggota'),
        cell('Kata sandi', '•••••'),
        h('div.meta', {}, h('span.meta__label', {}, 'Barang ditambahkan'), countNode),
      ),
      user.admin
        ? null
        : h('p.auth__sub', { style: { marginTop: '14px' } }, 'Ingin jadi admin? Minta ke Neo.'),
      h('button.btn.btn--danger', {
        type: 'button',
        style: { width: '100%', marginTop: '18px' },
        on: { click: () => signOut() },
      }, 'Keluar dari akun'),
    ),
  );
  return page;
}

export function onMount() {
  if (!countNode) return;
  api.listItems()
    .then((payload) => {
      if (!countNode) return;
      const items = Array.isArray(payload && payload.items) ? payload.items : [];
      const mine = items.filter((item) => item.added_by === app.user.username).length;
      clear(countNode);
      countNode.textContent = mine === 0 ? 'Belum ada' : String(mine);
    })
    .catch(() => {
      if (countNode) countNode.textContent = '—';
    });
}

export function cleanup() {
  page = null;
  countNode = null;
}
