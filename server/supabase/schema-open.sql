-- OPTIMUS skema terbuka untuk Vercel (tanpa login).
--
-- Berbeda dengan schema.sql yang menuntut Supabase Auth, skema ini untuk
-- mode lomba: satu inventaris bersama yang bisa dibuka siapa pun tanpa daftar
-- atau masuk. Karena itu:
--   * tidak ada kolom user_id dan tidak ada referensi ke auth.users
--   * RLS aktif, tapi mengizinkan peran anon membaca dan menulis
--   * kunci anon tetap hanya disimpan di server Vercel (env), bukan di bundel
--
-- Jalankan sekali di Supabase SQL Editor.

create extension if not exists pgcrypto;

create table if not exists public.inventory_items (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  description text not null default '' check (char_length(description) <= 4000),
  extracted_metadata jsonb not null default '{}'::jsonb,
  expiration_date date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists inventory_items_created_idx
  on public.inventory_items (created_at desc);

create index if not exists inventory_items_expiration_idx
  on public.inventory_items (expiration_date);

alter table public.inventory_items enable row level security;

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

grant select, insert, update, delete on public.inventory_items to anon;
