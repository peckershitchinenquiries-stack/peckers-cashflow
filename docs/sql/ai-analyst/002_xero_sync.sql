-- AI Analyst / Track A — Xero data sync tables.
--
-- RUN IN: the Pro "peckers" Supabase project (the VM Analytics database,
-- NEXT_PUBLIC_VM_SUPABASE_URL). NEVER in the PMS project.
--
-- Requires 001_integrations_xero.sql (the schema and its grants).
-- Idempotent: safe to re-run.
--
-- Every table is keyed by tenant_id: there may be one Xero organisation per store.
-- RLS on with no policies; only service_role is granted anything.

-- ── Run log ──────────────────────────────────────────────────────────────────
create table if not exists integrations.xero_sync_runs (
  id              bigint generated always as identity primary key,
  started_at      timestamptz not null default now(),
  finished_at     timestamptz,
  mode            text not null check (mode in ('daily', 'backfill')),
  range_from      date,
  range_to        date,
  parts           text[] not null default '{}',
  -- partial = a backfill that ran out of time; call again from resume_from.
  status          text not null default 'running'
                  check (status in ('running', 'success', 'partial', 'failed')),
  modified_since  timestamptz,
  resume_from     date,
  counts          jsonb not null default '{}'::jsonb,
  error           text
);
create index if not exists xero_sync_runs_started_idx on integrations.xero_sync_runs (started_at desc);
create index if not exists xero_sync_runs_mode_status_idx on integrations.xero_sync_runs (mode, status, started_at desc);

-- ── Reference data ───────────────────────────────────────────────────────────
create table if not exists integrations.xero_accounts (
  tenant_id         text not null,
  account_id        text not null,
  code              text,
  name              text not null,
  type              text,
  class             text,
  status            text,
  tax_type          text,
  reporting_code    text,
  updated_date_utc  timestamptz,
  pulled_at         timestamptz not null default now(),
  primary key (tenant_id, account_id)
);

create table if not exists integrations.xero_tracking_categories (
  tenant_id             text not null,
  tracking_category_id  text not null,
  name                  text not null,
  status                text,
  pulled_at             timestamptz not null default now(),
  primary key (tenant_id, tracking_category_id)
);

create table if not exists integrations.xero_tracking_options (
  tenant_id             text not null,
  tracking_option_id    text not null,
  tracking_category_id  text not null,
  name                  text not null,
  status                text,
  pulled_at             timestamptz not null default now(),
  primary key (tenant_id, tracking_option_id)
);

-- ── Bank balances: one row per account per day ───────────────────────────────
-- account_key is the Xero AccountID, or the account name when the report gives no id.
create table if not exists integrations.xero_bank_balances (
  tenant_id        text not null,
  balance_date     date not null,
  account_key      text not null,
  account_id       text,
  account_name     text not null,
  opening_balance  numeric(14, 2),
  cash_received    numeric(14, 2),
  cash_spent       numeric(14, 2),
  closing_balance  numeric(14, 2),
  pulled_at        timestamptz not null default now(),
  primary key (tenant_id, balance_date, account_key)
);

-- ── Supplier bills (ACCPAY invoices) ─────────────────────────────────────────
create table if not exists integrations.xero_bills (
  tenant_id           text not null,
  invoice_id          text not null,
  invoice_number      text,
  reference           text,
  contact_id          text,
  contact_name        text,
  status              text,
  date                date,
  due_date            date,
  fully_paid_on_date  date,
  line_amount_types   text,
  sub_total           numeric(14, 2),
  total_tax           numeric(14, 2),
  total               numeric(14, 2),
  amount_due          numeric(14, 2),
  amount_paid         numeric(14, 2),
  amount_credited     numeric(14, 2),
  currency_code       text,
  updated_date_utc    timestamptz,
  line_items          jsonb not null default '[]'::jsonb,
  pulled_at           timestamptz not null default now(),
  primary key (tenant_id, invoice_id)
);
create index if not exists xero_bills_date_idx on integrations.xero_bills (tenant_id, date);

