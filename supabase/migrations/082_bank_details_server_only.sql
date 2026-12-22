-- =============================================================
-- 082 — crew bank details are written by the server only (Update 320)
--
-- Security: migration 071 let crew update their own phone AND bank fields over
-- PostgREST. The app now asks for the employee's password before a bank change
-- (updateOwnProfile in app/actions/self.ts) and writes it with the service-role
-- client. Without this, anyone holding an unlocked phone could skip that check
-- and redirect the wages with the JWT from the browser console.
--
-- Crew may now change only `phone` themselves. Staff and service-role writes
-- are unchanged, so the admin/manager employee screens behave as before.
--
-- DEPLOY ORDER: deploy the code FIRST, then run this. Run before the deploy and
-- an employee saving new bank details gets "Only a manager or admin can change
-- these employee details" until the deploy lands. Idempotent.
-- =============================================================

create or replace function public.employees_guard_self_update()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  crew_editable constant text[] := array['phone', 'updated_at'];
begin
  -- Only end-user requests are restricted. service_role and direct SQL pass.
  if current_user <> 'authenticated' then
    return new;
  end if;
  if public.is_staff() then
    return new;
  end if;

  if (to_jsonb(new) - crew_editable) is distinct from (to_jsonb(old) - crew_editable) then
    raise exception 'Only a manager or admin can change these employee details.'
      using errcode = '42501';
  end if;
  return new;
end;
$$;
