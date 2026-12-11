-- =============================================================
-- 004 — AI Analyst: read-only VM Analytics views + a read-only login (Update 305)
--
-- RUN IN: the Pro "peckers" project (the one at NEXT_PUBLIC_VM_SUPABASE_URL,
-- which holds the vm_* sales tables and the `analyst` schema used by Ask).
-- NOT in PMS. This is the analytics twin of PMS migrations 077/078.
--
-- Gives Ask's free-question SQL tool (run_readonly_query, database "vm") a
-- narrow, plain-English window onto Vita Mojo sales: daily, hourly, weekday,
-- daypart, channel, products, categories, meal deals, new launches, store
-- comparison, delivery platforms, year-on-year and loyalty.
--
-- What it creates, and nothing else:
--   * schema analyst_vm with views over existing vm_* tables/views, owned by
--     postgres. A view runs with its owner's rights, so the reader needs NO
--     grant on any table in public.
--   * role analyst_vm_reader: LOGIN, no password here (set it yourself with
--     ALTER ROLE in the SQL editor; never commit it), read-only by default,
--     5 s statement timeout, search_path analyst_vm. USAGE on analyst_vm and
--     SELECT on its views, nothing else.
--
-- It does NOT change any existing table, row, view, policy, function or grant.
--
-- Who can see these views: only analyst_vm_reader. anon / authenticated /
-- service_role are revoked, and analyst_vm is NOT added to the API's exposed
-- schemas. The only caller is the admin-guarded Ask server code.
--
-- Left out on purpose: anything per customer (uuids, emails, phone numbers,
-- per-customer loyalty rows), the Ask storage (`analyst` schema), the Xero
-- tables (`integrations` schema), ingest bookkeeping (source_file, ingested_at),
-- and views that time out under 5 s (attachment rates, loyalty points,
-- vm_v_category_performance).
--
-- Units, everywhere: money is GBP NET of VAT unless a column says gross;
-- percentages are 0–100 and TRUNCATED (never rounded) to 2 decimals; dates are
-- UK business dates; weeks run Monday–Sunday and are keyed by week_start
-- (the Monday).
--
-- Idempotent: safe to re-run. The SQL editor runs the whole file as one
-- transaction, so if the self-check at the bottom fails nothing is kept.
-- =============================================================

create schema if not exists analyst_vm;
comment on schema analyst_vm is
  'Read-only, plain-English Vita Mojo sales views for the AI Analyst. Money is GBP net unless a column says gross; percentages are 0-100 and truncated to 2 decimals unless a column says it is a 0-1 fraction. Nothing per customer.';

-- ---------- weeks ----------
create or replace view analyst_vm.weeks as
select w.week_start::date as week_start, w.week_end::date as week_end
from public.vm_v_available_weeks w;

comment on view analyst_vm.weeks is
  'Completed Monday-Sunday weeks loaded from Vita Mojo (synced weekly, so the current week is not here until it ends). Use it to check a week exists before reading the weekly views.';

-- ---------- weekly_sales ----------
create or replace view analyst_vm.weekly_sales as
with base as (
  select e.store, e.week_start::date as week_start, e.week_end::date as week_end,
         e.net_sales::numeric as net_sales,
         e.number_of_orders::numeric as orders,
         e.customer_count::numeric as customers,
         e.new_customer_count::numeric as new_customers,
         e.return_customer_count::numeric as returning_customers,
         e.delivery_sales_amount::numeric as delivery_net_sales,
         e.collection_sales_amount::numeric as collection_net_sales,
         e.eat_in_sales_amount::numeric as eat_in_net_sales
  from public.vm_v_exec_dashboard_with_wow e
), lagged as (
  select b.*,
         lag(b.week_start) over w as prev_week_start,
         lag(b.net_sales)  over w as prev_net_sales,
         lag(b.orders)     over w as prev_orders
  from base b
  window w as (partition by b.store order by b.week_start)
)
select store, week_start, week_end, net_sales, orders,
       case when orders > 0 then trunc(net_sales / orders, 2) end as aov,
       customers, new_customers, returning_customers,
       delivery_net_sales, collection_net_sales, eat_in_net_sales,
       collection_net_sales + eat_in_net_sales as in_store_net_sales,
       case when net_sales > 0 then trunc(100 * delivery_net_sales / net_sales, 2) end as delivery_pct,
       case when net_sales > 0 then trunc(100 * (collection_net_sales + eat_in_net_sales) / net_sales, 2) end as in_store_pct,
       case when prev_week_start = week_start - 7 and prev_net_sales > 0
            then trunc(100 * (net_sales - prev_net_sales) / prev_net_sales, 2) end as net_sales_wow_pct,
       case when prev_week_start = week_start - 7 and prev_orders > 0
            then trunc(100 * (orders - prev_orders) / prev_orders, 2) end as orders_wow_pct
