-- 084: failed-password throttling + "sign out everywhere" (Update 323).
--
-- login_attempts: one row per password check (the login screen, and the
-- password asked for before bank details change). Read and written ONLY by the
-- server with the service-role key: RLS is on with no policies, so no browser
-- session can read, forge or clear it. lib/login-throttle.ts holds the rules.
--
-- revoke_user_sessions: deletes every session of one auth user, which ends all
-- their refresh tokens (auth.refresh_tokens cascades from auth.sessions). Used
-- when an admin resets someone's password, e.g. a lost phone. Callable only by
-- the service role.
--
-- DEPLOY ORDER: safe either way. Without this table the throttle is skipped
-- (fails open, logged), so code deployed first keeps logins working.
-- Idempotent.

create table if not exists public.login_attempts (
  id          bigserial primary key,
  kind        text        not null default 'login' check (kind in ('login', 'bank_password')),
  email       text        not null,
  ip          text,
  succeeded   boolean     not null,
  created_at  timestamptz not null default now()
);

create index if not exists login_attempts_email_idx on public.login_attempts (email, created_at desc);
create index if not exists login_attempts_ip_idx    on public.login_attempts (ip, created_at desc);

alter table public.login_attempts enable row level security;
revoke all on public.login_attempts from anon, authenticated;

create or replace function public.revoke_user_sessions(p_user_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  removed integer;
begin
  delete from auth.sessions where user_id = p_user_id;
  get diagnostics removed = row_count;
  return removed;
end;
$$;

revoke all on function public.revoke_user_sessions(uuid) from public, anon, authenticated;
grant execute on function public.revoke_user_sessions(uuid) to service_role;
