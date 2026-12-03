/**
 * Settings — data management (export, import, reset), storage health,
 * tutorial replay, dataset switches and engine information.
 *
 * Everything destructive here is gated behind explicit confirmation, and the
 * reset additionally requires typing a fixed word: losing a household's data
 * to a stray click is the one mistake this screen must never allow.
 */

import { h, mount } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import {
  pageHead, card, table, kv, alert, badge, emptyState, field, checkbox,
} from '../ui/components.js';
import { notify, confirmDialog, promptDialog } from '../ui/overlay.js';
import {
  session, getProfile, exportData, importData, resetAll, storageStats,
  getFlag, setFlag, SETTINGS,
} from '../core/session.js';
import * as db from '../core/storage.js';
import { engineInfo } from '../core/wasm.js';
import { openOnboarding, STEP_COUNT } from '../onboarding.js';
import { PRICE_DISCLAIMER, DATASET_DISCLAIMER } from '../data/dataset.js';
import { bytes, todayISO, count, num } from '../core/format.js';

export const route = 'settings';
export const title = 'Pengaturan';
export const iconName = 'settings';

/** Indonesian labels for the raw IndexedDB store names. */
const STORE_LABEL = {
  profiles: 'Profil rumah tangga',
  inventory: 'Inventori',
  prices: 'Harga',
  meals: 'Masakan',
  menus: 'Menu',
  runs: 'Riwayat optimasi',
  waste: 'Sampah tercatat',
  purchases: 'Pengeluaran tercatat',
  scenarios: 'Skenario',
  settings: 'Pengaturan',
};

/** Transient results kept across re-renders of this route; reset in cleanup. */
let exportInfo = null;   // { name, size }
let importResult = null; // { ok, written, skipped, errors } or { ok, message }

/**
 * Host every card below the page head is rebuilt into. Import, reset and
 * export update the view through `renderBody()` rather than `refresh()`,
 * because the router runs `cleanup()` before a `refresh()` re-render — which
 * would erase the very result (`importResult`, `exportInfo`) this route needs
 * to display.
 */
let bodyHost = null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Reads a picked file as text, with a FileReader fallback for older engines. */
function readFile(file) {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Berkas gagal dibaca.'));
    reader.readAsText(file);
  });
}

/** Triggers a browser download for an in-memory blob. */
function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = h('a', { href: url, download: name });
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Revoke after the download has started so the blob stays readable.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function storageSection(stats, statsError) {
  const rows = stats
    ? Object.entries(stats.stores).map(([name, n]) => ({ name, count: n, __total: false }))
    : [];
  if (stats) rows.push({ name: 'total', count: stats.total, __total: true });

  return card({
    title: 'Penyimpanan',
    hint: 'Jumlah catatan per penyimpanan lokal (IndexedDB) di perangkat ini.',
    body: [
      session.storageOk === false
        ? alert({
            tone: 'err',
            title: 'Penyimpanan lokal tidak berfungsi',
            body: session.storageError
              || 'Data hanya bertahan selama tab ini terbuka. Nonaktifkan mode privat lalu muat ulang halaman.',
          })
        : null,
      h('div.row', {},
        db.isStorageAvailable()
          ? badge('IndexedDB tersedia', 'ok')
          : badge('IndexedDB tidak tersedia', 'err'),
        session.storageOk === false
          ? badge('Sesi hanya di memori', 'warn')
          : badge('Sesi tersimpan', 'ok'),
      ),
      statsError
        ? alert({ tone: 'err', title: 'Statistik penyimpanan gagal dibaca', body: statsError })
        : table({
            columns: [
              {
                key: 'name',
                label: 'Penyimpanan',
                render: (row) => (row.__total
                  ? h('strong', {}, 'Total')
                  : (STORE_LABEL[row.name] || row.name)),
              },
              {
                key: 'count',
                label: 'Jumlah catatan',
                num: true,
                render: (row) => (row.__total ? h('strong', {}, num(row.count)) : num(row.count)),
              },
            ],
            rows,
            rowKey: (row) => row.name,
            empty: 'Belum ada catatan tersimpan.',
            caption: 'Jumlah catatan per penyimpanan lokal',
          }),
      stats && !statsError
        ? h('p.muted.tiny', {}, `Total ${count(stats.total, 'catatan')} tersimpan di perangkat ini.`)
        : null,
    ],
  });
}

