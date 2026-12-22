-- =============================================================
-- 090 — signed-out callers can't ask who has an account (Update 334)
--
-- Security (audit 2026-12-22, finding 13). is_allowed(text) and is_admin(text)
-- answer for any email, and anon could call both over RPC with the public key,
-- so anyone could test which addresses have a login and which are admins.
--
-- Postgres grants EXECUTE to PUBLIC on every new function and 006 grants it to
-- anon by name, so both must be revoked. authenticated MUST keep it: these run
-- inside nearly every row-level policy, with the caller's own privileges, and
-- without it every signed-in user is locked out of every table. Hence one
-- transaction and the self-check.
--
-- Checked in production on 2026-12-22: no policy applies to anon or PUBLIC, so
-- nothing signed-out depends on either function. Re-running 006 undoes this.
--
-- DEPLOY ORDER: safe before or after the code deploy. Idempotent.
-- =============================================================

begin;

revoke execute on function public.is_admin(text)   from public, anon;
revoke execute on function public.is_allowed(text) from public, anon;
grant  execute on function public.is_admin(text)   to authenticated, service_role;
grant  execute on function public.is_allowed(text) to authenticated, service_role;

do $$
declare
  f text;
begin
  foreach f in array array['public.is_admin(text)', 'public.is_allowed(text)'] loop
    if has_function_privilege('anon', f, 'execute') then
      raise exception '% is still callable by anon', f;
    end if;
    if not has_function_privilege('authenticated', f, 'execute') then
      raise exception '% is NOT callable by authenticated: this would lock everyone out', f;
    end if;
  end loop;
end $$;

commit;

-- ---------- ROLLBACK (paste and run to undo) ----------
-- grant execute on function public.is_admin(text)   to public, anon;
-- grant execute on function public.is_allowed(text) to public, anon;
