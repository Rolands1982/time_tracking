-- Time Tracking: cloud schema for Supabase (PostgreSQL).
-- Run this once in the Supabase SQL editor of a fresh project. It is idempotent.
--
-- Every row belongs to the signed-in user (user_id = auth.uid()); row level security
-- makes other users' rows invisible. Deletes are soft (deleted_at) so that other
-- devices can learn about them. synced_at is set by the server on every write and is
-- what devices use as their incremental pull cursor; updated_at is the device clock
-- and is used to resolve conflicts (last writer wins).

create extension if not exists pgcrypto;

create or replace function public.set_synced_at()
returns trigger language plpgsql as $$
begin
  new.synced_at := now();
  if new.user_id is null then
    new.user_id := auth.uid();
  end if;
  return new;
end $$;

-- ------------------------------------------------------------------ clients
create table if not exists public.clients (
  id            uuid primary key,
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name          text not null,
  default_rate  numeric(12, 2) not null default 0,
  currency      text not null default 'EUR',
  email         text,
  notes         text,
  archived      boolean not null default false,
  updated_at    timestamptz not null default now(),
  synced_at     timestamptz not null default now(),
  deleted_at    timestamptz
);
-- Columns added after the first release (no-ops on a fresh schema).
alter table public.clients add column if not exists rates jsonb;
alter table public.clients add column if not exists business_name text;
alter table public.clients add column if not exists registration_number text;
alter table public.clients add column if not exists vat_number text;
alter table public.clients add column if not exists vat_applicable boolean;
alter table public.clients add column if not exists address text;
alter table public.clients add column if not exists platform text;
alter table public.clients add column if not exists upwork_client_id text;
create index if not exists clients_user_synced on public.clients (user_id, synced_at);
drop trigger if exists clients_synced_at on public.clients;
create trigger clients_synced_at before insert or update on public.clients
  for each row execute function public.set_synced_at();

-- ------------------------------------------------------------------ projects
create table if not exists public.projects (
  id            uuid primary key,
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  client_id     uuid not null references public.clients (id) on delete cascade,
  name          text not null,
  default_rate  numeric(12, 2),
  archived      boolean not null default false,
  updated_at    timestamptz not null default now(),
  synced_at     timestamptz not null default now(),
  deleted_at    timestamptz
);
alter table public.projects add column if not exists upwork_contract_id text;
alter table public.projects add column if not exists upwork_type text;
create index if not exists projects_user_synced on public.projects (user_id, synced_at);
create index if not exists projects_client on public.projects (client_id);
drop trigger if exists projects_synced_at on public.projects;
create trigger projects_synced_at before insert or update on public.projects
  for each row execute function public.set_synced_at();

-- ------------------------------------------------------------------ entries
create table if not exists public.entries (
  id            uuid primary key,
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  date          date not null,
  start_time    time not null,
  end_time      time not null,
  duration_min  integer not null,
  client_id     uuid not null references public.clients (id) on delete cascade,
  project_id    uuid references public.projects (id) on delete set null,
  hourly_rate   numeric(12, 2) not null default 0,
  amount        numeric(12, 2) not null default 0,
  comments      text not null default '',
  is_billed     boolean not null default false,
  invoice_date  date,
  invoice_ref   text,
  billable      boolean not null default true,
  billed_start_time time,
  billed_end_time   time,
  billed_min    integer,
  category      text,
  source        text not null default 'manual',
  import_key    text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  synced_at     timestamptz not null default now(),
  deleted_at    timestamptz
);
-- Columns added after the first release (no-ops on a fresh schema).
alter table public.entries add column if not exists billed_start_time time;
alter table public.entries add column if not exists billed_end_time time;
alter table public.entries add column if not exists billed_min integer;
-- Money columns (docs/plans/upwork-integration.md): amount is the gross in currency.
alter table public.entries add column if not exists currency text;
alter table public.entries add column if not exists fee_amount numeric(12, 2);
alter table public.entries add column if not exists net_amount numeric(12, 2);
alter table public.entries add column if not exists fx_rate numeric(14, 8);
alter table public.entries add column if not exists net_amount_eur numeric(12, 2);
alter table public.entries add column if not exists settlement text;
alter table public.entries add column if not exists payout_id text;
alter table public.entries add column if not exists external_id text;
alter table public.entries add column if not exists timeless boolean;
alter table public.entries add column if not exists estimated_hours boolean;
create index if not exists entries_user_synced on public.entries (user_id, synced_at);
create index if not exists entries_external on public.entries (user_id, external_id);
create index if not exists entries_user_date on public.entries (user_id, date);
create index if not exists entries_client on public.entries (client_id);
drop trigger if exists entries_synced_at on public.entries;
create trigger entries_synced_at before insert or update on public.entries
  for each row execute function public.set_synced_at();

-- ------------------------------------------------------------------ row level security
alter table public.clients  enable row level security;
alter table public.projects enable row level security;
alter table public.entries  enable row level security;

drop policy if exists "own clients"  on public.clients;
drop policy if exists "own projects" on public.projects;
drop policy if exists "own entries"  on public.entries;