function exportSection() {
  const sizeNode = h('span.tiny.muted', {},
    exportInfo ? `${exportInfo.name} · ${bytes(exportInfo.size)}` : 'Ukuran berkas muncul setelah Anda mengunduh.');

  async function doExport() {
    try {
      const doc = await exportData();
      const name = `optimus-cadangan-${todayISO()}.json`;
      const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
      downloadBlob(blob, name);
      exportInfo = { name, size: blob.size };
      // Update in place so the button keeps focus for keyboard users.
      sizeNode.textContent = `${name} · ${bytes(blob.size)}`;
      notify.ok('Cadangan diunduh', `${name} · ${bytes(blob.size)}`);
    } catch (err) {
      console.error('[OPTIMUS] ekspor gagal', err);
      notify.err('Ekspor gagal', err.message);
    }
  }

  return card({
    title: 'Ekspor data',
    hint: 'Unduh seluruh data sebagai satu berkas cadangan.',
    body: [
      h('p', {},
        'Berkas berisi profil, inventori, harga, masakan, menu, riwayat optimasi, '
        + 'sampah tercatat, pengeluaran tercatat dan pengaturan.'),
      h('p.muted.tiny', {},
        'Berkas tersimpan di perangkat Anda sendiri. OPTIMUS tidak mengunggah apa pun ke mana pun.'),
      h('div.row', {},
        h('button.btn.btn--primary', {
          type: 'button',
          on: { click: doExport },
        }, icon('download', { size: 15 }), ' Unduh cadangan JSON'),
        sizeNode,
      ),
    ],
  });
}

function importResultNode() {
  if (!importResult) return null;

  if (!importResult.ok) {
    return alert({ tone: 'err', title: 'Impor gagal', body: importResult.message });
  }

  const errors = Array.isArray(importResult.errors) ? importResult.errors : [];
  return alert({
    tone: 'ok',
    title: 'Impor selesai',
    body: h('div.stack.stack--tight', {},
      h('p', {},
        `${count(importResult.written || 0, 'catatan')} ditulis, `
        + `${count(importResult.skipped || 0, 'catatan')} dilewati.`),
      errors.length
        ? h('div', {},
            h('p.tiny', {}, 'Sebagian catatan dilewati:'),
            h('ul.stack.stack--tight', {},
              ...errors.slice(0, 10).map((message) => h('li.tiny', {}, `• ${message}`))),
            errors.length > 10
              ? h('p.tiny.muted', {}, `… dan ${errors.length - 10} pesan lainnya.`)
              : null)
        : h('p.tiny', {}, 'Tidak ada catatan yang dilewati.'),
    ),
  });
}

function importSection() {
  const fileInput = h('input.input', {
    type: 'file',
    accept: '.json,application/json',
    on: {
      change: (e) => {
        const file = e.target.files && e.target.files[0];
        handleImportFile(file, fileInput);
      },
    },
  });

  return card({
    title: 'Impor data',
    hint: 'Pulihkan data dari berkas cadangan JSON.',
    body: [
      h('p', {},
        'Catatan dengan kunci yang sama akan ditimpa oleh isi berkas. '
        + 'Data yang tidak ada di berkas tidak dihapus.'),
      field({
        label: 'Berkas cadangan JSON (.json)',
        hint: 'Hanya berkas cadangan OPTIMUS (kind: optimus.household.backup).',
        input: fileInput,
      }),
      importResultNode(),
    ],
  });
}

async function handleImportFile(file, input) {
  if (!file) return;

  const proceed = await confirmDialog({
    title: 'Impor data',
    message: 'Mengimpor akan menimpa catatan yang sudah ada dengan kunci yang sama '
      + '(profil, inventori, harga, masakan, menu, riwayat, sampah, pengeluaran, skenario) '
      + 'dan menambahkan catatan baru dari berkas. Lanjutkan?',
    confirmLabel: 'Impor dan timpa',
    danger: true,
  });
  if (!proceed) {
    // Allow re-picking the same file after a cancelled attempt.
    input.value = '';
    return;
  }

  try {
    const text = await readFile(file);
    let doc;
    try {
      doc = JSON.parse(text);
    } catch (err) {
      throw new Error(`Berkas bukan JSON yang valid: ${err.message}`);
    }

    const result = await importData(doc);
    importResult = { ok: true, ...result };
    notify.ok('Impor selesai', `${count(result.written, 'catatan')} ditulis dari berkas.`);
    await renderBody();
  } catch (err) {
    console.error('[OPTIMUS] impor gagal', err);
    importResult = { ok: false, message: err.message };
    notify.err('Impor gagal', err.message);
    await renderBody();
  }
}