from lagged;

comment on view analyst_vm.weekly_sales is
  'One row per store per completed week, as the Executive dashboard: net sales, orders, AOV, customers, delivery vs in-store. There is no combined row: sum() the two stores and recompute AOV/percentages from the sums.';
comment on column analyst_vm.weekly_sales.store is 'Peckers Hitchin or Peckers Stevenage.';
comment on column analyst_vm.weekly_sales.net_sales is 'GBP, net of VAT.';
comment on column analyst_vm.weekly_sales.aov is 'GBP, net_sales / orders, truncated to 2 decimals.';
comment on column analyst_vm.weekly_sales.customers is 'Distinct identified customers that week (new + returning). Guests without an account are not counted.';
comment on column analyst_vm.weekly_sales.in_store_net_sales is 'GBP: collection (click & collect, takeaway) + eat-in (kiosk, till eat-in).';
comment on column analyst_vm.weekly_sales.delivery_pct is 'Delivery net sales as % of net sales (0-100).';
comment on column analyst_vm.weekly_sales.net_sales_wow_pct is '% change against the week before; null if that week is missing.';

-- ---------- weekly_channel_sales ----------
-- The raw channel tables store amounts as TEXT; the cleanup mirrors vm_num()
-- and numOf() in lib/vm-analytics/queries.ts.
create or replace view analyst_vm.weekly_channel_sales as
with s as (
  select store, week_start::date as week_start, channel,
         sum(nullif(regexp_replace(coalesce(net_sales, ''), '[^0-9.]', '', 'g'), '')::numeric) as net_sales
  from public.vm_net_sales_by_channel
  group by 1, 2, 3
), o as (
  select store, week_start::date as week_start, channel,
         sum(nullif(regexp_replace(coalesce(number_of_orders, ''), '[^0-9.]', '', 'g'), '')::numeric) as orders
  from public.vm_orders_by_channel
  group by 1, 2, 3
)
select coalesce(s.store, o.store) as store,
       coalesce(s.week_start, o.week_start) as week_start,
       coalesce(s.channel, o.channel) as channel,
       case when coalesce(s.channel, o.channel) in ('Own Delivery', 'Deliveroo', 'Uber Eats', 'Just Eat')
            then 'delivery' else 'in_store' end as channel_group,
       case when coalesce(s.channel, o.channel) in ('Deliveroo', 'Uber Eats', 'Just Eat')
            then 'aggregator' when coalesce(s.channel, o.channel) = 'Own Delivery' then 'own_delivery'
            else 'in_store' end as delivery_type,
       s.net_sales, o.orders,
       case when o.orders > 0 then trunc(s.net_sales / o.orders, 2) end as aov
from s full join o on o.store = s.store and o.week_start = s.week_start and o.channel = s.channel;

comment on view analyst_vm.weekly_channel_sales is
  'Net sales and orders per store, week and sales channel (Own Delivery, Deliveroo, Uber Eats, Just Eat, Click & Collect, Kiosk, Till (eat-in), Till (takeaway)). For calendar months or odd date ranges use daily_channel_sales.';
comment on column analyst_vm.weekly_channel_sales.channel_group is 'delivery (own delivery + Deliveroo/Uber Eats/Just Eat) or in_store.';
comment on column analyst_vm.weekly_channel_sales.delivery_type is 'aggregator (Deliveroo/Uber Eats/Just Eat), own_delivery, or in_store.';
comment on column analyst_vm.weekly_channel_sales.net_sales is 'GBP net.';
comment on column analyst_vm.weekly_channel_sales.orders is 'Order count.';

