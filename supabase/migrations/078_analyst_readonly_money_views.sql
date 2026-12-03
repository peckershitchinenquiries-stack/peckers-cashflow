-- =============================================================
-- 078 — AI Analyst: widen analyst_ro to cash, payouts, NI, weekly reports
--        and alerts (Update 297)
--
-- Same pattern as 077: views owned by postgres in analyst_ro, SELECT for
-- analyst_reader only, plain-English comments, and a self-check at the end.
--
-- The user decided (2026-12-03) the analyst may see per-person pay and cash
-- figures; it is an admin-only feature. Still left out: bank / sort code /
-- account numbers, NI / ID numbers, phone, email (incl. submitted_by_email),
-- address, DOB, passwords, push subscriptions, lat/lng, auth user ids, and
-- alert payloads (free-form JSON, so nothing can leak through it).
--
-- Every figure is READ AS STORED. Nothing here re-derives pay, the NI split or
-- the payout maths — those live in lib/cash-flow.ts.
--
-- Not covered, because the figure is not stored:
--   * NI Monthly hours/wages — computed on the fly by lib/ni-data.ts
--     (allocateWeekNiCash). Only the hand-entered manual NI lines are stored;
--     they are in ni_manual_records.
--   * The Live board's wage bill — computed in components/live/LiveDashboard.
--   * Weekly Report margins — computed by generateWeeklySummary; only the
--     snapshot's sales, section totals and labour total are stored.
--
-- Changes no existing table, row, policy, function or grant. Idempotent.
-- Requires 077 (schema analyst_ro and role analyst_reader).
-- =============================================================

-- ---------- daily_cash ----------
create or replace view analyst_ro.daily_cash as
select
  d.entry_date, d.store_id, st.name as store,
  d.vita_mojo_sales, d.envelope_amount, d.supermarket_expenses, d.difference,
  d.reason, d.is_late,
  d.submitted_by_name, d.edited_by_name,
  (d.edited_at at time zone 'Europe/London') as edited_at_london
from public.daily_cash_entries d
left join public.stores st on st.id = d.store_id;

comment on view analyst_ro.daily_cash is
  'The Daily cash screen: one envelope entry per store per day, as the manager submitted it. A day with no row means nothing was submitted (not zero takings).';
comment on column analyst_ro.daily_cash.vita_mojo_sales is 'Cash sales the till (Vita Mojo) says were taken that day, GBP.';
comment on column analyst_ro.daily_cash.envelope_amount is 'Cash actually counted into the envelope, GBP. The sum of a week''s envelopes is that payout''s cash_collected.';
comment on column analyst_ro.daily_cash.supermarket_expenses is 'Cash spent from the till on supermarket / supplies that day, GBP.';
comment on column analyst_ro.daily_cash.difference is 'vita_mojo_sales minus envelope_amount. Positive = envelope SHORT of what the till says; negative = over.';
comment on column analyst_ro.daily_cash.reason is 'Manager''s explanation, required when there is a difference.';
comment on column analyst_ro.daily_cash.is_late is 'The entry was submitted after its deadline.';

-- ---------- payouts (one per store per payout week) ----------
create or replace view analyst_ro.payouts as
select
  p.id as payout_id, p.store_id, st.name as store,
  p.week_start_date as payout_week,
  (p.week_start_date - 7) as work_week_start,
  (p.week_start_date - 1) as work_week_end,
  p.payment_date, p.status, p.locked,
  p.opening_balance, p.cash_collected, p.logged_differences, p.actual_cash_available,
  p.total_cash_wages, p.total_delivery_wages, p.grand_total_wages,
  p.adjustment_amount, p.adjustment_reason,
  p.post_office_draw, p.surplus_carry_forward,
  p.confirmed_by_name,
  (p.confirmed_at at time zone 'Europe/London') as confirmed_at_london
from public.cash_payouts p
left join public.stores st on st.id = p.store_id;

comment on view analyst_ro.payouts is
  'The Tuesday cash payout, one row per store per payout week, as stored (Payout History). A CONFIRMED payout is a frozen snapshot; a DRAFT can still change and may be stale until regenerated. Cash pay only: NI/bank hours go through PAYE and are not here. Use this for "how much did we draw from the Post Office" questions.';
