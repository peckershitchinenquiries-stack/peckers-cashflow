-- =============================================================
-- 077 — AI Analyst: read-only reporting views + a read-only login (Update 296)
--
-- Gives the AI Analyst's `run_readonly_query` tool a narrow, plain-English
-- window onto attendance, rota and deliveries, for long-tail questions such as
-- "who worked yesterday" or "who clocked in late". Money questions stay on the
-- curated tools in lib/analyst/data/.
--
-- What it creates, and nothing else:
--   * schema analyst_ro with 7 views, owned by postgres. A view runs with its
--     owner's rights, so the reader needs NO grant on any base table.
--   * role analyst_reader: LOGIN, no password here (set it yourself with
--     ALTER ROLE in the SQL editor; never commit it), read-only by default,
--     5 s statement timeout, search_path analyst_ro. It gets USAGE on
--     analyst_ro and SELECT on its views, and nothing on public.
--
-- It does NOT change any existing table, row, policy, function or grant.
--
-- Who can see these views: only analyst_reader. They show every store's staff
-- and attendance (an admin-level picture), so anon / authenticated /
-- service_role are explicitly revoked, and analyst_ro is NOT added to the API's
-- exposed schemas. The only caller is the admin-guarded server action.
--
-- Left out on purpose: phone, email, contact_email, DOB, gender, bank and
-- sort-code fields, NI / ID numbers, addresses, rates and pay, passwords,
-- push subscriptions, auth ids, and every latitude / longitude.
--
-- Deploy order: safe either way — no existing code reads these. Idempotent.
-- =============================================================

create schema if not exists analyst_ro;
comment on schema analyst_ro is
  'Read-only, plain-English reporting views for the AI Analyst. Times ending _london are UK local wall-clock time. No contact, ID, bank, pay or location data.';

-- ---------- stores ----------
create or replace view analyst_ro.stores as
select s.id as store_id, s.code as store_code, s.name as store
from public.stores s;

comment on view analyst_ro.stores is 'The shops. Join any store_id here for its name (the other views already carry the name as "store").';
comment on column analyst_ro.stores.store_code is 'Short code, e.g. hitchin, stevenage.';

-- ---------- staff ----------
create or replace view analyst_ro.staff as
select
  'employee'::text          as person_type,
  e.id                      as person_id,
  e.name                    as name,
  e.position::text          as position,
  e.store_id                as home_store_id,
  hs.name                   as home_store,
  (e.is_active and coalesce(e.employment_status, 'active') = 'active') as is_active,
  e.employment_status::text as employment_status,
  coalesce(e.employment_start_date, e.joined_date) as start_date
from public.employees e
left join public.stores hs on hs.id = e.store_id
union all
select
  'manager', au.id, coalesce(au.name, au.username), 'Manager',
  au.store_id, hs.name, true, 'active', au.created_at::date
from public.allowed_users au
left join public.stores hs on hs.id = au.store_id
where au.role = 'manager'
union all
select
  'cover_driver', cd.id, cd.name, 'Cover driver',
  cd.store_id, hs.name, cd.is_active,
  case when cd.is_active then 'active' else 'inactive' end, cd.created_at::date
from public.cover_drivers cd
left join public.stores hs on hs.id = cd.store_id;

comment on view analyst_ro.staff is
  'Everyone who can work a shift: employees, managers and cover drivers, one row each. person_id + person_type identify a person in every other view. Admin accounts are not staff and are not listed.';
comment on column analyst_ro.staff.person_type is 'employee | manager | cover_driver. Employees are crew (kitchen, drivers, supervisors). Managers are paid a fixed daily wage. Cover drivers are part-time cash drivers belonging to one store.';
comment on column analyst_ro.staff.home_store is 'Where the person belongs. Employees and managers often work at the OTHER store too (cross-cover), so never assume they worked at their home store — use attendance_days.store.';
comment on column analyst_ro.staff.is_active is 'True for people currently employed. Employees who have left or are inactive read false.';
comment on column analyst_ro.staff.employment_status is 'Employees: active | inactive | left. Managers always active; cover drivers active | inactive.';

