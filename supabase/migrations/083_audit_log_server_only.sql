-- 083: audit_log becomes server-written only (Update 322).
--
-- Until now any signed-in, allow-listed user (crew included) could INSERT into
-- audit_log straight through PostgREST with the public anon key, so an employee
-- could forge entries under any actor_email they liked. Every legitimate write
-- now goes through lib/audit.ts (and password-reset / auto-clock-out), all of
-- which use the service-role client, which bypasses RLS. With no insert policy,
-- RLS refuses every direct insert from a browser session.
--
-- Reads are unchanged: staff still see the log (audit_log_select).
--
-- DEPLOY ORDER: deploy the code first. Run this before the code ships and
-- crew/manager actions keep working, but their audit rows stop being written
-- until the deploy lands (writes are best-effort and never block an action).
-- Idempotent.
git 
drop policy if exists "audit_log_insert" on public.audit_log;
