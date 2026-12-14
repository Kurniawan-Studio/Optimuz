/** Layar masuk/daftar: nama pengguna + kata sandi tepat 5 angka. */

import { h } from '../ui/dom.js';
import { api } from '../core/api.js';
import { app } from '../core/app.js';

const USERNAME_RE = /^[A-Za-z0-9_-]{3,24}$/;
const PASSWORD_RE = /^\d{5}$/;

let mode = 'login';
let viewRoot = null;

function switchMode(next) {
  mode = next;
  if (viewRoot) viewRoot.replaceChildren(buildCard());
  const first = viewRoot && viewRoot.querySelector('input');
  if (first) first.focus();
}

/** Masalah nyata yang diselesaikan aplikasi ini — tampil sebelum masuk. */
const MASALAH = [
  {
    masalah: 'Barang kedaluwarsa tanpa disadar',
    solusi: 'Tanggalnya dibaca dari tulisan barang, jadi tidak ada yang terlewat diam-diam.',
  },
  {
    masalah: 'Catatan barang tercecer di banyak tempat',
    solusi: 'Satu inventaris bersama: semua orang menambah barang ke daftar yang sama.',
  },
  {
    masalah: 'Data orang lain terhapus tanpa izin',
    solusi: 'Setiap barang menyimpan siapa yang menambahkannya; hanya pembuat atau admin yang bisa menghapus.',
  },
];

function problemsList() {
  return h('ul.problems', { 'aria-label': 'Masalah yang diselesaikan' },
    ...MASALAH.map((entry) => h('li.problems__item', {},
      h('span.problems__problem', {}, entry.masalah),
      h('span.problems__solution', {}, entry.solusi),
    )),
  );
}

function buildCard() {
  const login = mode === 'login';
  const userId = `auth-user-${Date.now()}`;
  const passId = `auth-pass-${Date.now()}`;
  const errorLine = h('p.field__error', { role: 'alert' });

  const username = h('input.input', {
    id: userId,
    name: 'username',
    type: 'text',
    autocomplete: 'username',
    placeholder: 'huruf, angka, - atau _',
    spellcheck: 'false',
    required: true,
  });

  const password = h('input.input', {
    id: passId,
    name: 'password',
    type: 'password',
    inputmode: 'numeric',
    autocomplete: login ? 'current-password' : 'new-password',
    placeholder: '5 angka',
    maxlength: '5',
    pattern: '[0-9]{5}',
    required: true,
  });

  const submitButton = h('button.btn.btn--primary', {
    type: 'submit',
    style: { width: '100%' },
  }, login ? 'Masuk' : 'Buat akun');

  const form = h('form.form', {
    on: {
      submit: async (event) => {
        event.preventDefault();
        if (submitButton.disabled) return;
        errorLine.textContent = '';
        const usernameValue = username.value.trim();
        const passwordValue = password.value;
        if (!USERNAME_RE.test(usernameValue)) {
          errorLine.textContent = 'Nama pengguna 3–24 karakter (huruf, angka, - atau _).';
          username.focus();
          return;
        }
        if (!PASSWORD_RE.test(passwordValue)) {
          errorLine.textContent = 'Kata sandi harus tepat 5 angka.';
          password.focus();
          return;
        }

        submitButton.disabled = true;
        submitButton.textContent = login ? 'Memeriksa…' : 'Membuat akun…';
        try {
          const payload = login
            ? await api.login(usernameValue, passwordValue)
            : await api.signup(usernameValue, passwordValue);
          const user = (payload && payload.user) || (await api.me());
          if (typeof app.onAuthenticated === 'function') {
            app.onAuthenticated(user);
          }
        } catch (err) {
          errorLine.textContent = err && err.message ? err.message : 'Autentikasi gagal.';
          submitButton.disabled = false;
          submitButton.textContent = login ? 'Masuk' : 'Buat akun';
        }
      },
    },
  },
    h('div.field', {},
      h('label.field__label', { for: userId }, 'Nama pengguna'),
      username,
    ),
    h('div.field', {},
      h('label.field__label', { for: passId }, 'Kata sandi'),
      password,
      h('p.field__hint', {}, login
        ? 'Masukkan kata sandi 5 angka akun Anda.'
        : 'Tepat 5 angka, mudah diingat.'),
    ),
    errorLine,
    submitButton,
  );

  return h('div.auth__card', {},
    h('div.auth__brand', {},
      h('svg', {
        viewBox: '0 0 48 48', width: 26, height: 26, fill: 'none',
        stroke: 'currentColor', 'stroke-width': 2.4, 'aria-hidden': 'true',
      },
        h('rect', { x: 7, y: 7, width: 34, height: 34, rx: 5 }),
        h('path', { d: 'M16 32V16l8 10 8-10v16' }),
      ),
      h('span.brand__name', {}, 'OPTIMUS'),
    ),
    h('h1.auth__title', {}, login ? 'Masuk ke inventaris' : 'Buat akun'),
    h('p.auth__sub', {},
      login
        ? 'Inventaris bersama: barang dari semua akun terlihat di sini.'
        : 'Pilih nama pengguna dan kata sandi 5 angka — langsung selesai, tanpa email.'),
    problemsList(),
    form,
    h('p.auth__switch', {},
      login ? 'Belum punya akun? ' : 'Sudah punya akun? ',
      h('button', {
        type: 'button',
        on: { click: () => switchMode(login ? 'signup' : 'login') },
      }, login ? 'Daftar' : 'Masuk'),
    ),
  );
}

export function render() {
  viewRoot = h('div.auth', {}, buildCard());
  return viewRoot;
}

export function onMount() {
  const first = viewRoot && viewRoot.querySelector('input');
  if (first) first.focus();
}

export function cleanup() {
  viewRoot = null;
}
