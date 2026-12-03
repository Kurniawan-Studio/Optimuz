/**
 * Overlay primitives: toasts, modals and screen-reader announcements.
 *
 * Everything that floats lives here so stacking order, focus handling and
 * Escape behaviour are implemented once. Modals trap focus and restore it to
 * the opener, which is the behaviour keyboard users expect.
 */

import { h, $, clear, focusables } from './dom.js';
import { icon } from './icons.js';

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

let toastSeq = 0;

/**
 * Shows a transient notification.
 * @param {{tone?: 'ok'|'err'|'warn'|'info', title: string, text?: string, timeout?: number}} spec
 * @returns {number} toast id, pass it to `dismissToast`
 */
export function toast({ tone = 'info', title, text = '', timeout }) {
  const host = document.getElementById('toasts');
  if (!host) return -1;

  const id = (toastSeq += 1);
  const node = h(
    'div.toast',
    { role: 'status', dataset: { tone, id: String(id) } },
    h('div.toast__body', {},
      h('div.toast__title', {}, title),
      text ? h('div.toast__text', {}, text) : null,
    ),
    h('button.iconbtn', {
      type: 'button',
      'aria-label': 'Tutup notifikasi',
      on: { click: () => dismissToast(id) },
    }, icon('close', { size: 15 })),
  );

  host.appendChild(node);

  // Errors stay until dismissed; confirmations fade on their own.
  const ms = timeout !== undefined ? timeout : tone === 'err' ? 9000 : 5200;
  if (ms > 0) setTimeout(() => dismissToast(id), ms);
  return id;
}

export function dismissToast(id) {
  const host = document.getElementById('toasts');
  if (!host) return;
  const node = host.querySelector(`[data-id="${id}"]`);
  if (!node) return;
  node.classList.add('is-leaving');
  setTimeout(() => node.remove(), 220);
}

export function clearToasts() {
  const host = document.getElementById('toasts');
  if (host) clear(host);
}

/** Convenience wrappers. */
export const notify = {
  ok: (title, text) => toast({ tone: 'ok', title, text }),
  err: (title, text) => toast({ tone: 'err', title, text }),
  warn: (title, text) => toast({ tone: 'warn', title, text }),
  info: (title, text) => toast({ tone: 'info', title, text }),
};

// ---------------------------------------------------------------------------
// Live region (screen readers)
// ---------------------------------------------------------------------------

/** Announces text without moving focus. */
export function announce(message) {
  const region = document.getElementById('live-region');
  if (!region) return;
  region.textContent = '';
  // A fresh text node in the next frame guarantees a re-announcement.
  requestAnimationFrame(() => {
    region.textContent = message;
  });
}

// ---------------------------------------------------------------------------
// Modals
// ---------------------------------------------------------------------------

let openCount = 0;
let lastFocus = null;

/**
 * Opens a modal dialog.
 *
 * @param {{
 *   title: string,
 *   body: Node|Node[],
 *   actions?: Node[],
 *   wide?: boolean,
 *   onClose?: () => void,
 *   dismissible?: boolean,
 * }} spec
 * @returns {{ close: () => void, root: HTMLElement }}
 */
