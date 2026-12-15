# OPTIMUS

Inventaris universal yang **100% dianalisis oleh Rust**. Tulis nama dan deskripsi
barang, lalu mesin deterministik menyusun tanggal, jumlah, satuan, kategori,
lokasi penyimpanan, kondisi, dan atribut lain. Tidak ada API key, tidak ada
model eksternal, dan tidak ada data yang dikirim ke pihak ketiga.

Satu tempat untuk makanan, obat, alat rumah tangga, elektronik, perlengkapan
kantor, barang pribadi, dokumen, dan stok usaha.

Prinsipnya sederhana: **setiap keputusan harus bisa dijelaskan**. Jika teks
tidak menyebut tanggal, tidak ada tanggal yang dibuat. Jika tanggal ada tetapi
artinya tidak jelas, tanggal itu ditandai *belum dikonfirmasi*, bukan ditebak.

> Proyek ini dikembangkan dengan bantuan **OpenCode** (agen AI) untuk menulis
> kode dan pengujian. Analisis di dalam aplikasi sendiri **tidak memakai AI**:
> semua keputusan tanggal dan metadata berasal dari aturan deterministik yang
> bisa ditelusuri, dan pengembang memahami serta memverifikasi tiap bagiannya.

---

## Masalah yang diselesaikan

- **Barang kedaluwarsa tanpa disadar** — tanggal dibaca dari tulisan barang,
  jadi tidak ada yang terlewat diam-diam.
- **Catatan barang tercecer di banyak tempat** — satu inventaris bersama:
  semua orang menambah barang ke daftar yang sama, lengkap dengan siapa yang
  menambahkannya.
- **Data orang lain terhapus tanpa izin** — hanya pembuat barang atau admin
  yang bisa menghapus.

## Apa yang bisa dilakukan

- **Inventaris bersama (fitur utama)** — satu daftar untuk semua akun:
  siapa pun menambah barang, semua orang melihat dan menyaring berdasarkan
  siapa kontributornya.
- **Riwayat perubahan yang terbuka untuk semua** — siapa menambah, mengubah,
  atau menghapus barang tercatat dan bisa dilihat semua akun, termasuk yang
  menghapus barang orang lain.
- **Ringkasan kontributor** — klik kartu "Kontributor" untuk melihat berapa
  barang yang menambah tiap orang.
- **Filter gabungan** — status, kontributor, kategori, dan pencarian bisa dipakai
  bersamaan; filter aktif selalu ditampilkan ringkas.
- **Ekspor dan impor** — unduh daftar barang sebagai JSON atau CSV, dan impor
  kembali dari berkas (nama + deskripsi per baris).
- **Nilai barang opsional** — isi harga/Rp per barang; aplikasi menghitung
  **total nilai inventaris** dan **potensi kerugian** (barang segera +
  kedaluwarsa), supaya UMKM tahu berapa rupiah yang berisiko terbuang.
- **Tambah barang** hanya dengan nama + deskripsi.
- **Analisis deterministik** untuk tanggal kedaluwarsa, tanggal beli, garansi,
  jumlah, satuan, kategori, lokasi, kondisi, warna, bahan, model, nomor seri,
  kapasitas, daya, dosis, dan varian.
- **Barang tanpa tanggal tetap valid** — tidak ada tanggal yang dipaksakan.
- **Tanggal ambigu ditandai**, termasuk tanggal tanpa konteks dan tanggal yang
  hanya menyebut bulan/tahun.
- **Rentang tanggal** seperti `12–15 Desember 2026` memakai tanggal akhir dengan
  catatan eksplisit.
- **Angka kata Indonesia**: `dua puluh kg`, `satu setengah liter`, `setengah
  kilogram`.
- **Daftar, cari, filter, urutkan, ubah, dan hapus** barang.
- **Status kedaluwarsa**: kedaluwarsa, segera, aman, tanpa tanggal, atau belum
  dikonfirmasi.
- **Deteksi konflik**: kedaluwarsa sebelum tanggal beli, garansi sebelum
  pembelian, garansi sudah berakhir, atau tahun yang tidak masuk akal.
- **Auth + penyimpanan Supabase** dengan RLS; login nama pengguna + kata
  sandi 5 angka, setiap barang mencatat siapa yang menambahkannya; kunci
  rahasia hanya di server.
