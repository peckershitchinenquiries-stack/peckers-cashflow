-- =============================================================
-- 091 — count password-reset requests per network (Update 334)
--
-- Security (audit 2026-12-22, finding 14). Reset emails were limited per
-- account only, so asking about addresses with NO account was unlimited. The
-- server now records every request in login_attempts (migration 084) under its
-- own kind; this lets the table accept it.
--
-- DEPLOY ORDER: run 084 first; it was not applied in production on 2026-12-22.
-- Otherwise safe either side of the code deploy: until this runs, the
-- per-network limit is skipped (logged) and resets keep working. Idempotent.
-- =============================================================

do $$
begin
  if to_regclass('public.login_attempts') is null then
    raise exception 'login_attempts does not exist: run 084_login_throttle_and_session_revoke.sql first';
  end if;
end $$;

alter table public.login_attempts drop constraint if exists login_attempts_kind_check;
alter table public.login_attempts add constraint login_attempts_kind_check
  check (kind in ('login', 'bank_password', 'password_reset'));

-- ---------- ROLLBACK (paste and run to undo) ----------
-- delete from public.login_attempts where kind = 'password_reset';
-- alter table public.login_attempts drop constraint if exists login_attempts_kind_check;
-- alter table public.login_attempts add constraint login_attempts_kind_check
--   check (kind in ('login', 'bank_password'));
