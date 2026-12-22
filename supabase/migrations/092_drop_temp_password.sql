-- =============================================================
-- 092 — drop allowed_users.temp_password (Update 335)
--
-- Audit 2026-12-22, section 3.25. The column used to hold live passwords in
-- plaintext; 072 emptied it and left the drop for later. Checked in production
-- on 2026-12-22: no row holds a value. With no column, none can come back.
--
-- DEPLOY ORDER: deploy the code FIRST, then run this. The previous build still
-- writes temp_password = null on password change, reset and admin reset, and
-- those updates fail once the column is gone. Idempotent.
-- =============================================================

do $$
declare
  kept integer;
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'allowed_users' and column_name = 'temp_password'
  ) then
    execute 'select count(*) from public.allowed_users where temp_password is not null' into kept;
    if kept > 0 then
      raise exception '% account(s) still hold a stored password: run 072 first', kept;
    end if;
  end if;
end $$;

alter table public.allowed_users drop column if exists temp_password;

-- ---------- ROLLBACK (paste and run to undo) ----------
-- alter table public.allowed_users add column if not exists temp_password text;
