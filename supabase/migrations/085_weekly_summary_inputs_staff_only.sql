-- =============================================================
-- 085 — two leftover over-wide reads in the ops project (Update 325)
--
-- Security (audit 2026-12-22, findings 26 and 28):
--
-- 1. weekly_summary_inputs (migration 012) was guarded only by
--    auth.role() = 'authenticated' with no TO clause: any signed-in Supabase
--    user, on the allow-list or not, could read and rewrite every store's cost
--    inputs. The app reads and writes this table in the VM Analytics project,
--    never here, so staff-only costs nothing. The table does not exist in the
--    live ops project (checked 2026-12-22); the block skips itself there and
--    only matters for a database rebuilt from this folder.
--
-- 2. 042 granted employee_weekly_summary to anon. security_invoker already
--    makes that return no rows, but the grant is wrong.
--
-- The unnumbered labor_cost_performance.sql was deleted in the same change: it
-- sorted after every numbered file and would have re-created, with a grant to
-- anon, the view 070 dropped.
--
-- DEPLOY ORDER: safe before or after the code deploy. Idempotent.
-- =============================================================

revoke select on public.employee_weekly_summary from anon;

do $$
begin
  if to_regclass('public.weekly_summary_inputs') is null then
    return;
  end if;

  drop policy if exists "Allow authenticated users to read"   on public.weekly_summary_inputs;
  drop policy if exists "Allow authenticated users to insert" on public.weekly_summary_inputs;
  drop policy if exists "Allow authenticated users to update" on public.weekly_summary_inputs;

  drop policy if exists "weekly_summary_inputs_select" on public.weekly_summary_inputs;
  create policy "weekly_summary_inputs_select" on public.weekly_summary_inputs
    for select to authenticated
    using (public.is_staff());

  -- FOR ALL is safe only while no narrower policy exists on this table:
  -- permissive policies are ORed, so an admin-only DELETE added later is void.
  drop policy if exists "weekly_summary_inputs_modify" on public.weekly_summary_inputs;
  create policy "weekly_summary_inputs_modify" on public.weekly_summary_inputs
    for all to authenticated
    using (public.is_staff())
    with check (public.is_staff());
end $$;

-- ---------- ROLLBACK (paste and run to undo) ----------
-- grant select on public.employee_weekly_summary to anon;
-- do $$
-- begin
--   if to_regclass('public.weekly_summary_inputs') is null then return; end if;
--   drop policy if exists "weekly_summary_inputs_select" on public.weekly_summary_inputs;
--   drop policy if exists "weekly_summary_inputs_modify" on public.weekly_summary_inputs;
--   create policy "Allow authenticated users to read" on public.weekly_summary_inputs
--     for select using (auth.role() = 'authenticated');
--   create policy "Allow authenticated users to insert" on public.weekly_summary_inputs
--     for insert with check (auth.role() = 'authenticated');
--   create policy "Allow authenticated users to update" on public.weekly_summary_inputs
--     for update using (auth.role() = 'authenticated');
-- end $$;
