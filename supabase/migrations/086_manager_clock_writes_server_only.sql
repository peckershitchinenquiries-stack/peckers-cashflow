-- =============================================================
-- 086 — manager clock rows and the geofence log are written by the server only
--       (Update 327)
--
-- Security (audit 2026-12-22, findings 1 and 6). What 081 closed for crew was
-- still open for managers: manager_clock_events and manager_clock_sessions let
-- a manager insert and update rows with their own JWT and the public anon key,
-- skipping the geofence, the fix-freshness check and the 150-drop cap, which
-- live only in app/actions/manager-clock.ts. Manager drops are paid.
--
-- Narrowing the policies cannot close it. can_access_store() is true for a
-- manager at exactly the store they would forge at, and no policy can tell
-- "written by the app after its checks" from "written from the browser console".
-- So browser sessions lose INSERT and UPDATE entirely.
--
-- Both the privilege and the policies go. 006 and 031 grant ALL on these tables
-- to authenticated, so re-running either would restore the privilege; with no
-- policy left, RLS still refuses.
--
-- geofence_failures accepted a row under any actor_email from any signed-in
-- user: the hole 083 closed on audit_log.
--
-- Unchanged: every SELECT policy, admin-only DELETE on manager_clock_sessions,
-- and a manager signing off their own drops (a deliberate decision, see 035).
--
-- DEPLOY ORDER: deploy the code FIRST, then run this. Run first, and manager
-- clock-in/out, manual entries and drop approval all fail until the deploy
-- lands. Needs SUPABASE_SERVICE_ROLE_KEY on the server. Idempotent.
-- =============================================================

drop policy if exists "manager_clock_insert"          on public.manager_clock_events;
drop policy if exists "manager_clock_update"          on public.manager_clock_events;
drop policy if exists "manager_clock_sessions_insert" on public.manager_clock_sessions;
drop policy if exists "manager_clock_sessions_update" on public.manager_clock_sessions;
drop policy if exists "geofence_failures_insert"      on public.geofence_failures;

revoke insert, update on public.manager_clock_events   from anon, authenticated;
revoke insert, update on public.manager_clock_sessions from anon, authenticated;
revoke insert, update on public.geofence_failures      from anon, authenticated;

-- ---------- self-check: a policy under another name would leave the hole open ----------
do $$
declare
  bad text;
begin
  select string_agg(tablename || '.' || policyname || ' (' || cmd || ')', ', ')
    into bad
  from pg_policies
  where schemaname = 'public'
    and tablename in ('manager_clock_events', 'manager_clock_sessions', 'geofence_failures')
    and cmd in ('INSERT', 'UPDATE', 'ALL');
  if bad is not null then
    raise exception 'browser-writable policies remain: %', bad;
  end if;
end $$;

-- ---------- ROLLBACK (paste and run to undo) ----------
-- grant insert, update on public.manager_clock_events   to authenticated;
-- grant insert, update on public.manager_clock_sessions to authenticated;
-- grant insert, update on public.geofence_failures      to authenticated;
-- create policy "manager_clock_insert" on public.manager_clock_events
--   for insert to authenticated
--   with check (
--     manager_id = public.current_allowed_user_id()
--     or public.is_admin(auth.jwt() ->> 'email')
--     or public.can_access_store(store_id)
--   );
-- create policy "manager_clock_update" on public.manager_clock_events
--   for update to authenticated
--   using (
--     manager_id = public.current_allowed_user_id()
--     or public.can_access_store(store_id)
--     or exists (select 1 from public.manager_clock_sessions s
--                where s.clock_event_id = manager_clock_events.id
--                  and public.can_access_store(s.store_id))
--   )
--   with check (
--     manager_id = public.current_allowed_user_id()
--     or public.can_access_store(store_id)
--     or exists (select 1 from public.manager_clock_sessions s
--                where s.clock_event_id = manager_clock_events.id
--                  and public.can_access_store(s.store_id))
--   );
-- create policy "manager_clock_sessions_insert" on public.manager_clock_sessions
--   for insert to authenticated
--   with check (
--     manager_id = public.current_allowed_user_id()
--     or public.is_admin(auth.jwt() ->> 'email')
--     or public.can_access_store(store_id)
--   );
-- create policy "manager_clock_sessions_update" on public.manager_clock_sessions
--   for update to authenticated
--   using (manager_id = public.current_allowed_user_id() or public.can_access_store(store_id))
--   with check (manager_id = public.current_allowed_user_id() or public.can_access_store(store_id));
-- create policy "geofence_failures_insert" on public.geofence_failures
--   for insert to authenticated
--   with check (public.is_allowed(auth.jwt() ->> 'email'));