-- ---------- daily_sales ----------
create or replace view analyst_vm.daily_sales as
select k.store, k.business_date,
       trim(to_char(k.business_date, 'Day')) as weekday,
       extract(isodow from k.business_date)::int as weekday_number,
       (k.business_date - (extract(isodow from k.business_date)::int - 1)) as week_start,
       k.net_sales, k.gross_sales, k.orders,
       case when k.orders > 0 then trunc(k.net_sales / k.orders, 2) end as aov,
       k.delivery_net_sales,
       coalesce(k.collection_net_sales, 0) + coalesce(k.eat_in_net_sales, 0) + coalesce(k.other_net_sales, 0) as in_store_net_sales,
       k.delivery_orders,
       coalesce(k.collection_orders, 0) + coalesce(k.eat_in_orders, 0) + coalesce(k.other_orders, 0) as in_store_orders,
       k.new_customers, k.return_customers as returning_customers
from public.vm_v_daily_kpi k
where k.net_sales is not null;

comment on view analyst_vm.daily_sales is
  'One row per store per trading day from 2026-03-02, synced overnight (today is never here). Use for any day, weekday or calendar-month question. A missing day means it did not sync, not that the store took nothing.';
comment on column analyst_vm.daily_sales.business_date is 'UK trading date.';
comment on column analyst_vm.daily_sales.weekday_number is '1 = Monday ... 7 = Sunday.';
comment on column analyst_vm.daily_sales.net_sales is 'GBP net of VAT.';
comment on column analyst_vm.daily_sales.gross_sales is 'GBP gross (before discounts/VAT). Do not mix with net.';
comment on column analyst_vm.daily_sales.new_customers is 'Per day: someone ordering on two days counts on both, so do not sum across days as "customers".';

-- ---------- daily_channel_sales ----------
create or replace view analyst_vm.daily_channel_sales as
with s as (
  select store, week_start::date as business_date, channel,
         sum(nullif(regexp_replace(coalesce(net_sales, ''), '[^0-9.]', '', 'g'), '')::numeric) as net_sales
  from public.vm_daily_net_sales_by_channel_raw
  group by 1, 2, 3
), o as (
  select store, week_start::date as business_date, channel,
         sum(nullif(regexp_replace(coalesce(number_of_orders, ''), '[^0-9.]', '', 'g'), '')::numeric) as orders
  from public.vm_daily_orders_by_channel_raw
  group by 1, 2, 3
)
select coalesce(s.store, o.store) as store,
       coalesce(s.business_date, o.business_date) as business_date,
       (coalesce(s.business_date, o.business_date) - (extract(isodow from coalesce(s.business_date, o.business_date))::int - 1)) as week_start,
       coalesce(s.channel, o.channel) as channel,
       case when coalesce(s.channel, o.channel) in ('Own Delivery', 'Deliveroo', 'Uber Eats', 'Just Eat')
            then 'delivery' else 'in_store' end as channel_group,
       s.net_sales, o.orders
from s full join o on o.store = s.store and o.business_date = s.business_date and o.channel = s.channel;

comment on view analyst_vm.daily_channel_sales is
  'Net sales and orders per store, day and channel. Net sales from 2026-03-02, ORDERS ONLY FROM 2026-07-01 (orders is null before that; say so rather than treating it as 0). Synced overnight.';
comment on column analyst_vm.daily_channel_sales.business_date is 'UK trading date.';
comment on column analyst_vm.daily_channel_sales.net_sales is 'GBP net.';
comment on column analyst_vm.daily_channel_sales.orders is 'Order count; null before 2026-07-01.';

-- ---------- hourly_sales ----------
create or replace view analyst_vm.hourly_sales as
select h.store, h.business_date,
       trim(to_char(h.business_date, 'Day')) as weekday,
       (h.business_date - (extract(isodow from h.business_date)::int - 1)) as week_start,
       h.hour, h.net_sales
from public.vm_v_daily_net_sales_by_hour h;

