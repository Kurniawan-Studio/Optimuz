# OPTIMUS

Inventaris universal yang dibantu AI: tulis nama dan deskripsi barang, lalu
sistem menyusun detailnya dan memantau tanggal kedaluwarsa. Satu tempat untuk
makanan, obat, alat rumah tangga, elektronik, perlengkapan kantor, barang
pribadi, dan stok usaha.

Prinsip utamanya sederhana: **AI boleh memahami bahasa, tetapi Rust yang
memutuskan**. Tanggal, status kedaluwarsa, validasi, dan aturan integritas
dihitung secara deterministik. AI tidak pernah diberi kesempatan mengarang
tanggal yang tidak tertulis di deskripsi.

---

## Apa yang bisa dilakukan

- **Tambah barang** hanya dengan nama + deskripsi.
- **Analisis otomatis** untuk tanggal kedaluwarsa, tanggal beli, garansi,
  jumlah, satuan, kategori, lokasi penyimpanan, kondisi, dan atribut tambahan.
- **Barang tanpa tanggal tetap valid** — tidak ada tanggal yang dipaksakan.
- **Tanggal ambigu ditandai**, bukan ditebak. Tanggal yang tidak jelas artinya
  disimpan sebagai "belum dikonfirmasi" dan tidak dipakai sebagai kedaluwarsa.
- **Daftar, cari, filter, urutkan, ubah, dan hapus** barang.
- **Status kedaluwarsa**: kedaluwarsa, segera, aman, tanpa tanggal, atau belum
  dikonfirmasi.
- **Detail transparan**: metadata terstruktur, peringatan analisis, dan
  deskripsi asli yang tidak diubah.
- **Auth + penyimpanan Supabase** dengan RLS; kunci rahasia hanya di server.

---

## Arsitektur

```
Peramban (HTML/CSS/JS tanpa framework)
   │  token akses pengguna
   ▼
Server Rust (Axum)
   ├── /api/items        validasi + CRUD
   ├── /api/preview      ekstraksi deterministik untuk pratinjau
   ├── /api/auth/*       proxy login/signup/refresh Supabase
   └── /api/config       status publik (tanpa rahasia)
        │
        ├── optimus-engine (Rust)
        │     ├── date.rs        aritmetika ISO-8601
        │     ├── extract.rs     ekstraksi tanggal dari teks
        │     ├── normalize.rs   validasi + normalisasi metadata
        │     └── status.rs      status kedaluwarsa deterministik
        │
        ├── AI provider (opsional, server-side)
        │     └── OpenAI-compatible chat completions
        │
        └── Supabase / file store
              └── RLS: auth.uid() = user_id
```

Modul Rust yang sama dikompilasi ke WebAssembly untuk pratinjau instan saat
pengguna mengetik. Analisis final tetap dilakukan di server sebelum data
disimpan.

### Yang dimiliki Rust

| Tanggung jawab | Modul |
| --- | --- |
| Parsing dan aritmetika tanggal | `engine/src/date.rs` |
| Ekstraksi tanggal + konteks | `engine/src/inventory/extract.rs` |
| Validasi tanggal/normalisasi metadata | `engine/src/inventory/normalize.rs` |
| Status kedaluwarsa | `engine/src/inventory/status.rs` |
| Validasi body dan kepemilikan data | `server/src/main.rs`, `server/src/store.rs` |
| Pemeriksaan hasil AI | `server/src/ai.rs` |

AI hanya mengusulkan metadata. Server mencocokkan setiap tanggal dengan teks
asli. Tanggal yang tidak muncul di deskripsi dibuang, tanggal garansi tidak
boleh berubah menjadi kedaluwarsa, dan tanggal tanpa konteks ditandai belum
dikonfirmasi.

---

## Menjalankan

### 1. Prasyarat

- Rust toolchain + target `wasm32-unknown-unknown`
- `wasm-bindgen-cli` versi **0.2.130** (harus sama dengan crate)
- Node.js 20+ hanya untuk alat uji

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
```

### 2. Konfigurasi

```bash
cp .env.example .env
```

Mode pengembangan tanpa Supabase dan tanpa AI tetap berjalan:

```env
OPTIMUS_STORE=file
AI_PROVIDER=local
```

Mode produksi:

```env
OPTIMUS_STORE=supabase
SUPABASE_URL=https://xxxx.supabase.co
SUPABASE_ANON_KEY=...
AI_PROVIDER=openai
AI_API_KEY=...
AI_MODEL=gpt-4.1-mini
```

Jalankan `server/supabase/schema.sql` sekali di SQL Editor Supabase. Skrip itu
membuat tabel `inventory_items`, indeks, grant, dan kebijakan RLS.

> **Kunci service-role tidak diperlukan.** Server memakai anon key ditambah
> token akses pengguna. RLS adalah batas keamanan sebenarnya. Jangan pernah
> menaruh service-role atau kunci AI di frontend.

### 3. Build dan jalankan

```bash
bash tools/build-engine.sh
cargo run -p optimus-server
```

Buka `http://localhost:8080`.

Server hanya menyajikan `index.html` dan folder `assets/`. Berkas `.env`,
sumber server, dan SQL tidak dapat diunduh lewat HTTP.

---

## Konfigurasi

