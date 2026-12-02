-- AI Analyst / Track A — Xero connection storage.
--
-- RUN IN: the Pro "peckers" Supabase project (the VM Analytics database,
-- NEXT_PUBLIC_VM_SUPABASE_URL). NEVER in the PMS project — PMS stays untouched.
--
-- Idempotent: safe to re-run.
--
-- After running, expose the schema to the Data API so the server can reach it:
--   Supabase dashboard → Project Settings → Data API → Exposed schemas → add "integrations".
-- Only service_role is granted anything below, so exposing it does not let the
-- anon key (which is public) read or write these tables.

create schema if not exists integrations;

revoke all on schema integrations from public, anon, authenticated;
grant usage on schema integrations to service_role;

-- One-time links an admin sends the Xero owner. Only a hash of the token is
-- stored, so a leaked database row cannot be replayed as a link.
create table if not exists integrations.xero_connect_links (
  id               uuid primary key default gen_random_uuid(),
  token_hash       text not null unique,
  created_by       text not null,
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null,
  oauth_state      text unique,
  state_issued_at  timestamptz,
  used_at          timestamptz,
  revoked_at       timestamptz
);

-- The single live Xero grant for the business. Tokens are AES-256-GCM
-- ciphertext (key in XERO_TOKEN_KEY on the server), never plaintext.
-- id is pinned to 1: reconnecting replaces the grant rather than adding one.
create table if not exists integrations.xero_connection (
  id                 smallint primary key default 1 check (id = 1),
  tenants            jsonb not null default '[]'::jsonb,
  scopes             text not null,
  access_token_enc   text not null,
  refresh_token_enc  text not null,
  access_expires_at  timestamptz not null,
  connected_at       timestamptz not null default now(),
  connected_via_link uuid references integrations.xero_connect_links(id) on delete set null,
  refreshed_at       timestamptz,
  last_checked_at    timestamptz,
  last_error         text,
  updated_at         timestamptz not null default now()
);

alter table integrations.xero_connect_links enable row level security;
alter table integrations.xero_connection    enable row level security;

revoke all on all tables in schema integrations from public, anon, authenticated;
grant select, insert, update, delete on all tables in schema integrations to service_role;

alter default privileges in schema integrations
  revoke all on tables from public, anon, authenticated;
alter default privileges in schema integrations
  grant select, insert, update, delete on tables to service_role;