-- ---------- shifts (one row per clock-in/clock-out pair) ----------
create or replace view analyst_ro.shifts as
with emp as (
  select
    'employee'::text as person_type, cs.employee_id as person_id, e.name,
    cs.event_date as work_date, cs.store_id,
    row_number() over (partition by cs.employee_id, cs.event_date order by cs.clock_in_at) as shift_no,
    cs.clock_in_at, cs.clock_out_at,
    case when cs.clock_out_at is null then null::boolean else coalesce(cs.hours_approved, false) end as approved,
    case when cs.clock_out_at is not null and coalesce(cs.hours_approved, false)
         then coalesce(cs.approved_hours,
                       round(extract(epoch from cs.clock_out_at - cs.clock_in_at) / 60) / 60.0)
    end as approved_hours,
    coalesce(cs.manual_entry, false) as manual_entry,
    coalesce(cs.auto_clocked_out, false) as auto_clocked_out
  from public.clock_sessions cs
  join public.employees e on e.id = cs.employee_id
),
mgr as (
  select
    'manager'::text, ms.manager_id, coalesce(au.name, au.username),
    ms.event_date, ms.store_id,
    row_number() over (partition by ms.manager_id, ms.event_date order by ms.clock_in_at),
    ms.clock_in_at, ms.clock_out_at,
    null::boolean, null::numeric,
    coalesce(ms.manual_entry, false), coalesce(ms.auto_clocked_out, false)
  from public.manager_clock_sessions ms
  join public.allowed_users au on au.id = ms.manager_id
  where not coalesce(ms.deliveries_only, false)
),
cov as (
  select
    'cover_driver'::text, ce.cover_driver_id, cd.name,
    ce.event_date, ce.store_id, 1::bigint,
    ce.clock_in_at, ce.clock_out_at,
    case when ce.clock_out_at is null then null::boolean else coalesce(h.approved, false) end,
    case when coalesce(h.approved, false) then h.total_hours_worked end,
    coalesce(ce.manual_entry, false), coalesce(ce.auto_clocked_out, false)
  from public.cover_driver_clock_events ce
  join public.cover_drivers cd on cd.id = ce.cover_driver_id
  left join public.cover_driver_hours h
    on h.cover_driver_id = ce.cover_driver_id and h.work_date = ce.event_date
  where ce.clock_in_at is not null
),
allrows as (
  select * from emp union all select * from mgr union all select * from cov
)
select
  a.person_type, a.person_id, a.name, a.work_date, a.shift_no,
  a.store_id, st.name as store,
  (a.clock_in_at  at time zone 'Europe/London') as clock_in_london,
  (a.clock_out_at at time zone 'Europe/London') as clock_out_london,
  (a.clock_out_at is null) as still_clocked_in,
  case when a.clock_out_at is not null
       then round(extract(epoch from a.clock_out_at - a.clock_in_at) / 60) / 60.0 end as clocked_hours,
  a.approved, a.approved_hours, a.manual_entry, a.auto_clocked_out
from allrows a
left join public.stores st on st.id = a.store_id;

comment on view analyst_ro.shifts is
  'Every individual shift (one clock-in to clock-out). A person can have several shifts in one day (e.g. lunch and evening), possibly at different stores. For "how many hours did X work on a day" use attendance_days, which sums them; never compute hours as last clock-out minus first clock-in, which counts the gap between shifts.';