| Variabel | Default | Keterangan |
| --- | --- | --- |
| `PORT` | `8080` | Port server |
| `OPTIMUS_ROOT` | root repo | Lokasi `index.html` dan `assets/` |
| `OPTIMUS_DATA_DIR` | `./data` | Penyimpanan mode file |
| `OPTIMUS_STORE` | `auto` | `auto`, `file`, atau `supabase` |
| `SUPABASE_URL` | – | URL proyek Supabase |
| `SUPABASE_ANON_KEY` | – | Anon key (bukan service-role) |
| `AI_PROVIDER` | `auto` | `auto`, `openai`, atau `local` |
| `AI_API_KEY` | – | Kunci provider AI; hanya dibaca server |
| `AI_BASE_URL` | `https://api.openai.com/v1` | Endpoint OpenAI-compatible |
| `AI_MODEL` | `gpt-4.1-mini` | Nama model |
| `AI_TIMEOUT_SECS` | `30` | Batas waktu permintaan AI |
| `OPTIMUS_RISK_DAYS` | `7` | Jendela "segera kedaluwarsa" |

`auto` memakai Supabase bila kedua nilai Supabase tersedia, dan memakai AI bila
`AI_API_KEY` ada. Tanpa kunci, ekstraksi deterministik Rust tetap bekerja dan
UI memberi tahu bahwa mode AI tidak aktif.

---

## Endpoint API

| Metode | Path | Keterangan |
| --- | --- | --- |
| `GET` | `/api/health` | Status server |
| `GET` | `/api/config` | Konfigurasi publik tanpa rahasia |
| `POST` | `/api/auth/login` | Proxy login Supabase |
| `POST` | `/api/auth/signup` | Proxy pendaftaran |
| `POST` | `/api/auth/refresh` | Perbarui token akses |
| `GET` | `/api/auth/me` | Verifikasi token dan ambil pengguna |
| `GET` | `/api/items` | Daftar barang milik pengguna |
| `POST` | `/api/items` | Analisis + simpan barang |
| `PATCH` | `/api/items/{id}` | Analisis ulang + perbarui |
| `DELETE` | `/api/items/{id}` | Hapus barang |
| `POST` | `/api/preview` | Ekstraksi deterministik untuk pratinjau |

---

## Deploy

Produksi memerlukan server Rust (bukan hanya hosting statis) karena API, AI,
dan Supabase diakses dari server.

**Render (paling cepat):**

1. Import repo ini di Render → **New → Blueprint**, pilih `render.yaml`.
2. Isi secret di dashboard: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `AI_API_KEY`.
3. Deploy. Health check otomatis memakai `/api/health`.

**Docker / Railway / VPS:**

```bash
bash tools/build-engine.sh          # pastikan assets/wasm terbaru
docker build -t optimus .
docker run -p 8080:8080 --env-file .env optimus
```

`Dockerfile` hanya menyalin `index.html`, `assets/`, dan binary server. Berkas
`.env`, sumber Rust, serta SQL tidak masuk ke image.

**Menyiapkan Supabase sekali:**

```bash
# .env.local berisi SUPABASE_URL, SUPABASE_ANON_KEY, dan SUPABASE_ACCESS_TOKEN
node tools/supabase-setup.mjs --env .env.local
```

Skrip menerapkan `server/supabase/schema.sql` lewat Management API, lalu
memeriksa tabel, RLS, empat kebijakan, dan akses anon. Personal access token
hanya dipakai skrip ini; server produksi tidak membutuhkannya. Service-role key
tidak pernah diperlukan.

---

## Pengujian

```bash
# Logika Rust (engine + server + pemeriksaan hasil AI)
cargo test --workspace

# Artefak WebAssembly yang benar-benar dikirim ke peramban
node tools/engine-selftest.mjs

# End-to-end browser: server sungguhan, penyimpanan sementara, Chrome headless
node tools/ui-test.mjs
```

Status verifikasi saat ini:

- `cargo test --workspace`: **30 tes lulus** (20 engine, 10 server).
- `node tools/engine-selftest.mjs`: **22 pemeriksaan lulus**.
- `node tools/ui-test.mjs`: **67 pemeriksaan lulus** dalam 25 skenario.
- Uji browser mencakup 360px dan 1440px, pencarian, filter, ubah, hapus,
  persistensi, XSS, validasi API, dan batas keamanan berkas server.

---

## Struktur repositori

```
engine/              Mesin deterministik Rust → WASM
  src/date.rs
  src/inventory/
server/              Server Axum + AI + Supabase
  src/ai.rs
  src/auth.rs
  src/store.rs
  supabase/schema.sql
assets/
  css/app.css
  js/core/           API client, state, router, WASM loader
  js/modules/        auth, inventory, item form
  js/ui/             DOM helper, ikon, modal/toast
  wasm/              Hasil build (dibuat oleh tools/build-engine.sh)
tools/
  build-engine.sh
  engine-selftest.mjs
  ui-test.mjs
  supabase-setup.mjs
Dockerfile
render.yaml
```

---

## Batasan yang jujur

- Integrasi AI eksternal dan Supabase **belum diverifikasi dengan kredensial
  nyata**. Kode jalur tersebut lengkap dan tervalidasi secara lokal, tetapi
  harus dicoba dengan kunci proyek Anda sebelum dipakai produksi.
- Ekstraksi deterministik mendukung format tanggal umum (ISO, `dd/mm/yyyy`,
  nama bulan Indonesia/Inggris, dan ekspresi relatif sederhana). Format yang
  tidak dikenali akan dibiarkan ambigu, bukan ditebak.
- Mode `file` hanya untuk pengembangan; gunakan Supabase untuk multi-pengguna
  dan produksi.
- Server belum menangani unggah gambar, barcode, atau notifikasi push.

---

<div align="center"><sub>Trust The Procces</sub></div>