create policy "own clients"  on public.clients  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own projects" on public.projects for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own entries"  on public.entries  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ------------------------------------------------------------------ upwork transactions (raw ledger)
create table if not exists public.upwork_transactions (
  id            uuid primary key,
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  tx_id         text not null,
  date          date not null,
  type          text not null,
  subtype       text not null default '',
  description   text not null default '',
  amount        numeric(12, 2) not null,
  currency      text not null default 'USD',
  client_name   text,
  contract_id   text,
  term_id       text,
  period_from   date,
  period_to     date,
  hours         numeric(10, 4),
  rate          numeric(12, 2),
  fee_base      numeric(12, 2),
  fee_percent   numeric(6, 3),
  eur_amount    numeric(12, 2),
  eur_date      date,
  reversed      boolean,
  updated_at    timestamptz not null default now(),
  synced_at     timestamptz not null default now(),
  deleted_at    timestamptz
);
alter table public.upwork_transactions add column if not exists reversed boolean;
create index if not exists upwork_tx_user_synced on public.upwork_transactions (user_id, synced_at);
create index if not exists upwork_tx_user_date on public.upwork_transactions (user_id, date);
drop trigger if exists upwork_tx_synced_at on public.upwork_transactions;
create trigger upwork_tx_synced_at before insert or update on public.upwork_transactions
  for each row execute function public.set_synced_at();
alter table public.upwork_transactions enable row level security;
drop policy if exists "own upwork transactions" on public.upwork_transactions;
create policy "own upwork transactions" on public.upwork_transactions for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ------------------------------------------------------------------ bank credits
-- EUR the bank received from Upwork, forwarded by the personal finances app on every bank sync
-- (docs/automation/upwork-daily.md). Devices never sync this table: the daily ingest reads it to give
-- payouts their EUR amount. reference = the bank's entry reference, so a credit sent twice is one row.
create table if not exists public.bank_credits (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  booked        date not null,
  amount        numeric(12, 2) not null,
  currency      text not null default 'EUR',
  party         text,
  description   text,
  reference     text not null,
  account       text,
  source        text not null default 'personal-finances',
  created_at    timestamptz not null default now(),
  synced_at     timestamptz not null default now(),
  unique (user_id, reference)
);
create index if not exists bank_credits_user_booked on public.bank_credits (user_id, booked);
drop trigger if exists bank_credits_synced_at on public.bank_credits;
create trigger bank_credits_synced_at before insert or update on public.bank_credits
  for each row execute function public.set_synced_at();
alter table public.bank_credits enable row level security;
drop policy if exists "own bank credits" on public.bank_credits;
create policy "own bank credits" on public.bank_credits for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ------------------------------------------------------------------ employer's report settings
-- The settings of the monthly employer's report (company, employee, salary, the EDS documents already created),
-- one record per account, so every device the owner signs in on has them (src/sync/employerSync.ts). It holds a
-- personal code and a salary: readable and writable only by its owner.
create table if not exists public.employer_settings (
  user_id    uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  data       jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.employer_settings enable row level security;
drop policy if exists "own employer settings" on public.employer_settings;
create policy "own employer settings" on public.employer_settings for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ------------------------------------------------------------------ other income
-- Income that is not billed work (rent, investments, sales, benefits), so the app can show the whole income of a
-- period. Synced like the entries; amounts in EUR.
create table if not exists public.other_income (
  id            uuid primary key,
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  date          date not null,
  category      text not null,
  amount        numeric(12, 2) not null,
  currency      text not null default 'EUR',
  source        text,
  notes         text not null default '',
  source_category text,
  import_key    text,
  type          text,
  amount_override numeric(12, 2),
  excluded      boolean,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  synced_at     timestamptz not null default now(),
  deleted_at    timestamptz
);
-- The personal finances app sends its income records here (category name in source_category, import_key pf:<Id>).
alter table public.other_income add column if not exists source_category text;
-- The owner's own columns: category, counted amount, exclusion. The finance app never writes them in its sync, so
-- they survive it (its --apply-review sets them once from the review workbook).
alter table public.other_income add column if not exists type text;
alter table public.other_income add column if not exists amount_override numeric(12, 2);
alter table public.other_income add column if not exists excluded boolean;
create index if not exists other_income_user_synced on public.other_income (user_id, synced_at);
create index if not exists other_income_user_date on public.other_income (user_id, date);
drop trigger if exists other_income_synced_at on public.other_income;
create trigger other_income_synced_at before insert or update on public.other_income
  for each row execute function public.set_synced_at();
alter table public.other_income enable row level security;
drop policy if exists "own other income" on public.other_income;
create policy "own other income" on public.other_income for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ------------------------------------------------------------------ reporting view (Power BI, SQL)
-- The view is dropped first: "create or replace" cannot insert or reorder columns, and this view grew in
-- the middle. Nothing depends on it (reporting only), so recreating it is free.
drop view if exists public.entries_report;
create view public.entries_report
with (security_invoker = true) as
select e.id,
       e.date,
       e.start_time,
       e.end_time,
       e.duration_min,
       round(e.duration_min / 60.0, 2) as hours,
       e.billed_start_time,
       e.billed_end_time,
       coalesce(e.billed_min, e.duration_min) as billed_min,
       round(coalesce(e.billed_min, e.duration_min) / 60.0, 2) as billed_hours,
       c.name  as client,
       p.name  as project,
       e.category,
       e.hourly_rate,
       e.amount,
       e.comments,
       e.is_billed,
       e.invoice_date,
       e.invoice_ref,
       e.billable,
       e.source,
       to_char(e.date, 'YYYY-MM') as month,
       coalesce(e.currency, c.currency) as currency,
       coalesce(e.fee_amount, 0) as fee_amount,
       coalesce(e.net_amount, e.amount) as net_amount,
       e.fx_rate,
       e.net_amount_eur,
       e.settlement,
       e.external_id,
       e.timeless
from public.entries e
join public.clients c on c.id = e.client_id
left join public.projects p on p.id = e.project_id
where e.deleted_at is null;