- **Peran**: hanya pembuat barang atau admin yang bisa menghapus; admin juga
  bisa melihat dan menghapus barang orang lain. Admin saat ini **Neo** —
  ingin jadi admin? Minta ke Neo, lalu username-mu dimasukkan ke
  `OPTIMUS_ADMINS`.

---

## Kenapa tanpa AI

Model bahasa berguna untuk memahami kalimat, tetapi berisiko untuk data
inventaris: tanggal bisa berubah, garansi bisa menjadi kedaluwarsa, dan angka
bisa hilang. OPTIMUS memilih jalur yang dapat diaudit:

1. Teks dipecah menjadi token dan klausa.
2. Leksikon domain mencocokkan kata sebagai kata utuh, bukan substring.
3. Setiap tanggal dicocokkan dengan petunjuk terdekat di klausa yang sama.
4. Nilai yang tidak didukung teks tidak pernah masuk ke database.
5. Semua peringatan disimpan bersama barang agar pengguna bisa memeriksa.

Konsekuensinya: tidak perlu API key, tidak ada biaya per permintaan, tidak ada
rate limit, dan hasilnya sama di server maupun di browser.

---

## Arsitektur

```
Peramban (HTML/CSS/JS tanpa framework)
   │  token akses pengguna
   ▼
Server Rust (Axum)
   ├── /api/items        validasi + CRUD
   ├── /api/preview      analisis deterministik untuk pratinjau
   ├── /api/auth/*       login/signup/refresh username (app_users + app_sessions)
   └── /api/config       status publik (tanpa rahasia)
        │
        ├── optimus-engine (Rust, native + WebAssembly)
        │     ├── text.rs        token, klausa, angka kata
        │     ├── date.rs        aritmetika ISO-8601
        │     ├── lexicon.rs     kategori, unit, lokasi, kondisi, atribut
        │     ├── extract.rs     tanggal absolut/relatif/rentang + konteks
        │     ├── normalize.rs   metadata, kuantitas, integritas
        │     └── status.rs      status kedaluwarsa deterministik
        │
        └── Supabase / file store
              └── RLS anon terbuka + kolom added_by (penambah barang)
```

Modul Rust yang sama dikompilasi ke WebAssembly untuk pratinjau instan saat
pengguna mengetik. Analisis final dijalankan ulang di server sebelum data
disimpan, sehingga klien tidak bisa menyelundupkan metadata.

### Yang dimiliki Rust

| Tanggung jawab | Modul |
| --- | --- |
| Tokenisasi, klausa, angka kata Indonesia | `engine/src/text.rs` |
| Parsing dan aritmetika tanggal | `engine/src/date.rs` |
| Leksikon kategori/unit/lokasi/kondisi/atribut | `engine/src/inventory/lexicon.rs` |
| Ekstraksi tanggal absolut, relatif, dan rentang | `engine/src/inventory/extract.rs` |
| Kuantitas, metadata, integritas, normalisasi | `engine/src/inventory/normalize.rs` |
| Status kedaluwarsa | `engine/src/inventory/status.rs` |
| Validasi body dan kepemilikan data | `server/src/main.rs`, `server/src/store.rs` |

Contoh keputusan:

| Deskripsi | Hasil |
| --- | --- |
| `2 liter, kedaluwarsa 12 Desember 2026, di kulkas` | 2 liter · Makanan · Kulkas · 2026-12-12 |
| `dua puluh kg, simpan di gudang` | 20 kg · Gudang |
| `garansi sampai 12/12/2028` | Garansi 2028-12-12, bukan kedaluwarsa |
| `12/12/2027` tanpa konteks | Belum dikonfirmasi |
| `kedaluwarsa Desember 2026` | Belum dikonfirmasi (hari tidak diketahui) |
| `best before 12–15 Desember 2026` | 2026-12-15 + catatan rentang |
| `Susu di kulkas` | Tanpa tanggal, tanpa peringatan palsu |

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

Mode pengembangan tanpa Supabase:

```env
OPTIMUS_STORE=file
```

Mode produksi:

```env
OPTIMUS_STORE=supabase
SUPABASE_URL=https://xxxx.supabase.co
SUPABASE_ANON_KEY=...
```

Jalankan `server/supabase/schema.sql` sekali di SQL Editor Supabase, atau:

