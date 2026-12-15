-- OPTIMUS skema untuk Vercel: inventaris bersama + login username sederhana.
--
-- Dari skema terbuka sebelumnya, revisi ini menambahkan:
--   * app_users / app_sessions — akun username + kata sandi tepat 5 angka,
--     hash = sha256(salt:password), sesi berlaku 30 hari
--   * kolom added_by pada inventory_items — nama pengguna yang menambah barang
--   * inventaris tetap UNIVERSAL: RLS anon boleh baca/tulis semua baris,
--     jadi setiap akun melihat koleksi yang sama
--   * kunci anon hanya disimpan di server Vercel (env), bukan di bundel
--
-- Jalankan sekali di Supabase SQL Editor. Semua perintah idempoten
-- (aman dijalankan ulang untuk memperbarui instalasi lama).

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Inventaris (kolom baru: added_by)
-- ---------------------------------------------------------------------------

create table if not exists public.inventory_items (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  description text not null default '' check (char_length(description) <= 4000),
  extracted_metadata jsonb not null default '{}'::jsonb,
  expiration_date date,
  added_by text,
  estimated_value numeric,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.inventory_items add column if not exists added_by text;
-- Nilai taksiran barang ( Rupiah ), opsional — untuk menghitung kerugian UMKM.
alter table public.inventory_items add column if not exists estimated_value numeric;

create index if not exists inventory_items_created_idx
  on public.inventory_items (created_at desc);

create index if not exists inventory_items_expiration_idx
  on public.inventory_items (expiration_date);

-- ---------------------------------------------------------------------------
-- Akun dan sesi
-- ---------------------------------------------------------------------------

create table if not exists public.app_users (
  id uuid primary key default gen_random_uuid(),
  username text not null unique
    check (username ~ '^[A-Za-z0-9_-]{3,24}$'),
  password_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.app_sessions (
  token text primary key,
  user_id uuid not null references public.app_users(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists app_sessions_user_idx
  on public.app_sessions (user_id);

-- Riwayat inventaris bersama: siapa menambah, mengubah, atau menghapus barang.
-- Terbaca semua akun (inventaris bersama), ditulis server saat aksi terjadi.
create table if not exists public.inventory_events (
  id uuid primary key default gen_random_uuid(),
  item_id text,
  item_name text,
  action text,
  actor text,
  created_at timestamptz not null default now()
);

create index if not exists inventory_events_created_idx
  on public.inventory_events (created_at desc);

-- ---------------------------------------------------------------------------
-- RLS — kunci anon hanya hidup di server, kebijakan tetap jadi batasnya
-- ---------------------------------------------------------------------------

alter table public.inventory_items enable row level security;
alter table public.app_users enable row level security;
alter table public.app_sessions enable row level security;
alter table public.inventory_events enable row level security;

drop policy if exists "inventory_open_read" on public.inventory_items;
create policy "inventory_open_read"
  on public.inventory_items for select
  to anon
  using (true);

drop policy if exists "inventory_open_write" on public.inventory_items;
create policy "inventory_open_write"
  on public.inventory_items for insert
  to anon
  with check (true);

drop policy if exists "inventory_open_update" on public.inventory_items;
create policy "inventory_open_update"
  on public.inventory_items for update
  to anon
  using (true)
  with check (true);

drop policy if exists "inventory_open_delete" on public.inventory_items;
create policy "inventory_open_delete"
  on public.inventory_items for delete
  to anon
  using (true);

drop policy if exists "users_open_read" on public.app_users;
create policy "users_open_read"
  on public.app_users for select
  to anon
  using (true);

drop policy if exists "users_open_insert" on public.app_users;
create policy "users_open_insert"
  on public.app_users for insert
  to anon
  with check (true);

drop policy if exists "sessions_open_read" on public.app_sessions;
create policy "sessions_open_read"
  on public.app_sessions for select
  to anon
  using (true);

drop policy if exists "sessions_open_insert" on public.app_sessions;
create policy "sessions_open_insert"
  on public.app_sessions for insert
  to anon
  with check (true);

-- Logout server-side: baris sesi yang dipakai harus bisa dihapus.
drop policy if exists "sessions_open_delete" on public.app_sessions;
create policy "sessions_open_delete"
  on public.app_sessions for delete
  to anon
  using (true);

-- Riwayat inventaris: dibaca semua akun, ditulis server.
drop policy if exists "events_open_read" on public.inventory_events;
create policy "events_open_read"
  on public.inventory_events for select
  to anon
  using (true);

drop policy if exists "events_open_insert" on public.inventory_events;
create policy "events_open_insert"
  on public.inventory_events for insert
  to anon
  with check (true);

grant select, insert, update, delete on public.inventory_items to anon;
grant select, insert on public.app_users to anon;
grant select, insert, delete on public.app_sessions to anon;
grant select, insert on public.inventory_events to anon;
