-- AI Analyst — "Ask" module storage: provider keys, settings, shared chats,
-- weekly briefs, usage log and the tool-result cache.
--
-- RUN IN: the Pro "peckers" Supabase project (the VM Analytics database,
-- NEXT_PUBLIC_VM_SUPABASE_URL). NEVER in the PMS project — PMS stays untouched.
--
-- Idempotent: safe to re-run.
--
-- After running, expose the schema to the Data API so the server can reach it:
--   Supabase dashboard → Project Settings → Data API → Exposed schemas → add "analyst".
-- Only service_role is granted anything below, so exposing it does not let the
-- anon key (which is public) read or write these tables.

create schema if not exists analyst;

revoke all on schema analyst from public, anon, authenticated;
grant usage on schema analyst to service_role;

-- One row of module settings. id is pinned to 1.
create table if not exists analyst.settings (
  id                   smallint primary key default 1 check (id = 1),
  active_provider      text check (active_provider in ('anthropic', 'openai', 'gemini')),
  business_brief       text not null default '',
  daily_cost_cap_usd   numeric(10, 2) default 10.00 check (daily_cost_cap_usd is null or daily_cost_cap_usd >= 0),
  daily_token_cap      integer check (daily_token_cap is null or daily_token_cap >= 0),
  per_admin_hourly_cap integer not null default 30 check (per_admin_hourly_cap between 1 and 1000),
  updated_at           timestamptz not null default now(),
  updated_by           text
);
insert into analyst.settings (id) values (1) on conflict (id) do nothing;

-- One row per provider. The key is AES-256-GCM ciphertext (key in
-- ANALYST_KEY_ENCRYPTION_KEY on the server); only its last 4 characters are
-- kept in clear, for the masked display.
create table if not exists analyst.providers (
  provider        text primary key check (provider in ('anthropic', 'openai', 'gemini')),
  api_key_enc     text,
  api_key_last4   text,
  model           text not null,
  updated_at      timestamptz not null default now(),
  updated_by      text,
  last_tested_at  timestamptz,
  last_test_ok    boolean,
  last_test_error text
);

-- Shared history: every admin sees every conversation. lock_* guards against
-- two sends into the same conversation at once; a lock older than the route's
-- maxDuration is treated as abandoned.
create table if not exists analyst.conversations (
  id               uuid primary key default gen_random_uuid(),
  title            text not null,
  created_by_email text not null,
  created_by_name  text,
  created_at       timestamptz not null default now(),
  last_message_at  timestamptz not null default now(),
  lock_token       uuid,
  locked_at        timestamptz,
  locked_by        text
);
create index if not exists conversations_last_message_idx on analyst.conversations (last_message_at desc);

create table if not exists analyst.messages (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references analyst.conversations(id) on delete cascade,
  seq             integer not null,
  role            text not null check (role in ('user', 'assistant')),
  content         text not null default '',
  status          text not null default 'complete'
                  check (status in ('streaming', 'complete', 'stopped', 'error', 'superseded')),
  error           text,
  author_email    text not null,
  author_name     text,
  provider        text,
  model           text,
  tools_used      jsonb not null default '[]'::jsonb,
  created_at      timestamptz not null default now(),
  finished_at     timestamptz,
  unique (conversation_id, seq)
);
create index if not exists messages_conversation_idx on analyst.messages (conversation_id, seq);

-- Weekly briefs, generated on demand and kept so other admins can read them
-- without another AI call. At most one may be generating per week at a time.
create table if not exists analyst.briefs (
  id               uuid primary key default gen_random_uuid(),
  week_start       date not null,
  status           text not null default 'generating'
                   check (status in ('generating', 'complete', 'error', 'stopped')),
  content          text not null default '',
  error            text,
  provider         text,
  model            text,
  tools_used       jsonb not null default '[]'::jsonb,
  created_by_email text not null,
  created_by_name  text,
  created_at       timestamptz not null default now(),
  finished_at      timestamptz
);
create index if not exists briefs_created_idx on analyst.briefs (created_at desc);
create unique index if not exists briefs_one_generating_per_week
  on analyst.briefs (week_start) where status = 'generating';

-- One row per model answer (chat, brief or key test), for comparing providers
-- and enforcing the rate and daily caps. Never holds a key or a prompt.
create table if not exists analyst.usage_log (
  id                  bigint generated always as identity primary key,
  created_at          timestamptz not null default now(),
  admin_email         text not null,
  kind                text not null check (kind in ('chat', 'brief', 'test')),
  conversation_id     uuid references analyst.conversations(id) on delete set null,
  message_id          uuid references analyst.messages(id) on delete set null,
  brief_id            uuid references analyst.briefs(id) on delete set null,
  provider            text not null,
  model               text not null,
  input_tokens        integer not null default 0,
  cached_input_tokens integer not null default 0,
  cache_write_tokens  integer not null default 0,
  output_tokens       integer not null default 0,
  tool_calls          integer not null default 0,
  tool_names          text[] not null default '{}',
  rounds              integer not null default 0,
  latency_ms          integer,
  est_cost_usd        numeric(12, 6),
  status              text not null,
  error               text
);
create index if not exists usage_log_created_idx on analyst.usage_log (created_at desc);
create index if not exists usage_log_admin_idx on analyst.usage_log (admin_email, created_at desc);

-- Short-lived cache of tool results, keyed by a hash of tool + input. Shared by
-- every serverless instance; expired rows are swept opportunistically.
create table if not exists analyst.tool_cache (
  cache_key  text primary key,
  tool       text not null,
  result     jsonb not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists tool_cache_expires_idx on analyst.tool_cache (expires_at);

alter table analyst.settings      enable row level security;
alter table analyst.providers     enable row level security;
alter table analyst.conversations enable row level security;
alter table analyst.messages      enable row level security;
alter table analyst.briefs        enable row level security;
alter table analyst.usage_log     enable row level security;
alter table analyst.tool_cache    enable row level security;

revoke all on all tables in schema analyst from public, anon, authenticated;
grant select, insert, update, delete on all tables in schema analyst to service_role;
revoke all on all sequences in schema analyst from public, anon, authenticated;
grant usage, select on all sequences in schema analyst to service_role;

alter default privileges in schema analyst
  revoke all on tables from public, anon, authenticated;
alter default privileges in schema analyst
  grant select, insert, update, delete on tables to service_role;
alter default privileges in schema analyst
  grant usage, select on sequences to service_role;