comment on column analyst_ro.shifts.work_date is 'The UK date the shift STARTED. A shift past midnight stays on its opening day.';
comment on column analyst_ro.shifts.shift_no is '1 = the day''s earliest shift, 2 = the next, by clock-in time.';
comment on column analyst_ro.shifts.store is 'Where THIS shift was worked.';
comment on column analyst_ro.shifts.clock_in_london is 'Clock-in, UK local time (no time zone attached).';
comment on column analyst_ro.shifts.clock_out_london is 'Clock-out, UK local time. NULL while still clocked in.';
comment on column analyst_ro.shifts.clocked_hours is 'Raw length of this shift in hours, to the minute. NULL while still open. This is what was clocked, NOT what is paid.';
comment on column analyst_ro.shifts.approved is 'Employees and cover drivers: a manager has signed this shift off (only signed-off work is paid). NULL while open. Always NULL for managers, whose hours are not approved (they get a fixed daily wage; only their deliveries are signed off).';
comment on column analyst_ro.shifts.approved_hours is 'The hours a manager signed off for this shift (may be corrected from clocked_hours). NULL until approved. This is the figure pay is based on.';
comment on column analyst_ro.shifts.manual_entry is 'A manager typed these times in because the person forgot to clock. Not location-verified.';
comment on column analyst_ro.shifts.auto_clocked_out is 'The person forgot to clock out and the nightly sweep closed the shift at an assumed time (rota end, usual schedule or store close).';

-- ---------- attendance_days (one row per person per day) ----------
create or replace view analyst_ro.attendance_days as
with emp as (
  select
    'employee'::text as person_type, ce.employee_id as person_id, e.name,
    ce.event_date as work_date, ce.store_id,
    ce.clock_in_at, ce.clock_out_at,
    coalesce(ce.worked_hours,
      case when ce.clock_out_at is not null
           then extract(epoch from ce.clock_out_at - ce.clock_in_at) / 3600.0 end) as worked_hours,
    greatest(coalesce(ce.session_count, 0), 1) as shift_count,
    coalesce(ce.approved_session_count, 0) as approved_shift_count,
    ce.approved_hours,
    case
      when ce.clock_out_at is null then 'still clocked in'
      when coalesce(ce.hours_approved, false) then 'approved'
      when coalesce(ce.approved_session_count, 0) > 0 then 'partly approved'
      else 'pending'
    end as approval_state,
    coalesce(ce.auto_clocked_out, false)
      or exists (select 1 from public.clock_sessions s where s.clock_event_id = ce.id and s.auto_clocked_out) as auto_clocked_out,
    coalesce(ce.manual_entry, false)
      or exists (select 1 from public.clock_sessions s where s.clock_event_id = ce.id and s.manual_entry) as manual_entry
  from public.clock_events ce
  join public.employees e on e.id = ce.employee_id
  where ce.clock_in_at is not null
),
mgr as (
  select
    'manager'::text, me.manager_id, coalesce(au.name, au.username),
    me.event_date, me.store_id,
    me.clock_in_at, me.clock_out_at,
    coalesce(me.worked_hours::numeric,
      case when me.clock_out_at is not null
           then extract(epoch from me.clock_out_at - me.clock_in_at) / 3600.0 end),
    greatest(coalesce(me.session_count, 0), 1),
    0, null::numeric,
    case when me.clock_out_at is null then 'still clocked in'
         else 'not applicable (manager)' end,
    coalesce(me.auto_clocked_out, false)
      or exists (select 1 from public.manager_clock_sessions s
                 where s.clock_event_id = me.id and s.auto_clocked_out and not coalesce(s.deliveries_only, false)),
    exists (select 1 from public.manager_clock_sessions s
            where s.clock_event_id = me.id and s.manual_entry and not coalesce(s.deliveries_only, false))
  from public.manager_clock_events me
  join public.allowed_users au on au.id = me.manager_id
  where me.clock_in_at is not null
),
cov as (
  select
    'cover_driver'::text, ce.cover_driver_id, cd.name,
    ce.event_date, ce.store_id,
    ce.clock_in_at, ce.clock_out_at,
    case when ce.clock_out_at is not null
         then extract(epoch from ce.clock_out_at - ce.clock_in_at) / 3600.0 end,
    1,
    case when coalesce(h.approved, false) then 1 else 0 end,
    case when coalesce(h.approved, false) then h.total_hours_worked end,
    case when ce.clock_out_at is null then 'still clocked in'
         when coalesce(h.approved, false) then 'approved'
         else 'pending' end,
    coalesce(ce.auto_clocked_out, false),
    coalesce(ce.manual_entry, false)
  from public.cover_driver_clock_events ce
  join public.cover_drivers cd on cd.id = ce.cover_driver_id
  left join public.cover_driver_hours h
    on h.cover_driver_id = ce.cover_driver_id and h.work_date = ce.event_date
  where ce.clock_in_at is not null
),
allrows as (
  select * from emp union all select * from mgr union all select * from cov
)
select
  a.person_type, a.person_id, a.name, a.work_date,
  a.store_id, st.name as store,
  (a.clock_in_at  at time zone 'Europe/London') as first_clock_in_london,
  (a.clock_out_at at time zone 'Europe/London') as last_clock_out_london,
  (a.clock_out_at is null) as still_clocked_in,
  round(a.worked_hours::numeric, 2) as worked_hours,
  a.shift_count, a.approved_shift_count,
  a.approved_hours, a.approval_state,
  a.auto_clocked_out, a.manual_entry