comment on column analyst_ro.payouts.payout_week is 'Monday of the week the Tuesday payout falls in. It pays the work done the week BEFORE (work_week_start..work_week_end).';
comment on column analyst_ro.payouts.work_week_start is 'Monday of the week of work this payout settles (payout_week minus 7 days). Cash collected comes from this same week.';
comment on column analyst_ro.payouts.status is 'draft | confirmed. Confirmed = frozen snapshot; changes to the sheet''s maths do not restate it.';
comment on column analyst_ro.payouts.locked is 'True once confirmed. Only a Super Admin can unlock.';
comment on column analyst_ro.payouts.opening_balance is 'Surplus carried forward from the previous payout, GBP.';
comment on column analyst_ro.payouts.cash_collected is 'Sum of the work week''s envelopes, GBP.';
comment on column analyst_ro.payouts.logged_differences is 'Sum of the work week''s till-vs-envelope differences, GBP.';
comment on column analyst_ro.payouts.actual_cash_available is 'Cash in the pot before wages: carried-forward surplus + envelopes collected + supermarket float, GBP.';
comment on column analyst_ro.payouts.total_cash_wages is 'Cash wages for hours, all payees, GBP.';
comment on column analyst_ro.payouts.total_delivery_wages is 'Delivery (drop) pay, all payees, GBP.';
comment on column analyst_ro.payouts.grand_total_wages is 'Everything paid out in cash that week: cash wages + delivery pay, GBP.';
comment on column analyst_ro.payouts.adjustment_amount is 'Sum of the week''s manual adjustments (see payout_adjustments). SIGNED: positive = cash taken OUT of the pot, negative = cash added. Applied after actual_cash_available: remainder = actual_cash_available - adjustment_amount - grand_total_wages.';
comment on column analyst_ro.payouts.post_office_draw is 'Shortfall drawn from the Post Office to cover wages, GBP (0 when the pot covered them).';
comment on column analyst_ro.payouts.surplus_carry_forward is 'Cash left over, carried into next week''s opening_balance, GBP.';
comment on column analyst_ro.payouts.payment_date is 'Date the wages were paid, if recorded.';

-- ---------- payout_lines ----------
create or replace view analyst_ro.payout_lines as
select
  p.id as payout_id, p.store_id, st.name as store,
  p.week_start_date as payout_week,
  (p.week_start_date - 7) as work_week_start,
  p.status, p.locked,
  case when l.employee_id is not null then 'employee'
       when l.cover_driver_id is not null then 'cover_driver'
       when l.manager_id is not null then 'manager'
       else 'unknown' end as payee_type,
  coalesce(l.employee_id, l.cover_driver_id, l.manager_id) as person_id,
  l.employee_name as name, l.role,
  l.cash_hours, l.cash_rate, l.cash_wage,
  l.short_deliveries_count, l.long_deliveries_count,
  l.short_misc_count, l.long_misc_count,
  l.short_delivery_rate, l.long_delivery_rate, l.short_misc_rate, l.long_misc_rate,
  l.delivery_wages, l.total_payment,
  l.is_paid, l.paid_amount, l.paid_by_name,
  (l.paid_at at time zone 'Europe/London') as paid_at_london
from public.cash_payout_lines l
join public.cash_payouts p on p.id = l.payout_id
left join public.stores st on st.id = p.store_id;

comment on view analyst_ro.payout_lines is
  'One row per payee per payout: the lines of the Tuesday payout sheet, as stored. CASH pay only — NI/bank hours go through PAYE and are not here, so an employee''s cash_hours is not their total hours. A confirmed payout is a frozen snapshot; draft lines can change when the sheet is regenerated. person_id + payee_type match staff.';
comment on column analyst_ro.payout_lines.payee_type is 'employee | cover_driver | manager. Manager lines pay delivery drops only, never their salary.';
comment on column analyst_ro.payout_lines.name is 'Payee name as written on the sheet.';
comment on column analyst_ro.payout_lines.cash_hours is 'Hours paid in CASH at this store this week (after the weekly NI allowance is used). Not total hours worked.';
comment on column analyst_ro.payout_lines.cash_rate is 'GBP per cash hour.';
comment on column analyst_ro.payout_lines.cash_wage is 'cash_hours x cash_rate as stored, GBP.';
comment on column analyst_ro.payout_lines.short_misc_count is 'Extra (misc) short drops beyond the normal round.';
comment on column analyst_ro.payout_lines.long_misc_count is 'Extra (misc) long drops beyond the normal round.';
comment on column analyst_ro.payout_lines.short_misc_rate is 'Rate per misc short drop; NULL = the base short rate was used.';
comment on column analyst_ro.payout_lines.delivery_wages is 'Pay for all drops on this line, GBP.';
comment on column analyst_ro.payout_lines.total_payment is 'cash_wage + delivery_wages: the cash this person is owed for the week, GBP.';
comment on column analyst_ro.payout_lines.is_paid is 'Ticked as handed over.';
comment on column analyst_ro.payout_lines.paid_amount is 'total_payment at the moment it was ticked paid; NULL when unticked or ticked before that was recorded.';

-- ---------- payout_adjustments ----------
create or replace view analyst_ro.payout_adjustments as
select
  a.payout_id, p.store_id, st.name as store,
  p.week_start_date as payout_week,
  (p.week_start_date - 7) as work_week_start,
  p.status,
  a.amount, a.reason, a.created_by_name,
  (a.created_at at time zone 'Europe/London') as created_at_london