comment on view analyst_vm.hourly_sales is
  'Net sales per store, day and clock hour, from 2026-03-02. hour = 12 means 12:00-12:59, so "12:00 to 14:00" is hour in (12, 13). No order counts at this grain (see hourly_sales_weekly).';
comment on column analyst_vm.hourly_sales.hour is 'Hour of the day, 0-23, UK local time; the hour starting then.';
comment on column analyst_vm.hourly_sales.net_sales is 'GBP net.';

-- ---------- hourly_sales_weekly ----------
create or replace view analyst_vm.hourly_sales_weekly as
select h.store, h.week_start::date as week_start, h.hour, h.orders, h.net_sales,
       case when h.orders > 0 then trunc(h.net_sales / h.orders, 2) end as aov
from public.vm_v_hourly_net_activity h;

comment on view analyst_vm.hourly_sales_weekly is
  'Orders and net sales per store and clock hour, summed over a whole week (the Daypart dashboard''s hourly table).';
comment on column analyst_vm.hourly_sales_weekly.net_sales is 'GBP net, whole week for that hour.';

-- ---------- daypart_sales ----------
create or replace view analyst_vm.daypart_sales as
select d.store, d.week_start::date as week_start, d.daypart, d.daypart_rank,
       d.channel_group, d.channel_name as channel, d.orders::numeric as orders, d.net_sales
from public.vm_v_daypart_channel_detail d;

comment on view analyst_vm.daypart_sales is
  'Orders and net sales per store, week, daypart and channel. Dayparts: Lunch (11-2pm), Afternoon (2-5pm), Dinner (5-8pm), Night (8-12pm); rank 1 (morning) is ignored by the dashboard. Sum over channels for a daypart total.';
comment on column analyst_vm.daypart_sales.channel_group is 'delivery or in_store.';
comment on column analyst_vm.daypart_sales.net_sales is 'GBP net.';

-- ---------- product_sales ----------
create or replace view analyst_vm.product_sales as
select p.store, p.week_start::date as week_start, p.item_name,
       case when lower(p.category) = 'churros' then 'Desserts' else p.category end as category,
       p.units_sold, p.net_sales,
       lower(coalesce(p.category, '')) in ('drinks', 'sauces', 'sides', 'fries') as is_drink_side_or_sauce
from public.vm_v_product_category_net p;

comment on view analyst_vm.product_sales is
  'Units and net sales per store, week and menu item, with its menu category (the Product Performance dashboard). For a "top products" list prefer the get_top_products tool, which applies the dashboard''s exclusions.';
comment on column analyst_vm.product_sales.category is 'Menu category (Churros is folded into Desserts, as on the dashboard). "Uncategorised" is a data-quality bucket.';
comment on column analyst_vm.product_sales.net_sales is 'GBP net.';
comment on column analyst_vm.product_sales.is_drink_side_or_sauce is 'True for drinks, sauces, sides and fries, which the dashboard leaves out of item rankings.';

-- ---------- meal_deals ----------
create or replace view analyst_vm.meal_deals as
select m.store, m.week_start::date as week_start, trim(m.meal_deal_name) as meal_deal,
       sum(nullif(regexp_replace(coalesce(m.no_of_meal_deals, ''), '[^0-9.]', '', 'g'), '')::numeric) as deals_sold,
       sum(nullif(regexp_replace(coalesce(m.net_sales, ''), '[^0-9.]', '', 'g'), '')::numeric) as net_sales
from public.vm_meal_deals_sold m
group by 1, 2, 3;

comment on view analyst_vm.meal_deals is
  'Meal deals sold per store, week and deal (Vita Mojo "Meal Deals Sold" report). Sum deals_sold for "how many meal deals did we sell".';
comment on column analyst_vm.meal_deals.deals_sold is 'Number of that meal deal sold.';
comment on column analyst_vm.meal_deals.net_sales is 'GBP net taken on that deal.';

-- ---------- meal_deal_baskets ----------
create or replace view analyst_vm.meal_deal_baskets as
select m.store, m.week_start::date as week_start, m.deal_baskets, m.prev_deal_baskets, m.deal_baskets_delta
from public.vm_v_meal_deals m;