from allrows a
left join public.stores st on st.id = a.store_id;

comment on view analyst_ro.attendance_days is
  'One row per person per UK date they clocked in: who worked, where, when, and for how long. A day can hold several shifts (see shifts). Manager days where they only logged deliveries without clocking in are NOT attendance and are excluded (they are in deliveries_daily).';
comment on column analyst_ro.attendance_days.work_date is 'UK (Europe/London) date.';
comment on column analyst_ro.attendance_days.store is 'The store of the shift currently open, otherwise of the day''s LATEST shift. On a day split across both stores only the last store shows here; use shifts for the per-store breakdown.';
comment on column analyst_ro.attendance_days.first_clock_in_london is 'The day''s earliest clock-in, UK local time.';
comment on column analyst_ro.attendance_days.last_clock_out_london is 'The day''s latest clock-out, UK local time. NULL whenever any shift is still open.';
comment on column analyst_ro.attendance_days.worked_hours is 'Hours actually worked: the SUM of the day''s completed shifts. NOT last clock-out minus first clock-in. Raw clocked time, not the paid figure.';
comment on column analyst_ro.attendance_days.shift_count is 'How many shifts the day holds.';
comment on column analyst_ro.attendance_days.approved_shift_count is 'How many of those shifts a manager has signed off (employees, cover drivers).';
comment on column analyst_ro.attendance_days.approved_hours is 'Hours signed off for pay. Pay is based on THIS, not worked_hours. NULL/0 until approved. Always NULL for managers (fixed daily wage).';
comment on column analyst_ro.attendance_days.approval_state is 'approved | partly approved (some shifts signed off) | pending | still clocked in | not applicable (manager). Nothing is paid until approved.';
comment on column analyst_ro.attendance_days.auto_clocked_out is 'At least one shift was closed by the nightly sweep because the person forgot to clock out.';
comment on column analyst_ro.attendance_days.manual_entry is 'At least one shift was typed in by a manager (missed clock-in). Not location-verified.';

-- ---------- rota_bookings ----------
create or replace view analyst_ro.rota_bookings as
select
  'employee'::text as person_type, r.employee_id as person_id, e.name,
  r.shift_date, r.store_id, st.name as store,
  r.start_time, r.end_time, r.is_day_off, coalesce(r.is_on_leave, false) as is_on_leave,
  r.scheduled_hours,
  (r.manager_notes = 'Auto-created from clock-in') as auto_created_from_clock_in
from public.rota_shifts r
join public.employees e on e.id = r.employee_id
left join public.stores st on st.id = r.store_id
union all
select
  'manager', m.manager_id, coalesce(au.name, au.username),
  m.shift_date, m.store_id, st.name,
  m.start_time, m.end_time, m.is_day_off, coalesce(m.is_on_leave, false),
  m.scheduled_hours, false