from public.cash_payout_adjustments a
join public.cash_payouts p on p.id = a.payout_id
left join public.stores st on st.id = p.store_id;

comment on view analyst_ro.payout_adjustments is
  'Manual cash movements on a payout week that the sheet does not model (a supplier paid in cash, a float topped up, a till short). Several per week; their sum is payouts.adjustment_amount.';
comment on column analyst_ro.payout_adjustments.amount is 'SIGNED GBP: positive = cash taken OUT of the pot, negative = cash put in.';
comment on column analyst_ro.payout_adjustments.reason is 'Why the cash moved (always given).';

-- ---------- ni_manual_records ----------
create or replace view analyst_ro.ni_manual_records as
select
  m.store_id, st.name as store, m.month,
  m.employee_name as name, m.ni_hours, m.ni_wages,
  m.created_by_name,
  (m.created_at at time zone 'Europe/London') as created_at_london
from public.manual_ni_records m
left join public.stores st on st.id = m.store_id;

comment on view analyst_ro.ni_manual_records is
  'Hand-entered extra lines on the NI (Monthly) screen only. The screen''s main per-person NI hours and wages are COMPUTED in the app from approved shifts and are NOT stored, so they are not available here; this view cannot answer "total NI hours for a month".';
comment on column analyst_ro.ni_manual_records.month is 'Calendar month as YYYY-MM.';
comment on column analyst_ro.ni_manual_records.ni_hours is 'NI (bank/PAYE) hours entered by hand.';
comment on column analyst_ro.ni_manual_records.ni_wages is 'NI wages entered by hand, GBP.';

-- ---------- weekly_reports ----------
create or replace view analyst_ro.weekly_reports as
select
  r.id as report_id, r.store_id, st.name as store, r.week_start,
  r.status,
  (r.status in ('locked', 'sent') and r.snapshot is not null) as figures_frozen,
  nullif(r.snapshot ->> 'gross_sales', '')::numeric as gross_sales,
  nullif(r.snapshot ->> 'net_sales', '')::numeric  as net_sales,
  nullif(r.snapshot ->> 'labour_total', '')::numeric as labour_total,
  r.snapshot -> 'section_totals' as section_totals,
  r.packaging_costs, r.marketing, r.cogs_hitchin, r.meppershall,
  round(r.gross_margin_budget_pct * 100, 2) as gross_margin_budget_pct,
  round(r.labour_budget_pct * 100, 2) as labour_budget_pct,
  (r.locked_at at time zone 'Europe/London') as locked_at_london,
  (r.sent_at at time zone 'Europe/London') as sent_at_london,
  (select string_agg(n.tab || ': ' || n.body, E'\n' order by n.tab)
     from public.weekly_report_notes n where n.report_id = r.id) as notes
from public.weekly_reports r
left join public.stores st on st.id = r.store_id;

comment on view analyst_ro.weekly_reports is
  'The Weekly Report (store P&L), one row per store per week. Sales, labour and section totals come from the snapshot frozen at lock, so they are NULL on drafts. Margins and net profit are not stored — use the get_weekly_profit tool for those.';
comment on column analyst_ro.weekly_reports.week_start is 'Monday of the reported week.';
comment on column analyst_ro.weekly_reports.status is 'draft | locked | sent. Locked and sent reports are frozen; drafts are still being filled in.';
comment on column analyst_ro.weekly_reports.figures_frozen is 'True when the snapshot figures below are available (locked or sent).';
comment on column analyst_ro.weekly_reports.gross_sales is 'Gross sales frozen at lock, GBP. NULL on drafts.';
comment on column analyst_ro.weekly_reports.net_sales is 'Net sales frozen at lock, GBP. NULL on drafts.';
comment on column analyst_ro.weekly_reports.labour_total is 'Total labour cost frozen at lock, GBP. NULL on drafts.';
comment on column analyst_ro.weekly_reports.section_totals is 'JSON of each cost section''s total at lock (e.g. cogs, occupancy, aggregator, expenses), GBP. Read with section_totals ->> ''occupancy''.';
comment on column analyst_ro.weekly_reports.packaging_costs is 'Hand-typed packaging cost, GBP.';
comment on column analyst_ro.weekly_reports.marketing is 'Hand-typed marketing cost, GBP.';
comment on column analyst_ro.weekly_reports.cogs_hitchin is 'Hand-typed COGS transfer figure, GBP.';
comment on column analyst_ro.weekly_reports.meppershall is 'Stock credited back for Meppershall, GBP; NULL for a store that does not supply it.';
comment on column analyst_ro.weekly_reports.gross_margin_budget_pct is 'Gross margin budget, 0-100.';
comment on column analyst_ro.weekly_reports.labour_budget_pct is 'Labour budget as % of sales, 0-100.';
comment on column analyst_ro.weekly_reports.notes is 'Manager commentary, one line per report tab ("tab: text").';