comment on view analyst_vm.meal_deal_baskets is
  'Orders (baskets) containing at least one meal deal, per store and week, with the week before (Weekly Exception report). A basket with two deals counts once.';

-- ---------- meal_deals_by_channel ----------
create or replace view analyst_vm.meal_deals_by_channel as
select l.store, l.week_start::date as week_start, l.channel_group, l.channel_name as channel,
       l.deal_baskets, l.net_sales
from public.vm_v_lunch_deals_channel_detail l;

comment on view analyst_vm.meal_deals_by_channel is
  'Meal-deal baskets and their net sales per store, week and channel.';
comment on column analyst_vm.meal_deals_by_channel.net_sales is 'GBP net of the whole baskets that contained a deal.';

-- ---------- new_launches ----------
create or replace view analyst_vm.new_launches as
select n.item_name, n.display_name, n.launch_date
from public.vm_new_launches n;

comment on view analyst_vm.new_launches is
  'The curated new-launch list: each raw till item_name and the launch it belongs to (display_name). Several item names can map to one launch. Join to product_sales on item_name (ignore case and spaces); the get_new_launches tool does this the dashboard way.';

-- ---------- store_comparison ----------
create or replace view analyst_vm.store_comparison as
select c.store, c.week_start::date as week_start, c.gross_sales, c.net_sales,
       c.total_orders as orders,
       case when c.total_orders > 0 then trunc(c.net_sales / c.total_orders, 2) end as aov_net,
       c.new_customers, c.repeat_customers, c.total_customers, c.delivery_mix_pct
from public.vm_v_store_comparison c;

comment on view analyst_vm.store_comparison is
  'Side-by-side store figures per week (Store Comparison dashboard). Customer counts here come from the per-order customer report and differ from weekly_sales.customers.';
comment on column analyst_vm.store_comparison.gross_sales is 'GBP gross.';
comment on column analyst_vm.store_comparison.net_sales is 'GBP net.';
comment on column analyst_vm.store_comparison.aov_net is 'GBP net_sales / orders.';
comment on column analyst_vm.store_comparison.delivery_mix_pct is 'Delivery share of net sales, 0-100, rounded to 1 decimal by Vita Mojo.';

-- ---------- delivery_platforms ----------
create or replace view analyst_vm.delivery_platforms as
select d.store, d.week_start::date as week_start, d.platform, d.bucket, d.orders,
       d.gross_sales, d.net_sales,
       case when d.orders > 0 then trunc(d.net_sales / d.orders, 2) end as aov_net,
       d.revenue_share_pct, d.orders_share_pct
from public.vm_v_delivery_mix d;

comment on view analyst_vm.delivery_platforms is
  'Orders and sales per store, week and platform (Own Delivery, Deliveroo, Uber Eats, Just Eat, In-store) from the Delivery dashboard.';
comment on column analyst_vm.delivery_platforms.revenue_share_pct is 'Share of the store''s week, 0-100, rounded to 1 decimal by Vita Mojo.';

