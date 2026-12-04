/** Sign-in / sign-up screen, used only when Supabase auth is configured. */

import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { notify } from '../ui/overlay.js';
import { api } from '../core/api.js';
import { app } from '../core/app.js';

let mode = 'login';
let viewRoot = null;

function switchMode(next) {
  mode = next;
  if (viewRoot) viewRoot.replaceChildren(buildCard());
  const first = viewRoot && viewRoot.querySelector('input');
  if (first) first.focus();
}

function buildCard() {
  const login = mode === 'login';
  const emailId = `auth-email-${Date.now()}`;
  const passId = `auth-pass-${Date.now()}`;
  const errorLine = h('p.field__error', { role: 'alert' });

  const email = h('input.input', {
    id: emailId,
    name: 'email',
    type: 'email',
    autocomplete: 'email',
    placeholder: 'nama@email.com',
    required: true,
  });

  const password = h('input.input', {
    id: passId,
    name: 'password',
    type: 'password',
    autocomplete: login ? 'current-password' : 'new-password',
    placeholder: 'Minimal 8 karakter',
    minlength: '8',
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
        const emailValue = email.value.trim();
        const passwordValue = password.value;
        if (!emailValue.includes('@')) {
          errorLine.textContent = 'Alamat email tidak valid.';
          email.focus();
          return;
        }
        if (passwordValue.length < 8) {
          errorLine.textContent = 'Kata sandi minimal 8 karakter.';
          password.focus();
          return;
        }

        submitButton.disabled = true;
        submitButton.textContent = login ? 'Memeriksa…' : 'Membuat akun…';
        try {
          const payload = login
            ? await api.login(emailValue, passwordValue)
            : await api.signup(emailValue, passwordValue);

          if (!login && payload && !payload.access_token) {
            notify.ok('Cek email Anda', 'Konfirmasi akun melalui tautan di email, lalu masuk.');
            switchMode('login');
            return;
          }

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
      h('label.field__label', { for: emailId }, 'Email'),
      email,
    ),
    h('div.field', {},
      h('label.field__label', { for: passId }, 'Kata sandi'),
      password,
      h('p.field__hint', {}, login ? 'Masukkan kata sandi akun Anda.' : 'Gunakan minimal 8 karakter.'),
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
        ? 'Inventaris Anda tersimpan aman dan hanya bisa dibuka oleh akun ini.'
        : 'Satu akun untuk semua barang: makanan, obat, alat, elektronik, dan stok usaha.'),
    form,
    h('p.auth__switch', {},
      login ? 'Belum punya akun? ' : 'Sudah punya akun? ',
      h('button', {
        type: 'button',
        on: { click: () => switchMode(login ? 'signup' : 'login') },
      }, login ? 'Buat akun' : 'Masuk'),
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
