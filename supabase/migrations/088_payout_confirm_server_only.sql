-- =============================================================
-- 088 — a payout can only be confirmed by the server (Update 329)
--
-- Security (audit 2026-12-22, finding 29). The 074 guard refuses changes to a
-- row that IS locked, but nothing checked a row BECOMING locked. A manager could
-- insert a draft over PostgREST and then PATCH it to locked/confirmed with any
-- totals, skipping confirmPayout's "every line is paid" check. The forged
-- surplus_carry_forward becomes next week's opening balance, and the guard then
-- protects the forged row from correction.
--
-- Adds one branch: an UPDATE from a browser session that arrives locked or
-- confirmed is refused. Every existing branch is unchanged. confirmPayout and
-- unlockPayout now write with the service-role client, which passes straight
-- through, as do admins.
--
-- DEPLOY ORDER: deploy the code FIRST, then run this. Run first, and no manager
-- can confirm a payout until the deploy lands. Idempotent.
-- =============================================================

create or replace function public.cash_payouts_guard_lock()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user <> 'authenticated' then
    return coalesce(new, old);
  end if;
  if public.is_admin(auth.jwt() ->> 'email') then
    return coalesce(new, old);
  end if;

  if tg_op = 'INSERT' then
    if new.locked or new.status = 'confirmed' then
      raise exception 'A payout can only be confirmed from the payout sheet.'
        using errcode = '42501';
    end if;
    return new;
  end if;

  if old.locked then
    raise exception 'This payout is confirmed and locked. A Super Admin must unlock it to amend.'
      using errcode = '42501';
  end if;

  if tg_op = 'UPDATE' and (new.locked or new.status = 'confirmed') then
    raise exception 'A payout can only be confirmed from the payout sheet.'
      using errcode = '42501';
  end if;

  return coalesce(new, old);
end;
$$;

-- Restated from 074 so this file cannot be a function nothing calls.
drop trigger if exists cash_payouts_guard_lock on public.cash_payouts;
create trigger cash_payouts_guard_lock
  before insert or update or delete on public.cash_payouts
  for each row execute function public.cash_payouts_guard_lock();

-- ---------- ROLLBACK (paste and run to undo): the 074 body, without the new branch ----------
-- create or replace function public.cash_payouts_guard_lock()
-- returns trigger
-- language plpgsql
-- set search_path = public
-- as $$
-- begin
--   if current_user <> 'authenticated' then
--     return coalesce(new, old);
--   end if;
--   if public.is_admin(auth.jwt() ->> 'email') then
--     return coalesce(new, old);
--   end if;
--   if tg_op = 'INSERT' then
--     if new.locked or new.status = 'confirmed' then
--       raise exception 'A payout can only be confirmed from the payout sheet.'
--         using errcode = '42501';
--     end if;
--     return new;
--   end if;
--   if old.locked then
--     raise exception 'This payout is confirmed and locked. A Super Admin must unlock it to amend.'
--       using errcode = '42501';
--   end if;
--   return coalesce(new, old);
-- end;
-- $$;
