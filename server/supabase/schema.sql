-- OPTIMUS universal inventory schema for Supabase.
-- Run this in Supabase SQL Editor. The server uses the anon key plus the
-- signed-in user's access token, so these RLS policies are the real boundary.

create extension if not exists pgcrypto;

create table if not exists public.inventory_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 120),
  description text not null default '' check (char_length(description) <= 4000),
  extracted_metadata jsonb not null default '{}'::jsonb,
  expiration_date date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists inventory_items_user_created_idx
  on public.inventory_items (user_id, created_at desc);

create index if not exists inventory_items_user_expiration_idx
  on public.inventory_items (user_id, expiration_date);

alter table public.inventory_items enable row level security;

drop policy if exists "inventory_select_own" on public.inventory_items;
create policy "inventory_select_own"
  on public.inventory_items for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "inventory_insert_own" on public.inventory_items;
create policy "inventory_insert_own"
  on public.inventory_items for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "inventory_update_own" on public.inventory_items;
create policy "inventory_update_own"
  on public.inventory_items for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "inventory_delete_own" on public.inventory_items;
create policy "inventory_delete_own"
  on public.inventory_items for delete
  to authenticated
  using (auth.uid() = user_id);

grant select, insert, update, delete on public.inventory_items to authenticated;
