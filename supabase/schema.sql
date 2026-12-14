-- mimoo print studio — database setup.
-- Run this once in your Supabase project: Dashboard → SQL Editor → New query → paste → Run.
-- Then add your email to `members` (last lines) so you can sign in.

-- Who may use the app. Only emails listed here can read or change anything.
create table if not exists public.members (
  email text primary key,
  added_at timestamptz not null default now()
);

create or replace function public.is_member() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.members where lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')));
$$;

-- Everything you type in the app: spools, parts, product costs, print jobs, printer log,
-- maintenance, settings and Avara settlements. One row per item, grouped by `coll`.
create table if not exists public.docs (
  coll text not null,
  id text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (coll, id)
);

-- Copied in by the mimoo-sync function: Shopify orders that contain mimoo items,
-- mimoo products, and the Shipmozo status and charge of each order.
create table if not exists public.orders (
  id text primary key,          -- Shopify order id (number part)
  name text not null,           -- e.g. #11294
  created_at timestamptz not null,
  data jsonb not null,
  synced_at timestamptz not null default now()
);
create table if not exists public.products (
  id text primary key,
  data jsonb not null,
  synced_at timestamptz not null default now()
);
create table if not exists public.shipments (
  ref text primary key,         -- Shopify order name, e.g. #11294
  status text,
  awb text,
  charge numeric,               -- what Shipmozo charged for this parcel, when its API says
  data jsonb,                   -- Shipmozo's full answer, kept for checking
  synced_at timestamptz not null default now()
);
create table if not exists public.sync_runs (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  ok boolean not null,
  note text
);

alter table public.members   enable row level security;
alter table public.docs      enable row level security;
alter table public.orders    enable row level security;
alter table public.products  enable row level security;
alter table public.shipments enable row level security;
alter table public.sync_runs enable row level security;

drop policy if exists "members read members" on public.members;
create policy "members read members" on public.members for select to authenticated using (public.is_member());

drop policy if exists "members use docs" on public.docs;
create policy "members use docs" on public.docs for all to authenticated using (public.is_member()) with check (public.is_member());

drop policy if exists "members read orders" on public.orders;
create policy "members read orders" on public.orders for select to authenticated using (public.is_member());
drop policy if exists "members read products" on public.products;
create policy "members read products" on public.products for select to authenticated using (public.is_member());
drop policy if exists "members read shipments" on public.shipments;
create policy "members read shipments" on public.shipments for select to authenticated using (public.is_member());
drop policy if exists "members read sync" on public.sync_runs;
create policy "members read sync" on public.sync_runs for select to authenticated using (public.is_member());

-- Let the app (signed-in members) and the sync function reach these tables.
-- The policies above still decide who sees what.
grant usage on schema public to anon, authenticated, service_role;
grant select, insert, update, delete on public.docs to authenticated;
grant select on public.members, public.orders, public.products, public.shipments, public.sync_runs to authenticated;
grant all on public.members, public.docs, public.orders, public.products, public.shipments, public.sync_runs to service_role;
grant usage, select on all sequences in schema public to service_role;
grant execute on function public.is_member() to authenticated;

-- Live updates between your phone and laptop.
do $$ begin
  alter publication supabase_realtime add table public.docs;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.orders;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.shipments;
exception when duplicate_object then null; end $$;

-- What the claude.ai version of the app had saved.
insert into public.docs (coll, id, data) values
  ('settings', 'main', '{"baseH":0,"daily":20,"filKg":1200,"kwh":8,"lowG":150,"mult":5,"pack":0,"photoCost":3,"boxCost":5,"ship":70,"since":"2026-12-01","watts":120,"shopPct":2,"rzpPct":2,"gst":18}'),
  ('parts', 'magnets', '{"name":"magnets","qty":0,"unitCost":3,"lowAt":50}'),
  ('maint', 'plate',  '{"name":"wash build plate (dish soap)","every":30,"last":0}'),
  ('maint', 'rods',   '{"name":"clean & lube carbon rods","every":200,"last":0}'),
  ('maint', 'nozzle', '{"name":"check nozzle & hotend wear","every":300,"last":0}'),
  ('maint', 'belts',  '{"name":"check belt tension","every":300,"last":0}')
on conflict (coll, id) do nothing;

-- ▼ Put your own email here (the one you'll sign in with), then run.
insert into public.members (email) values ('you@example.com') on conflict do nothing;