function dangerZone() {
  return card({
    title: 'Hapus semua data',
    hint: 'Zona berbahaya — tindakan ini tidak bisa dibatalkan.',
    body: [
      alert({
        tone: 'err',
        title: 'Menghapus seluruh data lokal',
        body: 'Semua profil, inventori, harga, masakan, menu, riwayat optimasi, sampah tercatat, '
          + 'pengeluaran tercatat, skenario dan pengaturan pada perangkat ini akan dihapus. '
          + 'Unduh cadangan terlebih dahulu bila perlu.',
      }),
      h('div.mt-3', {},
        h('button.btn.btn--danger', {
          type: 'button',
          on: { click: wipeAll },
        }, icon('trash', { size: 15 }), ' Hapus semua data')),
    ],
  });
}

async function wipeAll() {
  const proceed = await confirmDialog({
    title: 'Hapus semua data',
    message: 'Seluruh data lokal OPTIMUS pada perangkat ini akan dihapus. Tindakan ini tidak bisa dibatalkan.',
    confirmLabel: 'Lanjutkan',
    danger: true,
  });
  if (!proceed) return;

  // Typed confirmation: the only guard against a reflexive double-click.
  const typed = await promptDialog({
    title: 'Konfirmasi terakhir',
    label: 'Ketik HAPUS untuk melanjutkan',
    placeholder: 'HAPUS',
    hint: 'Penghapusan tidak bisa dibatalkan. Unduh cadangan terlebih dahulu bila perlu.',
    confirmLabel: 'Hapus semua data',
    validate: (text) => (text === 'HAPUS'
      ? null
      : 'Teks tidak cocok. Ketik HAPUS persis, dengan huruf kapital.'),
  });
  if (typed === null) return;

  try {
    await resetAll();
    exportInfo = null;
    importResult = null;
    notify.ok('Data dihapus', 'Seluruh data lokal telah dihapus dari perangkat ini.');
    await renderBody();
  } catch (err) {
    console.error('[OPTIMUS] hapus semua data gagal', err);
    notify.err('Gagal menghapus data', err.message);
  }
}

function tutorialSection() {
  return card({
    title: 'Panduan interaktif',
    hint: `Tur animasi OPTIMUS memiliki ${STEP_COUNT} langkah.`,
    body: [
      h('p', {},
        'Putar ulang tur animasi untuk melihat kembali alur kerja aplikasi dari awal: '
        + 'profil rumah tangga sampai laporan dan pengaturan.'),
      h('button.btn', {
        type: 'button',
        on: { click: () => openOnboarding({ restart: true }) },
      }, icon('play', { size: 15 }), ` Putar ulang panduan (${STEP_COUNT} langkah)`),
    ],
  });
}

async function toggleFlag(key, value) {
  try {
    const saved = await setFlag(key, value);
    if (!saved) {
      notify.warn('Pengaturan tidak tersimpan', 'Penyimpanan lokal menolak nilai baru.');
      return;
    }
    notify.ok('Pengaturan disimpan', value
      ? 'Dataset contoh aktif untuk perhitungan berikutnya.'
      : 'Dataset contoh nonaktif untuk perhitungan berikutnya.');
  } catch (err) {
    console.error('[OPTIMUS] simpan bendera gagal', err);
    notify.err('Gagal menyimpan pengaturan', err.message);
  }
}

function datasetSection(useSampleMeals, useSamplePrices) {
  return card({
    title: 'Dataset',
    hint: 'Pilih apakah dataset contoh ikut dipakai oleh mesin.',
    body: [
      checkbox({
        label: 'Gunakan dataset masakan contoh',
        sub: 'Masakan contoh bisa ditimpa atau dihapus seperti data Anda sendiri.',
        checked: useSampleMeals,
        on: { change: (e) => toggleFlag(SETTINGS.USE_SAMPLE_MEALS, e.target.checked) },
      }),
      checkbox({
        label: 'Gunakan dataset harga contoh',
        sub: 'Harga contoh hanya dipakai bila Anda belum mengisi harga sendiri.',
        checked: useSamplePrices,
        on: { change: (e) => toggleFlag(SETTINGS.USE_SAMPLE_PRICES, e.target.checked) },
      }),
      h('div.mt-3', {},
        h('p.tiny.muted', {}, PRICE_DISCLAIMER),
        h('p.tiny.muted', {}, DATASET_DISCLAIMER)),
    ],
  });
}