from public.manager_shifts m
join public.allowed_users au on au.id = m.manager_id
left join public.stores st on st.id = m.store_id
union all
select
  'cover_driver', c.cover_driver_id, cd.name,
  c.shift_date, c.store_id, st.name,
  c.start_time, c.end_time, c.is_day_off, coalesce(c.is_on_leave, false),
  c.scheduled_hours, (c.notes = 'Auto-created from clock-in')
from public.cover_driver_shifts c
join public.cover_drivers cd on cd.id = c.cover_driver_id
left join public.stores st on st.id = c.store_id;

comment on view analyst_ro.rota_bookings is
  'Booked rota shifts: who was SCHEDULED to work, where and when. This is the plan, not what happened (see attendance_days / shifts). Usual weekly availability is NOT a booking and is not in this view. An employee can have more than one booking on a date.';
comment on column analyst_ro.rota_bookings.shift_date is 'UK date of the booking.';
comment on column analyst_ro.rota_bookings.start_time is 'Booked start, UK local time of day. To find late clock-ins compare with shifts.clock_in_london::time on the same person and date (first shift of the day).';
comment on column analyst_ro.rota_bookings.end_time is 'Booked end, UK local time of day.';
comment on column analyst_ro.rota_bookings.is_day_off is 'True = a day-off cell, not a working booking. Exclude these when counting scheduled shifts.';
comment on column analyst_ro.rota_bookings.is_on_leave is 'A day off that is booked holiday/leave.';
comment on column analyst_ro.rota_bookings.scheduled_hours is 'Planned hours. Not paid hours: pay comes only from approved attendance.';
comment on column analyst_ro.rota_bookings.auto_created_from_clock_in is 'Nobody booked this; it was created when the person clocked in without a booking, and its end/hours were stamped from the real clock-out. Not a genuine plan — exclude when comparing rota vs actual.';

-- ---------- deliveries_daily ----------
create or replace view analyst_ro.deliveries_daily as
with emp as (
  select 'employee'::text as person_type, s.employee_id as person_id, e.name,
         s.event_date as work_date, s.store_id,
         sum(coalesce(s.short_deliveries_count, 0)) as short_d,
         sum(coalesce(s.long_deliveries_count, 0)) as long_d,
         sum(coalesce(s.extra_short_deliveries, 0)) as xs,
         sum(coalesce(s.extra_long_deliveries, 0)) as xl,
         bool_and(coalesce(s.hours_approved, false)) as approved,
         false as entered_without_clocking
  from public.clock_sessions s
  join public.employees e on e.id = s.employee_id
  where s.clock_out_at is not null
  group by s.employee_id, e.name, s.event_date, s.store_id
),
mgr as (
  select 'manager'::text, s.manager_id, coalesce(au.name, au.username),
         s.event_date, s.store_id,
         sum(coalesce(s.short_deliveries_count, 0)),
         sum(coalesce(s.long_deliveries_count, 0)),
         sum(coalesce(s.extra_short_deliveries, 0)),
         sum(coalesce(s.extra_long_deliveries, 0)),
         bool_and(coalesce(s.deliveries_approved, false)),
         bool_or(coalesce(s.deliveries_only, false))
  from public.manager_clock_sessions s
  join public.allowed_users au on au.id = s.manager_id
  where s.clock_out_at is not null
  group by s.manager_id, au.name, au.username, s.event_date, s.store_id
),
cov as (
  select 'cover_driver'::text, ce.cover_driver_id, cd.name,
         ce.event_date, ce.store_id,
         coalesce(ce.short_deliveries_count, 0)::bigint,
         coalesce(ce.long_deliveries_count, 0)::bigint,
         coalesce(ce.extra_short_deliveries, 0)::bigint,
         coalesce(ce.extra_long_deliveries, 0)::bigint,
         coalesce(h.approved, false),
         false
  from public.cover_driver_clock_events ce
  join public.cover_drivers cd on cd.id = ce.cover_driver_id
  left join public.cover_driver_hours h
    on h.cover_driver_id = ce.cover_driver_id and h.work_date = ce.event_date
  where ce.clock_out_at is not null
),
allrows as (
  select * from emp union all select * from mgr union all select * from cov
)
select
  a.person_type, a.person_id, a.name, a.work_date, a.store_id, st.name as store,
  a.short_d as short_deliveries, a.long_d as long_deliveries,
  a.xs as extra_short_deliveries, a.xl as extra_long_deliveries,
  (a.short_d + a.long_d + a.xs + a.xl) as total_deliveries,
  a.approved, a.entered_without_clocking