export function modal({
  title,
  body,
  actions = [],
  wide = false,
  onClose = null,
  dismissible = true,
}) {
  const root = document.getElementById('modal-root');
  if (!root) throw new Error('Elemen modal-root tidak ditemukan pada dokumen.');

  // A second modal replaces nothing; it stacks, and only the last one traps.
  if (openCount === 0) lastFocus = document.activeElement;
  openCount += 1;

  const dialog = h(
    'div.modal',
    {
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': title,
      class: wide ? 'modal modal--wide' : 'modal',
    },
    h('div.modal__head', {},
      h('h2.modal__title', {}, title),
      dismissible
        ? h('button.iconbtn', {
            type: 'button',
            'aria-label': 'Tutup dialog',
            on: { click: () => close() },
          }, icon('close', { size: 17 }))
        : null,
    ),
    h('div.modal__body', {}, ...(Array.isArray(body) ? body : [body])),
    actions.length
      ? h('div.modal__foot', {}, ...actions)
      : null,
  );

  const scrim = h('div.modal__scrim', {
    on: { click: () => { if (dismissible) close(); } },
  });

  const wrapper = h('div', {}, scrim, dialog);
  wrapper.dataset.modalLayer = '1';

  function onKeyDown(event) {
    if (event.key === 'Escape' && dismissible && openCount === 1) {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== 'Tab') return;

    // Focus trap for the top-most modal only.
    const items = focusables(dialog);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function close() {
    document.removeEventListener('keydown', onKeyDown, true);
    wrapper.remove();
    openCount = Math.max(0, openCount - 1);
    // The shell ships with `hidden` on `#modal-root`; restore it so the layer
    // stops covering the page once the last dialog is gone.
    if (openCount === 0) root.hidden = true;
    if (openCount === 0 && lastFocus && typeof lastFocus.focus === 'function') {
      lastFocus.focus();
      lastFocus = null;
    }
    if (typeof onClose === 'function') onClose();
  }

  root.hidden = false;
  root.appendChild(wrapper);
  document.addEventListener('keydown', onKeyDown, true);

  // Move focus into the dialog so screen readers announce it.
  requestAnimationFrame(() => {
    const target = focusables(dialog)[0] || dialog;
    if (target === dialog) dialog.setAttribute('tabindex', '-1');
    target.focus();
  });

  return { close, root: dialog };
}

/**
 * Yes/no confirmation.
 * @returns {Promise<boolean>}
 */
export function confirmDialog({
  title,
  message,
  confirmLabel = 'Lanjutkan',
  cancelLabel = 'Batal',
  danger = false,
}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      dlg.close();
      resolve(value);
    };

    const dlg = modal({
      title,
      body: h('p', {}, message),
      actions: [
        h('button.btn', { type: 'button', on: { click: () => finish(false) } }, cancelLabel),
        h(
          `button.btn.${danger ? 'btn--danger' : 'btn--primary'}`,
          { type: 'button', on: { click: () => finish(true) } },
          confirmLabel,
        ),
      ],
      onClose: () => { if (!settled) { settled = true; resolve(false); } },
    });
  });
}

/**
 * Single-field prompt with validation.
 * @returns {Promise<string|null>} null when cancelled
 */
export function promptDialog({
  title,
  label,
  value = '',
  placeholder = '',
  hint = '',
  confirmLabel = 'Simpan',
  validate = null,
}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      dlg.close();
      resolve(v);
    };

    const uid = `prompt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const errorLine = h('p.field__error', { id: `${uid}-err` });
    const input = h('input.input', {
      id: uid,
      type: 'text',
      value,
      placeholder,
      'aria-describedby': `${uid}-err`,
      on: {
        keydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } },
      },
    });

    function submit() {
      const next = input.value;
      if (validate) {
        const problem = validate(next);
        if (problem) {
          errorLine.textContent = problem;
          field.classList.add('is-invalid');
          input.focus();
          return;
        }
      }
      finish(next);
    }

    const field = h('div.field', {},
      h('label.field__label', { for: uid }, label),
      input,
      hint ? h('p.field__hint', {}, hint) : null,
      errorLine,
    );

    const dlg = modal({
      title,
      body: field,
      actions: [
        h('button.btn', { type: 'button', on: { click: () => finish(null) } }, 'Batal'),
        h('button.btn.btn--primary', { type: 'button', on: { click: submit } }, confirmLabel),
      ],
      onClose: () => { if (!settled) { settled = true; resolve(null); } },
    });

    requestAnimationFrame(() => { input.focus(); input.select(); });
  });
}

/** True while any modal is open — views can pause expensive work. */
export function isModalOpen() {
  return openCount > 0;
}
