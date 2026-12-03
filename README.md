# OPTIMUS

**Sistem optimasi belanja & pangan rumah tangga** untuk rumah tangga Indonesia.

OPTIMUS membantu menjawab tiga pertanyaan praktis setiap minggu:

1. **Berapa yang harus saya belanjakan** agar semua bahan tercukupi?
2. **Bahan mana yang harus dipakai lebih dulu** agar tidak kedaluwarsa terbuang?
3. **Berapa yang bisa saya hemat** tanpa mengorbankan cakupan kebutuhan?

Semua perhitungan dijalankan oleh mesin Rust yang dikompilasi ke WebAssembly
dan berjalan **sepenuhnya di peramban Anda**. Tidak ada data yang dikirim ke
server mana pun, karena tidak ada server.

---

## Alur tercepat

Tiga langkah di halaman **Mulai**:

1. **Isi data rumah** — jumlah orang, periode, dan uang belanja.
2. **Catat bahan** — opsional; boleh dilewati.
3. **Hitung** — satu tombol untuk rencana belanja, menu, dan perkiraan sampah.

Setelah itu cukup baca **Hasil terakhir**, lalu catat belanja/sampah nyata.
Semua fitur lain (perencana, skenario, riwayat, laporan, pengaturan) tetap ada
di menu **Lainnya** — tidak ada yang dihilangkan.

Panduan singkat tujuh langkah bisa diputar ulang dari tombol **Panduan** di
halaman Mulai atau ikon bantuan di header. Panduan menyorot kontrol yang
dimaksud dan berpindah sendiri tanpa menggulir halaman; bisa dijeda, dilewati,
atau diulang kapan saja.

---

## Prinsip

OPTIMUS adalah sistem **constraint-based**, bukan generator resep. Ia tidak
menciptakan masakan, angka, harga atau tanggal — ia menghitung dari data yang
Anda berikan.

| Prinsip | Implementasi |
| --- | --- |
| Tidak pernah menebak tanggal kedaluwarsa | Tanpa `expires_on`, bahan berlabel **"tanpa tanggal"** dan tidak pernah dihitung sebagai sampah. Perkiraan masa simpan (`usable_days`) selalu ditandai sebagai perkiraan. |
| Harga transparan | Harga berasal dari input Anda atau dari **dataset contoh yang jelas berlabel dan bisa diedit** — bukan harga pasar langsung. Tidak ada klaim harga real-time. |
| Tidak ada statistik karangan | Setiap angka berasal dari mesin Rust atau dari catatan yang Anda masukkan. Tidak ada angka demo yang dipaksakan. |
| Status yang jujur | `Optimal` hanya muncul bila algoritma **membuktikannya**. Hasil heuristik ditandai **`Layak`**. Tidak layak → alasan dijelaskan, bukan solusi karangan. |
| Tanpa klaim gizi | Dataset masakan hanya menyebut bahan dan jumlah per porsi. Tidak ada klaim gizi, kesehatan atau kesesuaian medis. |
| Privasi | Semua data disimpan di IndexedDB peramban Anda. Ekspor/impor manual tersedia. |

---

## Cara kerja

```
Profil rumah tangga
        ↓
Inventori (stok + tanggal kedaluwarsa yang Anda tahu)
        ↓
Anggaran belanja + daftar harga
        ↓
Rencana konsumsi (7 hari, otomatis atau buatan sendiri)
        ↓
   ┌────┴─────────────────────────────┐
   │  MESIN RUST → WebAssembly        │
   │  1. Perencana: greedy + local    │
   │     search terbatas             │
   │  2. Alokasi stok: FEFO           │
   │     (First Expired, First Out)   │
   │  3. Belanja: program linier      │
   │     (simplex dua fase)           │
   └────┬─────────────────────────────┘
        ↓
Rencana · Biaya · Sisa anggaran · Perkiraan sampah
        ↓
Penyesuaian & pembandingan skenario
        ↓
Catatan aktualitas (belanja & sampah nyata)
```

**Mengapa FEFO?** Untuk satu rencana yang tetap, mengalokasikan stok dengan
urutan *kedaluwarsa lebih dulu* meminimalkan pemborosan. Klaim ini diuji
dengan membandingkan FEFO terhadap **brute force** pada ratusan instans kecil
(`fefo_minimises_spoilage_against_brute_force` dalam suite tes).

**Mengapa program linier?** Defisit tiap bahan dibiayai di bawah batas
anggaran dengan objective
`min Σ harga·beli + Σ penalti·tak-tercukupi`, sehingga bahan yang menjadi
dependensi banyak masakan didanai lebih dulu saat anggaran ketat.

---

## Menjalankan

OPTIMUS adalah situs statis. Sajikan lewat HTTP (bukan `file://`) agar
peramban boleh memuat modul WebAssembly.

```bash
# Dari direktori repositori:
python3 -m http.server 8080
# atau
npx serve .
```

Buka `http://localhost:8080`.

> Mengapa HTTP? Peramban menolak `fetch` modul WebAssembly dari skema
> `file:`. Jika Anda membuka `index.html` langsung dari disk, OPTIMUS akan
> menampilkan pesan yang menjelaskan hal ini beserta tombol coba lagi.

### Prasyarat pengembangan

- Rust toolchain dengan target `wasm32-unknown-unknown`
- `wasm-bindgen-cli` **versi yang persis sama** dengan pin crate
  (`=0.2.130`) — cek dengan `wasm-bindgen --version`