-- ---------- yoy_weekly ----------
-- CLAUDE.md rule: on vm_yoy_*, revenue is ONLY in the *_sales columns. The
-- unsuffixed channel columns were overwritten with EPOS ORDER COUNTS by
-- supabase_yoy_epos.sql, so they are renamed *_orders here.
create or replace view analyst_vm.yoy_weekly as
-- Columns are listed, never y.*: the three tables were built separately and
-- need not share a column order.
with src as (
  select 'Peckers Hitchin'::text as store,
         week_commencing, total_sales, delivery_sales, in_store_sales, own_delivery_sales, aggregate_sales,
         delivery_pct, in_store_pct, total_orders, total_customers, new_customers, return_customers,
         own_delivery, deliveroo, uber_eats, just_eat, click_collect, kiosk, till_eat_in, till_takeaway,
         deliveroo_sales, uber_eats_sales, just_eat_sales, click_collect_sales, kiosk_sales,
         till_eat_in_sales, till_takeaway_sales
  from public.vm_yoy_hitchin
  union all
  select 'Peckers Stevenage'::text,
         week_commencing, total_sales, delivery_sales, in_store_sales, own_delivery_sales, aggregate_sales,
         delivery_pct, in_store_pct, total_orders, total_customers, new_customers, return_customers,
         own_delivery, deliveroo, uber_eats, just_eat, click_collect, kiosk, till_eat_in, till_takeaway,
         deliveroo_sales, uber_eats_sales, just_eat_sales, click_collect_sales, kiosk_sales,
         till_eat_in_sales, till_takeaway_sales
  from public.vm_yoy_stevenage
  union all
  select 'Both stores'::text,
         week_commencing, total_sales, delivery_sales, in_store_sales, own_delivery_sales, aggregate_sales,
         delivery_pct, in_store_pct, total_orders, total_customers, new_customers, return_customers,
         own_delivery, deliveroo, uber_eats, just_eat, click_collect, kiosk, till_eat_in, till_takeaway,
         deliveroo_sales, uber_eats_sales, just_eat_sales, click_collect_sales, kiosk_sales,
         till_eat_in_sales, till_takeaway_sales
  from public.vm_yoy_both_stores
)
select store, week_commencing::date as week_start,
       total_sales as net_sales, delivery_sales as delivery_net_sales, in_store_sales as in_store_net_sales,
       own_delivery_sales as own_delivery_net_sales, aggregate_sales as aggregator_net_sales,
       delivery_pct, in_store_pct,
       total_orders as orders, total_customers as customers, new_customers, return_customers as returning_customers,
       own_delivery as own_delivery_orders, deliveroo as deliveroo_orders, uber_eats as uber_eats_orders,
       just_eat as just_eat_orders, click_collect as click_collect_orders, kiosk as kiosk_orders,
       till_eat_in as till_eat_in_orders, till_takeaway as till_takeaway_orders,
       deliveroo_sales as deliveroo_net_sales, uber_eats_sales as uber_eats_net_sales,
       just_eat_sales as just_eat_net_sales, click_collect_sales as click_collect_net_sales,
       kiosk_sales as kiosk_net_sales, till_eat_in_sales as till_eat_in_net_sales,
       till_takeaway_sales as till_takeaway_net_sales
from src;

comment on view analyst_vm.yoy_weekly is
  'Historical weeks for year-on-year comparison (imported). The same week last year is week_start minus 364 days. store is Peckers Hitchin, Peckers Stevenage or Both stores (a real combined row). Prefer the get_year_on_year / get_week_comparison tools.';
comment on column analyst_vm.yoy_weekly.net_sales is 'GBP net, whole week.';
comment on column analyst_vm.yoy_weekly.deliveroo_orders is 'ORDER COUNT, not money. All *_orders columns are order counts.';
comment on column analyst_vm.yoy_weekly.deliveroo_net_sales is 'GBP net. All *_net_sales channel columns are money; null means that week''s channel revenue was never loaded (compare orders instead and say so).';
comment on column analyst_vm.yoy_weekly.delivery_pct is 'Delivery share of net sales, 0-100.';

-- ---------- loyalty ----------
create or replace view analyst_vm.loyalty_member_sales as
select l.store, l.week_start::date as week_start, l.pre_launch, l.total_orders, l.total_net_sales,
       l.member_orders, l.member_net_sales, l.member_customers, l.returning_members,
       l.non_member_orders, l.non_member_net_sales, l.member_order_share,
       l.member_aov, l.non_member_aov, l.member_repeat_rate, l.discounted_orders
from public.vm_v_loyalty_member_sales l;

comment on view analyst_vm.loyalty_member_sales is
  'Loyalty members'' orders and sales per week. store includes an "All stores" row (use it for combined figures; do not add the two stores, a member can shop at both). Loyalty launched week of 2026-04-13; pre_launch rows are before that.';
comment on column analyst_vm.loyalty_member_sales.member_customers is 'Distinct loyalty members who ordered that week ("loyalty customers").';
comment on column analyst_vm.loyalty_member_sales.member_order_share is 'Member orders as a FRACTION of all orders, 0-1 (0.29 = 29%). Multiply by 100 for a percentage.';
comment on column analyst_vm.loyalty_member_sales.member_repeat_rate is 'Fraction 0-1 (0.78 = 78%) of that week''s ordering members who were already members in an earlier week (returning_members / member_customers).';
comment on column analyst_vm.loyalty_member_sales.member_net_sales is 'GBP net.';

