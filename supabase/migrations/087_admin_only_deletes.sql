-- =============================================================
-- 087 — only an admin can delete an employee, a cash entry or a payout
--       (Update 328)
--
-- Security (audit 2026-12-22, findings 27 and 25). A FOR ALL policy covers
-- DELETE as well, and permissive policies are ORed. So:
--
--   employees            employees_modify let ANY manager delete ANY employee at
--                        any store with one direct API call. The cascade takes
--                        their clock history, hours, rota and login account, and
--                        no audit row is written.
--   daily_cash_entries   the "admin only" delete policies did nothing, because
--   cash_payouts         the FOR ALL policy beside each already allowed it.
--
-- Each FOR ALL policy is split into INSERT and UPDATE with the same predicate it
-- had. SELECT policies, employees_self_update and the two cash delete policies
-- are untouched. Permissive policies here must never be FOR ALL again.
--
-- No app flow uses the removed right: accounts.ts deletes employees with the
-- service role, and deleteDailyCashEntry / deletePayout are admin-only and run
-- as that admin, who still passes the delete policy.
--
-- DEPLOY ORDER: safe before or after the code deploy. Idempotent.
-- =============================================================

-- ---------- employees ----------
drop policy if exists "employees_modify" on public.employees;

drop policy if exists "employees_write" on public.employees;
create policy "employees_write" on public.employees
  for insert to authenticated
  with check (public.is_staff());

drop policy if exists "employees_edit" on public.employees;
create policy "employees_edit" on public.employees
  for update to authenticated
  using (public.is_staff())
  with check (public.is_staff());

drop policy if exists "employees_delete" on public.employees;
create policy "employees_delete" on public.employees
  for delete to authenticated
  using (public.is_admin(auth.jwt() ->> 'email'));

-- ---------- daily_cash_entries ----------
drop policy if exists "daily_cash_entries_modify" on public.daily_cash_entries;

drop policy if exists "daily_cash_entries_write" on public.daily_cash_entries;
create policy "daily_cash_entries_write" on public.daily_cash_entries
  for insert to authenticated
  with check (public.can_access_store(store_id));

drop policy if exists "daily_cash_entries_edit" on public.daily_cash_entries;
create policy "daily_cash_entries_edit" on public.daily_cash_entries
  for update to authenticated
  using (public.can_access_store(store_id))
  with check (public.can_access_store(store_id));

-- ---------- cash_payouts ----------
drop policy if exists "cash_payouts_modify" on public.cash_payouts;

drop policy if exists "cash_payouts_write" on public.cash_payouts;
create policy "cash_payouts_write" on public.cash_payouts
  for insert to authenticated
  with check (public.can_access_store(store_id));

drop policy if exists "cash_payouts_edit" on public.cash_payouts;
create policy "cash_payouts_edit" on public.cash_payouts
  for update to authenticated
  using (public.can_access_store(store_id))
  with check (public.can_access_store(store_id));

-- ---------- self-check: exactly one delete path each, and it is the admin's ----------
do $$
declare
  bad text;
begin
  select string_agg(tablename || '.' || policyname || ' (' || cmd || ')', ', ')
    into bad
  from pg_policies
  where schemaname = 'public'
    and tablename in ('employees', 'daily_cash_entries', 'cash_payouts')
    and (cmd = 'ALL' or (cmd = 'DELETE' and qual not like '%is_admin%'));
  if bad is not null then
    raise exception 'a non-admin delete path remains: %', bad;
  end if;
end $$;

-- ---------- ROLLBACK (paste and run to undo) ----------
-- drop policy if exists "employees_write"  on public.employees;
-- drop policy if exists "employees_edit"   on public.employees;
-- drop policy if exists "employees_delete" on public.employees;
-- create policy "employees_modify" on public.employees
--   for all to authenticated
--   using (public.is_staff()) with check (public.is_staff());
-- drop policy if exists "daily_cash_entries_write" on public.daily_cash_entries;
-- drop policy if exists "daily_cash_entries_edit"  on public.daily_cash_entries;
-- create policy "daily_cash_entries_modify" on public.daily_cash_entries
--   for all to authenticated
--   using (public.can_access_store(store_id)) with check (public.can_access_store(store_id));
-- drop policy if exists "cash_payouts_write" on public.cash_payouts;
-- drop policy if exists "cash_payouts_edit"  on public.cash_payouts;
-- create policy "cash_payouts_modify" on public.cash_payouts
--   for all to authenticated
--   using (public.can_access_store(store_id)) with check (public.can_access_store(store_id));