```bash
node tools/supabase-setup.mjs --env .env.local
```

> **Kunci service-role tidak diperlukan.** Server memakai anon key ditambah
> token akses pengguna. RLS adalah batas keamanan sebenarnya. Jangan pernah
> menaruh service-role key di frontend.

### 3. Build dan jalankan

```bash
bash tools/build-engine.sh
cargo run -p optimus-server
```

Buka `http://localhost:8080`.

Server hanya menyajikan `index.html` dan folder `assets/`. Berkas `.env`,
sumber server, dan SQL tidak dapat diunduh lewat HTTP.

### 4. Menjaga server tetap hidup

`cargo run` ikut mati begitu terminal ditutup, dan mesin yang restart akan
menghapus semuanya. Tanpa systemd maupun cron, pakai watchdog mandiri:

```bash
bash tools/keep-alive.sh          # nyalakan watchdog + server
bash tools/keep-alive.sh status   # cek kesehatan
bash tools/keep-alive.sh stop     # hentikan keduanya
```

Watchdog berjalan di sesi terminalnya sendiri (tahan terminal ditutup),
memeriksa `/api/health` tiap 5 detik, dan memulai ulang server begitu berhenti
menjawab — termasuk setelah `kill -9` atau reboot. `.bashrc` juga menyalakannya
otomatis saat sesi baru dibuka. Log ada di `logs/server.log` dan
`logs/watchdog.log`.

### 5. Link publik (tanpa akun)

Vercel/Netlify tidak bisa: aplikasi ini butuh binary Rust yang menyajikan
`/api/*`, bukan file statis. Untuk membuka dari HP/laptop lain tanpa akun
deploy, pakai terowongan Cloudflare:

```bash
bash tools/tunnel.sh          # nyalakan, cetak URL publik
bash tools/tunnel.sh status   # URL + uji apakah benar-benar menjawab
bash tools/tunnel.sh stop
```

URL terbaru selalu ada di `logs/tunnel-url.txt`. Quick tunnel **mengganti
hostname tiap restart**, jadi ambil ulang URL dari file itu setelah reboot.
`.bashrc` menyalakannya bersama watchdog server.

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
| `OPTIMUS_RISK_DAYS` | `7` | Jendela "segera kedaluwarsa" |

`auto` memakai Supabase bila kedua nilai Supabase tersedia. Tidak ada variabel
AI, model, atau API key.

---

## Endpoint API

| Metode | Path | Keterangan |
| --- | --- | --- |
| `GET` | `/api/health` | Status server |
| `GET` | `/api/config` | Konfigurasi publik tanpa rahasia |
| `POST` | `/api/auth/login` | Login nama pengguna + 5 angka |
| `POST` | `/api/auth/signup` | Daftar akun, langsung jadi sesi |
| `POST` | `/api/auth/refresh` | Perbarui token akses |
| `GET` | `/api/auth/me` | Verifikasi token dan ambil pengguna |
| `GET` | `/api/items` | Daftar seluruh inventaris (butuh sesi) |
| `POST` | `/api/items` | Analisis + simpan barang |
| `PATCH` | `/api/items/{id}` | Analisis ulang + perbarui |
| `DELETE` | `/api/items/{id}` | Hapus barang |
| `POST` | `/api/preview` | Analisis deterministik untuk pratinjau |

---

## Deploy

### Vercel (tanpa biner Rust)

Vercel tidak bisa menjalankan biner Rust, jadi repo ini membawa jalur kedua
yang identik: fungsi Node di `api/` yang memanggil mesin Rust yang sama lewat
WebAssembly, lalu menyimpan ke Supabase. Kontrak API-nya persis sama dengan
server Rust — rangkaian uji yang sama lulus di keduanya.

**1. Buat project Supabase (gratis, sekali saja):**