function aboutSection() {
  let info = null;
  let reason = null;

  try {
    info = engineInfo();
  } catch (err) {
    reason = err && err.message ? err.message : String(err);
  }

  // Engine details only exist once WASM is up, but the local-only promise
  // holds either way — it describes the app, not the engine instance.
  return card({
    title: 'Tentang',
    hint: info ? 'Identitas mesin optimasi yang berjalan di perangkat ini.' : '',
    body: [
      info
        ? kv([
            ['Nama mesin', info.name],
            ['Versi', info.version],
            ['Skema hasil', info.schema],
            ['Solver tersedia', (info.solvers || []).join(', ')],
          ])
        : alert({
            tone: 'warn',
            title: 'Mesin tidak tersedia',
            body: reason
              || 'Mesin optimasi belum dimuat pada sesi ini. Halaman lain tetap bisa dibuka, tetapi perhitungan tidak dapat dijalankan.',
          }),
      info
        ? h('p.muted.tiny', {},
            `Setiap hasil mesin membawa tag skema "${info.schema}". Perubahan tag berarti format `
            + 'hasil berubah dan harus disertai pembaruan aplikasi.')
        : null,
      h('div.mt-3', {},
        h('p', {},
          'Mesin optimasi OPTIMUS ditulis dalam Rust dan dikompilasi ke WebAssembly. '
          + 'Ia berjalan sepenuhnya di peramban ini, di perangkat Anda, dan tidak ada data '
          + 'yang keluar dari perangkat — tidak ada unggahan, tidak ada server penghitung.')),
    ],
  });
}

function profileSection() {
  const profile = getProfile();

  if (!profile) {
    return card({
      title: 'Profil aktif',
      body: [
        emptyState({
          iconName: 'profile',
          title: 'Belum ada profil',
          text: 'Buat profil rumah tangga agar seluruh halaman punya data untuk diolah.',
          action: h('a.btn.btn--primary', { href: '#/profile' }, 'Buka Profil'),
        }),
      ],
    });
  }

  return card({
    title: 'Profil aktif',
    hint: 'Profil yang dipakai oleh seluruh halaman.',
    body: [
      kv([['Nama', profile.name]]),
      h('div.mt-3', {},
        h('a.btn', { href: '#/profile' }, icon('edit', { size: 15 }), ' Buka profil')),
    ],
  });
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

/** Rebuilds every card below the page head from current session state. */
async function renderBody() {
  if (!bodyHost) return;

  // Storage statistics and the two dataset switches are read asynchronously,
  // so the cards are built after they resolve.
  let stats = null;
  let statsError = null;
  try {
    stats = await storageStats();
  } catch (err) {
    statsError = err.message;
  }

  let useSampleMeals = session.useSampleMeals !== false;
  let useSamplePrices = session.useSamplePrices !== false;
  try {
    useSampleMeals = (await getFlag(SETTINGS.USE_SAMPLE_MEALS, true)) !== false;
    useSamplePrices = (await getFlag(SETTINGS.USE_SAMPLE_PRICES, true)) !== false;
  } catch {
    // The session flags loaded at boot remain the fallback.
  }

  // The route may have been left while storage was being read.
  if (!bodyHost) return;

  mount(bodyHost,
    storageSection(stats, statsError),
    h('div.grid.grid--2', {}, exportSection(), importSection()),
    dangerZone(),
    h('div.grid.grid--2', {}, tutorialSection(), datasetSection(useSampleMeals, useSamplePrices)),
    h('div.grid.grid--2', {}, aboutSection(), profileSection()),
  );
}

export async function render() {
  bodyHost = h('div.stack', {});
  await renderBody();

  return h('div.stack', {},
    pageHead({
      eyebrow: 'OPTIMUS',
      title: 'Pengaturan',
      sub: 'Kelola data lokal, periksa kesehatan penyimpanan, putar ulang tutorial dan atur dataset contoh.',
    }),
    bodyHost,
  );
}

export function cleanup() {
  exportInfo = null;
  importResult = null;
  bodyHost = null;
}
