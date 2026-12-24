-- =============================================================
-- 005 — AI Analyst: daily meal deals (lunchtime deals) for Ask (Update 345)
--
-- RUN IN: the Pro "peckers" project (NEXT_PUBLIC_VM_SUPABASE_URL), the same
-- place as 004. NOT in PMS. Run 004 first, and vm-extractor's
-- sql/daily_meal_deals.sql (which creates public.vm_v_daily_meal_deals).
--
-- Adds ONE view, analyst_vm.daily_meal_deals, so the free-question SQL tool
-- can answer "how many lunchtime deals did we sell yesterday" and other
-- per-day meal-deal questions. analyst_vm.meal_deals (004) is weekly only.
--
-- Same rules as 004: owned by postgres (so the reader needs no grant on
-- public), SELECT for analyst_vm_reader only, nothing for anon /
-- authenticated / service_role. Changes no table, row or existing view.
--
-- Idempotent: safe to re-run. The SQL editor runs the file as one
-- transaction, so if the self-check fails nothing is kept.
-- =============================================================

create or replace view analyst_vm.daily_meal_deals as
select d.store,
       d.business_date,
       extract(isodow from d.business_date)::int as weekday_number,
       d.meal_deal_name as meal_deal,
       d.deals_sold,
       d.net_sales,
       d.is_lunchtime
from public.vm_v_daily_meal_deals d;

comment on view analyst_vm.daily_meal_deals is
  'Meal deals sold per store, UK business day and deal, from 2026-03-02 (Vita Mojo "Meal Deals Sold", synced nightly, so yesterday is here by morning and today never is). For lunchtime deals filter is_lunchtime. Only deals that sold have a row: if a store has NO rows at all on a day, that day is not synced (say so, do not report 0); if it has rows but none with is_lunchtime, it sold no lunchtime deals. Lunchtime deals first appear on 2026-11-27; before that they did not exist.';
comment on column analyst_vm.daily_meal_deals.store is 'Peckers Hitchin or Peckers Stevenage.';
comment on column analyst_vm.daily_meal_deals.business_date is 'UK trading date.';
comment on column analyst_vm.daily_meal_deals.weekday_number is '1 = Monday ... 7 = Sunday.';
comment on column analyst_vm.daily_meal_deals.meal_deal is 'Meal deal name as on the menu, trimmed.';
comment on column analyst_vm.daily_meal_deals.deals_sold is 'Number of that meal deal sold that day.';
comment on column analyst_vm.daily_meal_deals.net_sales is 'GBP net of VAT taken on that deal that day.';
comment on column analyst_vm.daily_meal_deals.is_lunchtime is 'True for the lunchtime deals (name contains "lunch"): Any Burger / Any Wrap / Any Tender / Any Wings - Lunchtime Deal, and Lunch Time 2 Piece Meal Deal.';

alter view analyst_vm.daily_meal_deals owner to postgres;
revoke all on analyst_vm.daily_meal_deals from public, anon, authenticated, service_role;
grant select on analyst_vm.daily_meal_deals to analyst_vm_reader;

-- ---------- self-check ----------
do $$
begin
  if not has_table_privilege('analyst_vm_reader', 'analyst_vm.daily_meal_deals', 'SELECT') then
    raise exception 'analyst_vm_reader cannot read analyst_vm.daily_meal_deals';
  end if;
  if has_table_privilege('analyst_vm_reader', 'analyst_vm.daily_meal_deals', 'INSERT') then
    raise exception 'analyst_vm_reader can write analyst_vm.daily_meal_deals';
  end if;
  if has_table_privilege('anon', 'analyst_vm.daily_meal_deals', 'SELECT')
     or has_table_privilege('authenticated', 'analyst_vm.daily_meal_deals', 'SELECT') then
    raise exception 'anon/authenticated can read analyst_vm.daily_meal_deals';
  end if;
  perform 1 from analyst_vm.daily_meal_deals limit 1;
end $$;

-- Ask caches the view catalogue for 24 h; drop the cached copy so the new view
-- is offered on the next question instead of tomorrow.
delete from analyst.tool_cache where tool = 'describe_analyst_views';