1. Buka [supabase.com](https://supabase.com) → **New project**.
2. Catat **Project URL** dan **anon public key** di *Project Settings → API*.
3. Buka **SQL Editor**, tempel seluruh isi `server/supabase/schema-open.sql`
   (inventaris bersama + akun username, dimulai kosong), lalu **Run**.

**2. Isi variabel lingkungan di Vercel:**

*Project → Settings → Environment Variables* → tambahkan dua entri:

```
SUPABASE_URL       https://<ref>.supabase.co
SUPABASE_ANON_KEY  <anon public key>
```

Berlaku untuk *Production*, *Preview*, dan *Development*. Kunci anon tidak
pernah masuk ke bundel peramban: hanya fungsi `api/` yang membacanya.

**3. Deploy.** Import repo ini ke Vercel (Framework: *Other*, Output Directory:
`.`), atau hubungkan GitHub lalu push. Yang dibutuhkan hanya `index.html`,
`assets/`, `api/`, `lib/`, dan `404.html` — `.vercelignore` membuang sumber
Rust, SQL, data, dan log agar tidak ikut terpublikasi.

**4. Periksa:**

```bash
curl https://<domain>.vercel.app/api/health
# {"ok":true,"storage":"supabase","auth":"username","engine":"rust",...}
```

Kalau `storage` bernilai `unconfigured`, variabel lingkungan belum terisi atau
deployment belum di-*redeploy*.

Uji jalur Vercel secara lokal sebelum push:

```bash
node tools/vercel-dev.mjs --port 8138        # statis + api/ + Supabase palsu
UI_TEST_BACKEND=vercel node tools/ui-test.mjs # 87 pemeriksaan yang sama
```

### Server Rust sendiri

Produksi berbasis biner memerlukan server Rust (bukan hanya hosting statis)
karena API dan Supabase diakses dari server.

**Render (paling cepat):**

1. Import repo ini di Render → **New → Blueprint**, pilih `render.yaml`.
2. Isi secret di dashboard: `SUPABASE_URL`, `SUPABASE_ANON_KEY`.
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
hanya dipakai skrip ini; server produksi tidak membutuhkannya.

---

## Pengujian

```bash
# Logika Rust (engine + server)
cargo test --workspace

# Artefak WebAssembly yang benar-benar dikirim ke peramban
node tools/engine-selftest.mjs

# End-to-end browser: server sungguhan, penyimpanan sementara, Chrome headless
node tools/ui-test.mjs

# Jalur Vercel yang sama: statis + fungsi api/ + Supabase palsu
UI_TEST_BACKEND=vercel node tools/ui-test.mjs
```

Status verifikasi saat ini:

- `cargo test --workspace`: **112 tes lulus** (106 engine, 6 server).
- `node tools/engine-selftest.mjs`: **88 pemeriksaan lulus**.
- `node tools/ui-test.mjs`: **87 pemeriksaan lulus** dalam 29 skenario, lulus
  untuk **kedua backend** (server Rust dan fungsi Vercel).
- Uji browser mencakup 360px dan 1440px, pencarian, filter, ubah, hapus,
  persistensi, XSS, validasi API, tanggal ambigu, bulan-tahun, jumlah rapat
  dan desimal, layar muat yang tidak menggantung, serta batas keamanan
  berkas server.

---

## Struktur repositori

```
engine/              Mesin deterministik Rust → WASM
  src/date.rs
  src/text.rs
  src/inventory/
    extract.rs
    lexicon.rs
    normalize.rs
    status.rs
    types.rs
server/              Server Axum + Supabase
  src/auth.rs
  src/config.rs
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
  keep-alive.sh
  tunnel.sh
  engine-selftest.mjs
  ui-test.mjs
  supabase-setup.mjs
Dockerfile
render.yaml
```

---

## Batasan yang jujur

- Integrasi Supabase **belum diverifikasi dengan kredensial nyata**. Kode jalur
  tersebut lengkap dan tervalidasi secara lokal, tetapi harus dicoba dengan
  proyek Supabase Anda sebelum produksi.
- Ekstraksi deterministik bekerja dari leksikon dan pola yang eksplisit. Format
  tanggal atau istilah yang sangat tidak umum akan dibiarkan ambigu, bukan
  ditebak. Leksikon bisa diperluas di `engine/src/inventory/lexicon.rs`.
- Tanggal relatif memakai perkiraan 30 hari per bulan dan 365 hari per tahun;
  perkiraan tersebut selalu diberi catatan.
- Mode `file` hanya untuk pengembangan; gunakan Supabase untuk multi-pengguna
  dan produksi.
- Server belum menangani unggah gambar, barcode, atau notifikasi push.

---

<div align="center"><sub>Trust The Procces</sub></div>
