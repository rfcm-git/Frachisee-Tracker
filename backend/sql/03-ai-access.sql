-- Franchisee Tracker: AI access (API keys for Claude / a local AI, and the log of every change an AI makes).
-- Run once in Supabase (SQL Editor → New query → paste → Run), after 01-accounts.sql. Safe to run again.
-- Doesn't change any existing data. It adds two tables, and an updated_at stamp on changes to the business tables (below).

-- One row per AI connection. The key itself is never stored: only its SHA-256 fingerprint and its first characters.
create table if not exists public.api_keys (
  id            bigint generated always as identity primary key,
  name          text        not null,                                   -- e.g. "Claude", "Local AI"
  key_prefix    text        not null,                                   -- first characters, to recognise the key
  key_hash      text        not null,                                   -- sha256 of the full key
  access        text        not null default 'read' check (access in ('read', 'write', 'full')),
  active        boolean     not null default true,
  expires_at    timestamptz,
  created_by    bigint      references public.app_users (id) on delete set null,
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz,
  updated_at    timestamptz not null default now()
);

create unique index if not exists api_keys_hash_unique on public.api_keys (key_hash);

-- Every change made through the AI API, with the rows before and after (for the activity list and Undo).
-- The website polls this table (through the backend) to refresh changed records and show a notification.
create table if not exists public.api_changes (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  op_id       text        not null,                 -- one AI request; Undo reverts all its changes together
  key_id      bigint      references public.api_keys (id) on delete set null,
  actor       text        not null default '',      -- "AI · Claude", or "Undo by admin"
  action      text        not null check (action in ('insert', 'update', 'delete')),
  table_name  text        not null,
  row_ids     jsonb       not null default '[]',
  summary     text        not null default '',
  before      jsonb,                                -- rows as they were (update, delete)
  after       jsonb,                                -- rows as saved (insert, update)
  undone_at   timestamptz,
  undone_by   text
);

create index if not exists api_changes_op_idx on public.api_changes (op_id);

-- Stamp updated_at on every change that doesn't set it itself (some website edits don't), so the AI's
-- "someone changed it since you read it" check and Undo always notice a teammate's edit.
-- A change that sets updated_at itself (website saves, backup restore) keeps its own value.
create or replace function public.ft_touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.updated_at is not distinct from old.updated_at then
    new.updated_at := now();
  end if;
  return new;
end $$;

revoke all on function public.ft_touch_updated_at() from public, anon, authenticated;

do $$
declare
  t text;
begin
  foreach t in array array['franchisees', 'stores', 'staff', 'issues', 'onboarding', 'call_logs', 'walmart'] loop
    if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = t and column_name = 'updated_at') then
      execute format('drop trigger if exists ft_touch_updated_at on public.%I', t);
      execute format('create trigger ft_touch_updated_at before update on public.%I for each row execute function public.ft_touch_updated_at()', t);
    end if;
  end loop;
end $$;

-- Only the backend (secret key) may read or change these tables.
alter table public.api_keys enable row level security;
alter table public.api_changes enable row level security;
revoke all on table public.api_keys from anon, authenticated;
revoke all on table public.api_changes from anon, authenticated;
