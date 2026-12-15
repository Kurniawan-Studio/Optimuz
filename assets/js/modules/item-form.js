/**
 * Add / edit item dialog.
 *
 * The form asks for a name, a description, and an optional price. The Rust
 * engine previews dates locally while typing; the server performs the real
 * extraction and validation before storing anything.
 */

import { h } from '../ui/dom.js';
import { modal, notify } from '../ui/overlay.js';
import { api } from '../core/api.js';
import { previewLocally, onEngineState } from '../core/wasm.js';
import { formatDate, formatQuantity } from '../core/format.js';

const KIND_LABEL = {
  expiration: 'Kedaluwarsa',
  warranty: 'Garansi',
  purchase: 'Dibeli',
  unknown: 'Tanggal belum jelas',
};

export function openItemForm({ item = null, onSaved = null } = {}) {
  const editing = !!item;
  let closed = false;
  let timer = null;
  let busy = false;

  const nameId = `item-name-${Date.now()}`;
  const descId = `item-desc-${Date.now()}`;
  const valueId = `item-value-${Date.now()}`;
  const errorLine = h('p.field__error', { role: 'alert' });

  const nameInput = h('input.input', {
    id: nameId,
    name: 'name',
    type: 'text',
    value: item ? item.name : '',
    placeholder: 'Contoh: Susu UHT, Kabel HDMI, Vitamin C',
    maxlength: '120',
    autocomplete: 'off',
    required: true,
  });

  const descInput = h('textarea.textarea', {
    id: descId,
    name: 'description',
    placeholder: 'Tulis detail apa adanya: jumlah, lokasi penyimpanan, tanggal kedaluwarsa atau garansi, kondisi…',
    maxlength: '4000',
  });
  descInput.value = item ? item.description : '';

  const valueInput = h('input.input', {
    id: valueId,
    name: 'estimated_value',
    type: 'number',
    inputmode: 'numeric',
    min: '0',
    max: '1000000000',
    step: '1000',
    placeholder: 'opsional, contoh 18000',
    autocomplete: 'off',
  });
  if (item && item.estimated_value !== null && item.estimated_value !== undefined) {
    valueInput.value = String(item.estimated_value);
  }

  const preview = h('div.preview', { 'aria-live': 'polite' });

  function renderPreviewEmpty(message) {
    preview.replaceChildren(
      h('div.preview__title', {}, 'Pratinjau'),
      h('p.preview__empty', {}, message),
    );
  }

  function renderPreview() {
    const name = nameInput.value.trim();
    const description = descInput.value.trim();
    if (!name && !description) {
      renderPreviewEmpty('Mulai menulis. Tanggal hanya akan muncul jika benar-benar tertulis di deskripsi.');
      return;
    }
    try {
      const { analysis, metadata } = previewLocally(name, description);
      const dates = Array.isArray(analysis.dates) ? analysis.dates : [];
      const warnings = [...(analysis.warnings || []), ...(metadata.warnings || [])];
      const body = h('div.preview__body');
      if (!dates.length) {
        body.appendChild(h('span.badge', { dataset: { tone: 'muted' } }, 'Belum ada tanggal terbaca'));
      }
      for (const date of dates) {
        const label = KIND_LABEL[date.kind] || 'Tanggal';
        body.appendChild(
          h('span.badge', {
            dataset: { tone: date.kind === 'expiration' ? 'ok' : date.kind === 'unknown' ? 'info' : 'muted' },
            title: date.context || '',
          }, `${label}: ${formatDate(date.date)}`),
        );
      }
      const details = [];
      if (metadata.category) details.push(metadata.category);
      if (metadata.quantity !== null && metadata.quantity !== undefined) {
        details.push(formatQuantity(metadata.quantity, metadata.unit));
      }
      if (metadata.storage_location) details.push(metadata.storage_location);
      if (metadata.condition) details.push(metadata.condition);
      const detailLine = details.length
        ? h('div.preview__meta', {}, ...details.map((item) => h('span.chip-mini', {}, item)))
        : null;
      preview.replaceChildren(...[
        h('div.preview__title', {}, 'Pratinjau'),
        body,
        detailLine,
        warnings.length ? h('p.preview__empty', {}, warnings[0]) : null,
      ].filter(Boolean));
    } catch {
      renderPreviewEmpty('Pratinjau belum siap. Barang tetap bisa disimpan.');
    }
  }

  function schedulePreview() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(renderPreview, 220);
  }

  nameInput.addEventListener('input', schedulePreview);
  descInput.addEventListener('input', schedulePreview);

  function setBusy(next) {
    busy = next;
    saveButton.disabled = next;
    saveButton.textContent = next ? 'Memproses…' : (editing ? 'Analisis ulang & simpan' : 'Analisis & simpan');
  }

  async function submit(event) {
    if (event) event.preventDefault();
    if (busy) return;

    const name = nameInput.value.trim();
    const description = descInput.value.trim();
    const rawValue = valueInput.value.trim();
    errorLine.textContent = '';

    if (!name) {
      errorLine.textContent = 'Nama barang wajib diisi.';
      nameInput.focus();
      return;
    }
    if (name.length > 120) {
      errorLine.textContent = 'Nama barang maksimal 120 karakter.';
      nameInput.focus();
      return;
    }
    let estimated_value = null;
    if (rawValue) {
      estimated_value = Number(rawValue);
      if (!Number.isFinite(estimated_value) || estimated_value < 0 || estimated_value > 1_000_000_000) {
        errorLine.textContent = 'Nilai barang harus angka antara 0 dan 1.000.000.000.';
        valueInput.focus();
        return;
      }
    }

    setBusy(true);
    try {
      const payload = editing
        ? await api.updateItem(item.id, { name, description, estimated_value })
        : await api.createItem({ name, description, estimated_value });
      const saved = payload && payload.item ? payload.item : null;
      notify.ok(
        editing ? 'Barang diperbarui' : 'Barang ditambahkan',
        saved ? saved.name : name,
      );
      if (!closed) {
        closed = true;
        dlg.close();
      }
      if (typeof onSaved === 'function') onSaved(saved);
    } catch (err) {
      errorLine.textContent = err && err.message ? err.message : 'Barang gagal disimpan.';
      notify.err('Gagal menyimpan', errorLine.textContent);
      setBusy(false);
    }
  }

  const saveButton = h('button.btn.btn--primary', {
    type: 'button',
    on: { click: () => submit() },
  }, editing ? 'Analisis ulang & simpan' : 'Analisis & simpan');

  const form = h('form.form', { on: { submit } },
    h('div.field', {},
      h('label.field__label', { for: nameId }, 'Nama barang'),
      nameInput,
    ),
    h('div.field', {},
      h('label.field__label', { for: descId }, 'Deskripsi'),
      descInput,
      h('p.field__hint', {},
        'Sertakan tanggal, jumlah, lokasi, atau nomor seri bila ada. '
        + 'Tanggal hanya muncul bila Anda menuliskannya.'),
    ),
    h('div.field', {},
      h('label.field__label', { for: valueId }, 'Nilai barang (Rp)'),
      valueInput,
      h('p.field__hint', {}, 'Opsional — dipakai menghitung berapa kerugian kalau barang terbuang.'),
    ),
    preview,
    errorLine,
  );

  // Refresh the preview the moment the engine becomes ready: it may still be
  // downloading when the form opens, so the first render can be the fallback.
  let unsubscribeEngine = () => {};
  const dlg = modal({
    title: editing ? 'Ubah barang' : 'Tambah barang',
    body: form,
    actions: [
      h('button.btn', { type: 'button', on: { click: () => dlg.close() } }, 'Batal'),
      saveButton,
    ],
    wide: true,
    onClose: () => {
      closed = true;
      unsubscribeEngine();
      if (timer) clearTimeout(timer);
    },
  });

  renderPreview();
  unsubscribeEngine = onEngineState(({ state }) => {
    if (!closed && (state === 'ready' || state === 'error')) renderPreview();
  });
  requestAnimationFrame(() => {
    nameInput.focus();
    if (nameInput.value) nameInput.select();
  });
}