from allrows a
left join public.stores st on st.id = a.store_id
where (a.short_d + a.long_d + a.xs + a.xl) > 0;

comment on view analyst_ro.deliveries_daily is
  'Delivery drops per person per UK date per store, from completed shifts. Only rows with at least one drop. Includes managers who covered drops without clocking in (entered_without_clocking). Counts only — no pay.';
comment on column analyst_ro.deliveries_daily.short_deliveries is 'Short-distance drops on the normal round.';
comment on column analyst_ro.deliveries_daily.long_deliveries is 'Long-distance drops on the normal round.';
comment on column analyst_ro.deliveries_daily.extra_short_deliveries is 'Extra (misc) short drops beyond the normal round.';
comment on column analyst_ro.deliveries_daily.extra_long_deliveries is 'Extra (misc) long drops beyond the normal round.';
comment on column analyst_ro.deliveries_daily.approved is 'Every shift behind this row has been signed off by a manager. Unapproved drops are not paid yet.';
comment on column analyst_ro.deliveries_daily.entered_without_clocking is 'Manager drops recorded by hand for a day they never clocked in. Not attendance.';

-- ---------- pending_approvals ----------
create or replace view analyst_ro.pending_approvals as
select
  'employee'::text as person_type, s.employee_id as person_id, e.name,
  s.event_date as work_date, s.store_id, st.name as store,
  'shift hours and drops'::text as waiting_for,
  (s.clock_in_at  at time zone 'Europe/London') as clock_in_london,
  (s.clock_out_at at time zone 'Europe/London') as clock_out_london,
  round(extract(epoch from s.clock_out_at - s.clock_in_at) / 60) / 60.0 as clocked_hours,
  (coalesce(s.short_deliveries_count, 0) + coalesce(s.long_deliveries_count, 0)
   + coalesce(s.extra_short_deliveries, 0) + coalesce(s.extra_long_deliveries, 0)) as deliveries,
  s.auto_clocked_out, s.manual_entry
from public.clock_sessions s
join public.employees e on e.id = s.employee_id
left join public.stores st on st.id = s.store_id
where s.clock_out_at is not null and not coalesce(s.hours_approved, false)
union all
select
  'manager', s.manager_id, coalesce(au.name, au.username),
  s.event_date, s.store_id, st.name,
  'manager drops',
  case when s.deliveries_only then null else (s.clock_in_at at time zone 'Europe/London') end,
  case when s.deliveries_only then null else (s.clock_out_at at time zone 'Europe/London') end,
  null::numeric,
  (coalesce(s.short_deliveries_count, 0) + coalesce(s.long_deliveries_count, 0)
   + coalesce(s.extra_short_deliveries, 0) + coalesce(s.extra_long_deliveries, 0)),
  coalesce(s.auto_clocked_out, false), coalesce(s.manual_entry, false)
from public.manager_clock_sessions s
join public.allowed_users au on au.id = s.manager_id
left join public.stores st on st.id = s.store_id
where s.clock_out_at is not null
  and not coalesce(s.deliveries_approved, false)
  and (coalesce(s.short_deliveries_count, 0) + coalesce(s.long_deliveries_count, 0)
       + coalesce(s.extra_short_deliveries, 0) + coalesce(s.extra_long_deliveries, 0)) > 0