create or replace view analyst_vm.loyalty_signups as
select l.store, l.week_start::date as week_start, l.pre_launch, l.signups, l.prev_signups, l.cumulative_signups
from public.vm_v_loyalty_signups l;

comment on view analyst_vm.loyalty_signups is
  'New loyalty sign-ups per week and the running total. store includes "All stores".';

create or replace view analyst_vm.loyalty_member_base as
select l.store, l.week_start::date as week_start, l.as_of, l.total_members, l.active_members,
       l.active_30d_members, l.lapsed_members, l.points_liability
from public.vm_v_loyalty_member_base l;

comment on view analyst_vm.loyalty_member_base is
  'Snapshot of the loyalty member base per week (from 2026-10-05): total, active, active in the last 30 days, lapsed. store includes "All stores".';
comment on column analyst_vm.loyalty_member_base.points_liability is 'Points held by members (points, not GBP).';

create or replace view analyst_vm.loyalty_rewards as
select l.store, l.week_start::date as week_start, l.reward_label, l.redemptions, l.reward_cost, l.net_sales
from public.vm_v_loyalty_rewards_weekly l;

comment on view analyst_vm.loyalty_rewards is
  'Loyalty rewards redeemed per week and reward. store includes "All stores".';
comment on column analyst_vm.loyalty_rewards.reward_cost is 'GBP value given away.';

-- ---------- weekly_cost_inputs ----------
create or replace view analyst_vm.weekly_cost_inputs as
select w.store, w.week_start_iso::date as week_start, w.cogs, w.packaging_costs, w.marketing,
       w.labour_cost, w.occupancy_cost, w.aggregator_costs, w.gross_margin_budget_pct, w.labour_budget_pct
from public.weekly_summary_inputs w;

comment on view analyst_vm.weekly_cost_inputs is
  'Costs a manager typed into the Weekly Summary dashboard per store and week (GBP). Often blank; a missing row means nothing was entered, not zero cost. For profit prefer the get_weekly_profit tool (PMS Weekly Report).';

-- ---------- ownership and grants ----------
do $$
declare
  v record;
begin
  for v in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'analyst_vm' and c.relkind = 'v'
  loop
    execute format('alter view analyst_vm.%I owner to postgres', v.relname);
  end loop;
end $$;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'analyst_vm_reader') then
    create role analyst_vm_reader login noinherit nocreatedb nocreaterole nosuperuser noreplication nobypassrls connection limit 10;
  end if;
end $$;

-- Its attributes are set by CREATE ROLE above and verified by the self-check below. Not re-stated with
-- ALTER ROLE: on Supabase the SQL editor's postgres user is not a superuser, and Postgres refuses a
-- non-superuser naming SUPERUSER / REPLICATION / BYPASSRLS in ALTER ROLE, even to turn them off.
alter role analyst_vm_reader set default_transaction_read_only = on;
alter role analyst_vm_reader set statement_timeout = '5s';
alter role analyst_vm_reader set idle_in_transaction_session_timeout = '10s';
alter role analyst_vm_reader set search_path = analyst_vm;

revoke all on schema analyst_vm from public, anon, authenticated, service_role;
revoke all on all tables in schema analyst_vm from public, anon, authenticated, service_role;
grant usage on schema analyst_vm to analyst_vm_reader;
grant select on all tables in schema analyst_vm to analyst_vm_reader;

-- Explicit, though it holds none: nothing elsewhere for the reader.
revoke all on all tables in schema public from analyst_vm_reader;
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'analyst') then
    execute 'revoke all on schema analyst from analyst_vm_reader';
    execute 'revoke all on all tables in schema analyst from analyst_vm_reader';
  end if;
  if exists (select 1 from pg_namespace where nspname = 'integrations') then
    execute 'revoke all on schema integrations from analyst_vm_reader';
    execute 'revoke all on all tables in schema integrations from analyst_vm_reader';
  end if;
end $$;

-- ---------- self-check: fail (and roll everything back) if the reader can reach or write anything else ----------
do $$
declare
  bad text;