-- ---------- alerts ----------
create or replace view analyst_ro.alerts as
select
  a.id as alert_id, a.alert_type, a.severity,
  a.store_id, st.name as store,
  a.employee_id as person_id, e.name,
  a.subject_date, a.title, a.message,
  a.resolved,
  (a.created_at  at time zone 'Europe/London') as raised_at_london,
  (a.updated_at  at time zone 'Europe/London') as updated_at_london,
  (a.resolved_at at time zone 'Europe/London') as resolved_at_london,
  a.resolution_note
from public.alerts a
left join public.stores st on st.id = a.store_id
left join public.employees e on e.id = a.employee_id;

comment on view analyst_ro.alerts is
  'System alerts (Alerts screen): raised automatically for wage, delivery, attendance and cash-flow problems. An open alert is updated in place, so its message can be newer than raised_at_london. Employees only; cover drivers are not covered by alerts.';
comment on column analyst_ro.alerts.alert_type is 'e.g. late_clock_in, unexpected_absence, early_clock_out, scheduled_vs_actual, wage_variance, min_wage_violation, delivery_payout_high, delivery_unassigned, missing_daily_entry, unresolved_discrepancy, post_office_draw, negative_cash_balance, wages_not_confirmed, unconfirmed_payment.';
comment on column analyst_ro.alerts.severity is 'info | warning | critical.';
comment on column analyst_ro.alerts.subject_date is 'The day or week the alert is about; NULL when it is about a current state.';
comment on column analyst_ro.alerts.resolved is 'False = still open.';
comment on column analyst_ro.alerts.person_id is 'The employee the alert is about, if any (matches staff.person_id for person_type employee).';

-- ---------- ownership and grants ----------
alter view analyst_ro.daily_cash         owner to postgres;
alter view analyst_ro.payouts            owner to postgres;
alter view analyst_ro.payout_lines       owner to postgres;
alter view analyst_ro.payout_adjustments owner to postgres;
alter view analyst_ro.ni_manual_records  owner to postgres;
alter view analyst_ro.weekly_reports     owner to postgres;
alter view analyst_ro.alerts             owner to postgres;

revoke all on all tables in schema analyst_ro from public, anon, authenticated, service_role;
grant select on all tables in schema analyst_ro to analyst_reader;

-- ---------- self-check (same as 077, now covering the new views) ----------
do $$
declare
  bad text;
begin
  select string_agg(n.nspname || '.' || c.relname || ' (' || p.priv || ')', ', ')
    into bad
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) as p(priv)
  where c.relkind in ('r', 'p', 'v', 'm', 'f')
    and n.nspname not in ('pg_catalog', 'information_schema', 'analyst_ro')
    and n.nspname not like 'pg_toast%'
    and has_schema_privilege('analyst_reader', n.oid, 'USAGE')
    and not (p.priv = 'SELECT' and c.relname in ('pg_stat_statements', 'pg_stat_statements_info'))
    and has_table_privilege('analyst_reader', c.oid, p.priv);
  if bad is not null then
    raise exception 'analyst_reader can reach objects outside analyst_ro: %', bad;
  end if;

  select string_agg(c.relname || ' (' || p.priv || ')', ', ')
    into bad
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'analyst_ro'
  cross join (values ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) as p(priv)
  where has_table_privilege('analyst_reader', c.oid, p.priv);
  if bad is not null then
    raise exception 'analyst_reader has write rights in analyst_ro: %', bad;
  end if;

  select string_agg(c.relname, ', ')
    into bad
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'analyst_ro'
  where c.relkind = 'v' and not has_table_privilege('analyst_reader', c.oid, 'SELECT');
  if bad is not null then
    raise exception 'analyst_reader cannot read: %', bad;
  end if;

  if exists (select 1 from pg_auth_members m join pg_roles r on r.oid = m.member where r.rolname = 'analyst_reader') then
    raise exception 'analyst_reader must not be a member of any other role';
  end if;

  if exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'analyst_ro'
    where has_table_privilege('anon', c.oid, 'SELECT') or has_table_privilege('authenticated', c.oid, 'SELECT')
  ) then
    raise exception 'anon/authenticated can read analyst_ro views';
  end if;

  -- No view may expose a column whose name marks it as contact, bank, ID or location data.
  select string_agg(c.relname || '.' || a.attname, ', ')
    into bad
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'analyst_ro'
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  where a.attname ~ '(email|phone|address|sort_code|account_number|bank|national_insurance|ni_number|date_of_birth|dob|password|lat$|lng$|latitude|longitude|auth_user|push|token|payload)';
  if bad is not null then
    raise exception 'analyst_ro exposes a sensitive column: %', bad;
  end if;
end $$;
