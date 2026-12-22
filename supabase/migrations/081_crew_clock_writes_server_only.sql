-- =============================================================
-- 081 — crew clock rows are written by the server only (Update 318)
--
-- Security: the self-write RLS policies let an employee (clock_events,
-- clock_sessions) or a cover driver (cover_driver_clock_events) insert and
-- update their OWN clock rows with their own JWT and the public anon key.
-- Migration 073 stopped them approving themselves, but the TIMES, STORE and
-- coordinates of an unapproved shift stayed writable. From the browser console
-- someone could clock in from home, before their booked start, or clock out
-- hours after leaving, and skip the geofence and the early clock-in gate, which
-- are enforced only in lib/clock-core.ts and app/actions/*clock*.ts.
--
-- The app now makes these writes with the service-role client, after its
-- checks pass (crewClockWriter in lib/supabase-admin.ts). This migration
-- removes the crew branch from the insert/update policies, so a crew JWT can
-- no longer write them at all. Crew SELECT is unchanged: their own attendance
-- screens still read their own rows. Staff and service-role writes are
-- unchanged, so Daily Approval, manual entries, the Live board and the auto
-- clock-out sweep behave exactly as before.
--
-- Also: vm_yoy_* were created in schema.sql without RLS and granted to every
-- signed-in user. The app reads them from the VM Analytics project, not this
-- one, so any copy here is unused; lock it to staff in case it exists.
--
-- DEPLOY ORDER: deploy the code FIRST, then run this. Run before the deploy and
-- crew clock-in/out fails until the deploy lands. Needs SUPABASE_SERVICE_ROLE_KEY
-- set on the server, which provisioning, photos and auto shifts already need.
-- Idempotent.
-- =============================================================

-- ---------- employees: clock_events ----------
drop policy if exists "clock_events_insert" on public.clock_events;
create policy "clock_events_insert" on public.clock_events
  for insert to authenticated
  with check (public.is_staff());

drop policy if exists "clock_events_update" on public.clock_events;
create policy "clock_events_update" on public.clock_events
  for update to authenticated
  using (public.is_staff())
  with check (public.is_staff());

-- ---------- employees: clock_sessions ----------
drop policy if exists "clock_sessions_insert" on public.clock_sessions;
create policy "clock_sessions_insert" on public.clock_sessions
  for insert to authenticated
  with check (public.is_staff());

drop policy if exists "clock_sessions_update" on public.clock_sessions;
create policy "clock_sessions_update" on public.clock_sessions
  for update to authenticated
  using (public.is_staff())
  with check (public.is_staff());

-- ---------- cover drivers: cover_driver_clock_events ----------
drop policy if exists "cover_driver_clock_insert" on public.cover_driver_clock_events;
create policy "cover_driver_clock_insert" on public.cover_driver_clock_events
  for insert to authenticated
  with check (public.can_access_store(store_id));

drop policy if exists "cover_driver_clock_update" on public.cover_driver_clock_events;
create policy "cover_driver_clock_update" on public.cover_driver_clock_events
  for update to authenticated
  using (public.can_access_store(store_id))
  with check (public.can_access_store(store_id));

-- ---------- vm_yoy_* (only if this project holds a copy) ----------
do $$
declare
  t text;
begin
  foreach t in array array['vm_yoy_both_stores', 'vm_yoy_hitchin', 'vm_yoy_stevenage'] loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I enable row level security', t);
      execute format('revoke insert, update, delete, truncate on public.%I from anon, authenticated', t);
      execute format('drop policy if exists %I on public.%I', t || '_staff_select', t);
      execute format(
        'create policy %I on public.%I for select to authenticated using (public.is_staff())',
        t || '_staff_select', t
      );
    end if;
  end loop;
end $$;