begin
  -- 1. The role itself carries no power.
  if exists (
    select 1 from pg_roles where rolname = 'analyst_vm_reader'
      and (rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls or rolinherit)
  ) then
    raise exception 'analyst_vm_reader must not be superuser, create roles/databases, replicate, bypass RLS or inherit';
  end if;

  if exists (select 1 from pg_auth_members m join pg_roles r on r.oid = m.member where r.rolname = 'analyst_vm_reader') then
    raise exception 'analyst_vm_reader must not be a member of any other role';
  end if;

  if not exists (
    select 1 from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
    where r.rolname = 'analyst_vm_reader' and s.setdatabase = 0
      and 'default_transaction_read_only=on' = any (s.setconfig)
  ) then
    raise exception 'analyst_vm_reader is not read-only by default';
  end if;

  -- 2. Nothing readable or writable outside analyst_vm.
  select string_agg(n.nspname || '.' || c.relname || ' (' || p.priv || ')', ', ')
    into bad
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) as p(priv)
  where c.relkind in ('r', 'p', 'v', 'm', 'f')
    and n.nspname not in ('pg_catalog', 'information_schema', 'analyst_vm')
    and n.nspname not like 'pg_toast%'
    -- A table in a schema the reader has no USAGE on is unreachable whatever its grants.
    and has_schema_privilege('analyst_vm_reader', n.oid, 'USAGE')
    -- Postgres grants this extension view to PUBLIC; it shows a role only its own statements.
    and not (p.priv = 'SELECT' and c.relname in ('pg_stat_statements', 'pg_stat_statements_info'))
    and has_table_privilege('analyst_vm_reader', c.oid, p.priv);
  if bad is not null then
    raise exception 'analyst_vm_reader can reach objects outside analyst_vm: %. Something there is granted to PUBLIC; tell the developer before going further.', bad;
  end if;

  -- 3. The Ask storage and the Xero tables are unreachable, whatever their table grants.
  if exists (select 1 from pg_namespace where nspname in ('analyst', 'integrations')
             and has_schema_privilege('analyst_vm_reader', oid, 'USAGE')) then
    raise exception 'analyst_vm_reader has USAGE on the analyst or integrations schema';
  end if;

  -- 4. No write rights inside analyst_vm, and the views are views.
  select string_agg(c.relname || ' (' || p.priv || ')', ', ')
    into bad
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'analyst_vm'
  cross join (values ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) as p(priv)
  where has_table_privilege('analyst_vm_reader', c.oid, p.priv);
  if bad is not null then
    raise exception 'analyst_vm_reader has write rights in analyst_vm: %', bad;
  end if;

  if exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'analyst_vm' and c.relkind <> 'v') then
    raise exception 'analyst_vm must hold views only';
  end if;

  -- 5. It cannot create objects in any schema.
  select string_agg(n.nspname, ', ')
    into bad
  from pg_namespace n
  where n.nspname not like 'pg_toast%' and n.nspname not like 'pg_temp%'
    and has_schema_privilege('analyst_vm_reader', n.oid, 'CREATE');
  if bad is not null then
    raise exception 'analyst_vm_reader can CREATE in schema(s): %', bad;
  end if;

  -- 6. Nobody else gets in through these views.
  if exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'analyst_vm'
    where has_table_privilege('anon', c.oid, 'SELECT') or has_table_privilege('authenticated', c.oid, 'SELECT')
  ) then
    raise exception 'anon/authenticated can read analyst_vm views';
  end if;

  -- 7. Every view still answers (catches a renamed source column now, not in a chat).
  perform 1 from analyst_vm.weeks limit 1;
  perform 1 from analyst_vm.weekly_sales limit 1;
  perform 1 from analyst_vm.weekly_channel_sales limit 1;
  perform 1 from analyst_vm.yoy_weekly limit 1;
end $$;

-- After running: set the password (pick a long random one, keep it out of git),
--   alter role analyst_vm_reader with password '<a long random password>';
-- then put the transaction-pooler URL (port 6543, user analyst_vm_reader.<project-ref>)
-- into ANALYST_VM_DB_URL.
