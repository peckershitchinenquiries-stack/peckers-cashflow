-- =============================================================
-- 089 — make sure the employee self-update guard is attached (Update 330)
--
-- Audit 2026-12-22, finding 31. 082 replaced the body of
-- employees_guard_self_update() but not its trigger, which only 071 creates. On
-- a database where 071 was skipped, 082 is a function nothing calls and crew can
-- change their own pay rates. Production has the trigger (checked 2026-12-22);
-- this makes sure any other database does too, and fails loudly if not.
--
-- The function and its allow-list are not touched.
--
-- DEPLOY ORDER: safe before or after the code deploy. Idempotent.
-- =============================================================

drop trigger if exists employees_guard_self_update on public.employees;
create trigger employees_guard_self_update
  before update on public.employees
  for each row execute function public.employees_guard_self_update();

do $$
begin
  if not exists (
    select 1
    from pg_trigger t
    join pg_proc p on p.oid = t.tgfoid
    where t.tgrelid = 'public.employees'::regclass
      and t.tgname = 'employees_guard_self_update'
      and p.proname = 'employees_guard_self_update'
      and t.tgenabled in ('O', 'A')
      and not t.tgisinternal
  ) then
    raise exception 'employees_guard_self_update is not attached to public.employees';
  end if;

  -- 071's body still listed the bank columns; 082's does not.
  if (select prosrc from pg_proc
       where oid = 'public.employees_guard_self_update()'::regprocedure) like '%account_number%' then
    raise exception 'employees_guard_self_update is the 071 version: run 082, then this again';
  end if;
end $$;

-- ---------- ROLLBACK (paste and run to undo) ----------
-- Nothing to undo: production already had this trigger, from 071. Dropping it
-- would let crew edit their own pay rates.