-- ── Bank transactions ────────────────────────────────────────────────────────
create table if not exists integrations.xero_bank_transactions (
  tenant_id            text not null,
  bank_transaction_id  text not null,
  type                 text,
  status               text,
  contact_id           text,
  contact_name         text,
  date                 date,
  reference            text,
  bank_account_id      text,
  bank_account_code    text,
  bank_account_name    text,
  is_reconciled        boolean,
  line_amount_types    text,
  sub_total            numeric(14, 2),
  total_tax            numeric(14, 2),
  total                numeric(14, 2),
  currency_code        text,
  updated_date_utc     timestamptz,
  line_items           jsonb not null default '[]'::jsonb,
  pulled_at            timestamptz not null default now(),
  primary key (tenant_id, bank_transaction_id)
);
create index if not exists xero_bank_transactions_date_idx on integrations.xero_bank_transactions (tenant_id, date);

-- ── Profit & loss, long format ───────────────────────────────────────────────
-- row_type 'account' = one account line; 'total' = a Xero summary line (Total
-- Income, Gross Profit, Net Profit…). Sum 'account' rows only, or you double count.
-- tracking_* null = the whole organisation; set = that tracking option's column.
-- A period is replaced as a whole by xero_replace_pnl, never patched.
create table if not exists integrations.xero_pnl (
  id                      bigint generated always as identity primary key,
  tenant_id               text not null,
  period_type             text not null check (period_type in ('month', 'week')),
  period_start            date not null,
  period_end              date not null,
  section                 text not null default '',
  account_id              text,
  account_name            text not null,
  row_type                text not null check (row_type in ('account', 'total')),
  tracking_category_id    text,
  tracking_category_name  text,
  tracking_option_id      text,
  tracking_option_name    text,
  amount                  numeric(14, 2) not null,
  pulled_at               timestamptz not null default now()
);
create index if not exists xero_pnl_period_idx on integrations.xero_pnl (tenant_id, period_type, period_start);

-- Delete-then-insert one tenant+period in a single transaction, so a reader never
-- sees a half-written period.
create or replace function integrations.xero_replace_pnl(
  p_tenant_id     text,
  p_period_type   text,
  p_period_start  date,
  p_period_end    date,
  p_rows          jsonb
) returns integer
language plpgsql
security invoker
set search_path = integrations, pg_temp
as $$
declare
  n integer;
begin
  delete from integrations.xero_pnl
   where tenant_id = p_tenant_id
     and period_type = p_period_type
     and period_start = p_period_start;

  insert into integrations.xero_pnl (
    tenant_id, period_type, period_start, period_end, section, account_id, account_name,
    row_type, tracking_category_id, tracking_category_name, tracking_option_id,
    tracking_option_name, amount, pulled_at
  )
  select p_tenant_id, p_period_type, p_period_start, p_period_end,
         coalesce(r.section, ''), r.account_id, r.account_name, r.row_type,
         r.tracking_category_id, r.tracking_category_name, r.tracking_option_id,
         r.tracking_option_name, r.amount, now()
    from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb)) as r(
      section text, account_id text, account_name text, row_type text,
      tracking_category_id text, tracking_category_name text,
      tracking_option_id text, tracking_option_name text, amount numeric
    );
  get diagnostics n = row_count;
  return n;
end;
$$;

-- ── Security ─────────────────────────────────────────────────────────────────
alter table integrations.xero_sync_runs           enable row level security;
alter table integrations.xero_accounts            enable row level security;
alter table integrations.xero_tracking_categories enable row level security;
alter table integrations.xero_tracking_options    enable row level security;
alter table integrations.xero_bank_balances       enable row level security;
alter table integrations.xero_bills               enable row level security;
alter table integrations.xero_bank_transactions   enable row level security;
alter table integrations.xero_pnl                 enable row level security;

revoke all on all tables in schema integrations from public, anon, authenticated;
grant select, insert, update, delete on all tables in schema integrations to service_role;

revoke all on all sequences in schema integrations from public, anon, authenticated;
grant usage, select on all sequences in schema integrations to service_role;

revoke all on function integrations.xero_replace_pnl(text, text, date, date, jsonb) from public, anon, authenticated;
grant execute on function integrations.xero_replace_pnl(text, text, date, date, jsonb) to service_role;