union all
select
  'cover_driver', ce.cover_driver_id, cd.name,
  ce.event_date, ce.store_id, st.name,
  'cover driver day',
  (ce.clock_in_at  at time zone 'Europe/London'),
  (ce.clock_out_at at time zone 'Europe/London'),
  round(extract(epoch from ce.clock_out_at - ce.clock_in_at) / 60) / 60.0,
  (coalesce(ce.short_deliveries_count, 0) + coalesce(ce.long_deliveries_count, 0)
   + coalesce(ce.extra_short_deliveries, 0) + coalesce(ce.extra_long_deliveries, 0)),
  coalesce(ce.auto_clocked_out, false), coalesce(ce.manual_entry, false)
from public.cover_driver_clock_events ce
join public.cover_drivers cd on cd.id = ce.cover_driver_id
left join public.stores st on st.id = ce.store_id
where ce.clock_in_at is not null and ce.clock_out_at is not null
  and not exists (
    select 1 from public.cover_driver_hours h
    where h.cover_driver_id = ce.cover_driver_id and h.work_date = ce.event_date and h.approved
  );

comment on view analyst_ro.pending_approvals is
  'Completed work a manager has not yet signed off on Daily Approval. Nothing here is paid until approved. One row per shift (employees, managers) or per day (cover drivers). Open shifts are not listed because they cannot be approved yet. Managers appear only for unapproved drops; their hours are never approved.';
comment on column analyst_ro.pending_approvals.waiting_for is 'What needs signing off: shift hours and drops (employee) | manager drops | cover driver day.';
comment on column analyst_ro.pending_approvals.clocked_hours is 'Raw clocked length; the approved figure may differ. NULL for manager rows.';

-- ---------- ownership and grants ----------
alter view analyst_ro.stores            owner to postgres;
alter view analyst_ro.staff             owner to postgres;
alter view analyst_ro.shifts            owner to postgres;
alter view analyst_ro.attendance_days   owner to postgres;
alter view analyst_ro.rota_bookings     owner to postgres;
alter view analyst_ro.deliveries_daily  owner to postgres;
alter view analyst_ro.pending_approvals owner to postgres;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'analyst_reader') then
    create role analyst_reader login noinherit nocreatedb nocreaterole nosuperuser noreplication nobypassrls connection limit 10;
  end if;
end $$;

alter role analyst_reader set default_transaction_read_only = on;
alter role analyst_reader set statement_timeout = '5s';
alter role analyst_reader set idle_in_transaction_session_timeout = '10s';
alter role analyst_reader set search_path = analyst_ro;

revoke all on schema analyst_ro from public, anon, authenticated, service_role;
revoke all on all tables in schema analyst_ro from public, anon, authenticated, service_role;
grant usage on schema analyst_ro to analyst_reader;
grant select on all tables in schema analyst_ro to analyst_reader;

-- Explicit, though it holds none: nothing on public for the reader.
revoke all on all tables in schema public from analyst_reader;

-- ---------- self-check: fail the migration if the reader can write or reach a base table ----------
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
    -- A table in a schema the reader has no USAGE on is unreachable whatever its grants.
    and has_schema_privilege('analyst_reader', n.oid, 'USAGE')
    -- Postgres grants this extension view to PUBLIC; it shows a role only its own statements.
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

  if exists (select 1 from pg_auth_members m join pg_roles r on r.oid = m.member where r.rolname = 'analyst_reader') then
    raise exception 'analyst_reader must not be a member of any other role';
  end if;

  if exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'analyst_ro'
    where has_table_privilege('anon', c.oid, 'SELECT') or has_table_privilege('authenticated', c.oid, 'SELECT')
  ) then
    raise exception 'anon/authenticated can read analyst_ro views';
  end if;
end $$;