- Node.js 20+ untuk alat uji

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked

# Bangun ulang mesin:
./tools/build-engine.sh            # release
./tools/build-engine.sh debug      # untuk debug
```

---

## Pengujian

Tiga lapisan pengujian, semuanya berjalan lokal:

```bash
# 1. Logika mesin (nativ, ~70 tes)
cd engine && cargo test

# 2. Artefak WASM yang benar-benar dikirim (122 asersi)
node tools/engine-selftest.mjs

# 3. Alur pengguna di Chrome sungguhan (puppeteer)
node tools/ui-test.mjs
node tools/ui-test.mjs --grep "inventori"     # saringan
node tools/ui-test.mjs --headed               # lihat langsung
```

Cakupan pengujian:

- **Matematika inventori** — nilai stok, defisit, stok minimum, satuan bulat.
- **Prioritas kedaluwarsa** — FEFO terhadap brute force; lot kedaluwarsa tidak
  pernah dialokasikan melewati tanggalnya; lot tanpa tanggal tidak pernah
  dihitung sampah.
- **Biaya belanja** — jumlah baris selalu sama dengan total; qty × harga =
  total; pembelian tidak pernah melebihi defisit.
- **Batas anggaran** — diuji pada 0, kecil, pas, dan sangat besar.
- **Alokasi konsumsi** — rencana mengisi seluruh slot periode; menu buatan
  pengguna dipakai apa adanya dan ditandai `manual`.
- **Kasus tidak layak** — semua bahan dipantang, dataset kosong.
- **Kebenaran optimasi** — LP relaxation bound tidak pernah melampaui
  objektif akhir; `Optimal` tidak pernah diberikan pada heuristik.
- **Integrasi Rust–WASM** — `engine_info`, `engine_schema`, payload rusak
  menjadi envelope `invalid`, bukan panic.
- **Persistensi** — data bertahan setelah muat ulang; ekspor/impor roundtrip.
- **Masukan batas/tidak valid** — ukuran 0, periode 0 dan 365, kuantitas
  negatif, tanggal rusak, hari di luar periode, porsi 0.
- **Alur ponsel** — 360px tanpa meluber, menu burger, tombol kembali.

---

## Struktur

```
index.html                  Shell aplikasi
assets/
  css/app.css               Sistem desain (palet tetap, terang saja)
  js/
    main.js                 Bootstrap: mesin, sesi, rute, navigasi
    core/
      wasm.js               Pemuat WebAssembly + penanganan kegagalan
      storage.js            Akses IndexedDB
      session.js            Sesi rumah tangga (satu sumber kebenaran)
      engine.js             Pembungkus pemanggilan solver
      router.js  events.js  format.js
    ui/
      dom.js                Helper hyperscript
      components.js         Komponen tampilan bersama
      charts.js             Grafik SVG yang dapat diakses
      icons.js  overlay.js
    data/dataset.js         Dataset contoh transparan (bisa diedit)
    modules/                Sepuluh modul fitur (A–J)
    onboarding.js           Tur animasi 7 langkah + putar ulang permanen
  wasm/                     Artefak WASM yang dibangun
engine/                     Krate Rust
  src/household/            Pipeline optimasi rumah tangga
  src/solvers/lp.rs         Simplex dua fase
  tests/                    Suite tes native
tools/
  build-engine.sh           Bangun WASM
  engine-selftest.mjs       Uji artefak WASM
  ui-test.mjs               Uji peramban (puppeteer)
docs/MODULE_CONTRACT.md     Kontrak antarmuka modul
```

### Fitur

| | Fitur | Halaman |
| --- | --- | --- |
| A | Profil rumah tangga | `#/profile` |
| B | Inventori pintar | `#/inventory` |
| C | Perencana konsumsi | `#/planner` |
| D | Optimizer anggaran belanja | `#/budget` |
| E | Analisis sampah | `#/waste` |
| F | Skenario pembanding | `#/scenarios` |
| G | Dashboard dampak | `#/dashboard` |
| H | Mesin penjelasan | pada tiap hasil |
| I | Manajemen data (ekspor/impor) | `#/settings` |
| J | Tur 7 langkah + putar ulang | tombol `?` pada bilah atas |

---

## Batasan yang perlu Anda ketahui

Keterbatasan ini disengaja dan ditampilkan di dalam aplikasi, bukan disembunyikan:

- **Perencana menu adalah heuristik.** Ia mengisi seluruh slot dan menghormati
  anggaran, tetapi **bukan** optimum global. Statusnya `Layak`.
- **Pembelian dievaluasi dengan program linier.** Bila seluruh defisit dapat
  dibeli, hasilnya optimum untuk masukan itu. Bila anggaran ketat, keputusan
  pendanaan diambil dari objective penalti — bukan dari seluruh ruang pencarian
  kombinatorial.
- **Perkiraan sampah adalah perkiraan**, dihitung dari rencana dan tanggal yang
  Anda berikan. Angka **nyata** hanya berasal dari yang Anda catat sendiri.
- **Tanpa tanggal, tanpa sampah.** Bahan tanpa tanggal kedaluwarsa tidak pernah
  dihitung sebagai pemborosan — lebih baik tidak tahu daripada mengarang.
- **Tidak ada harga pasar langsung.** Ganti dataset contoh dengan harga beli
  Anda sendiri agar perhitungan sesuai.

---

## Lisensi

MIT — lihat [LICENSE](LICENSE).
