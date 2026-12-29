-- AI Analyst / Growth Engine: Xero costs and profit, one row per store and quarter / month.
--
-- RUN IN: the Pro "peckers" Supabase project. NEVER in the PMS project.
-- Requires 002_xero_sync.sql. Creates two read-only views; no table or row changes. Safe to re-run.
--
-- Why quarters: sales and delivery commission are posted once a quarter, dated in its last month
-- (Hitchin Feb/May/Aug/Nov, Stevenage Mar/Jun/Sep/Dec), so profit only makes sense per quarter.

begin;

create or replace view integrations.xero_store_months
with (security_invoker = true) as
with org as (
  select t->>'tenantId' as tenant_id,
         case when t->>'tenantName' ilike '%hitchin%'   then 'Hitchin'
              when t->>'tenantName' ilike '%stevenage%' then 'Stevenage' end as store
  from integrations.xero_connection c
  cross join lateral jsonb_array_elements(c.tenants) t
),
lines as (
  select org.store, p.period_start as month, p.amount, p.row_type, p.account_name,
         case
           when p.row_type = 'total'                                  then 'total'
           when p.section = 'Income'                                  then 'sales'
           when p.section ilike '%income%'                            then 'other_income'
           when p.section ilike '%cost of sales%'                     then 'food'
           -- Money to the owners, and costs of the WGC site: not costs of running this store.
           when p.account_name ilike '%drawing%'                      then 'left_out'
           when p.account_name ~* '\mwgc\M'                           then 'left_out'
           when p.account_name ilike '%commission%'                   then 'commission'
           when p.account_name ilike '%marketing%'                    then 'marketing'
           when p.account_name ~* '(salar|wage|national insurance|pension|staff hire)' then 'staff'
           else 'other'
         end as bucket
  from integrations.xero_pnl p
  join org on org.tenant_id = p.tenant_id
  where p.period_type = 'month' and p.tracking_category_id is null and org.store is not null
)
select store, month,
       (month + make_interval(months => case store
          when 'Hitchin' then (14 - extract(month from month)::int) % 3
          else                (12 - extract(month from month)::int) % 3 end))::date as quarter_last_month,
       sum(amount) filter (where bucket = 'sales')                      as sales_posted,
       coalesce(sum(amount) filter (where bucket = 'other_income'), 0)  as other_income,
       coalesce(sum(amount) filter (where bucket = 'food'), 0)          as food_and_packaging,
       coalesce(sum(amount) filter (where bucket = 'commission'), 0)    as delivery_commission,
       coalesce(sum(amount) filter (where bucket = 'marketing'), 0)     as marketing,
       coalesce(sum(amount) filter (where bucket = 'staff'), 0)         as staff,
       coalesce(sum(amount) filter (where bucket = 'other'), 0)         as other_costs,
       coalesce(sum(amount) filter (where bucket = 'left_out'), 0)      as left_out_drawings_wgc,
       sum(amount) filter (where bucket = 'total' and account_name = 'Net Profit') as xero_net_profit
from lines
group by store, month;

create or replace view integrations.xero_store_quarters
with (security_invoker = true) as
with q as (
  select store, quarter_last_month,
         (quarter_last_month - interval '2 months')::date as quarter_start,
         (quarter_last_month + interval '1 month' - interval '1 day')::date as quarter_end,
         sum(sales_posted) as sales,
         max(sales_posted) filter (where month = quarter_last_month) as last_month_sales,
         sum(other_income) as other_income,
         sum(food_and_packaging) as food_and_packaging,
         sum(delivery_commission) as delivery_commission,
         sum(marketing) as marketing,
         sum(staff) as staff,
         sum(other_costs) as other_costs,
         sum(left_out_drawings_wgc) as left_out_drawings_wgc,
         sum(xero_net_profit) as xero_net_profit
  from integrations.xero_store_months
  group by store, quarter_last_month
),
vm as (
  select case when k.store ilike '%hitchin%' then 'Hitchin' else 'Stevenage' end as store,
         k.business_date::date as day, k.net_sales
  from public.vm_v_daily_kpi k
  where k.net_sales is not null
),
j as (
  select q.*,
         (select round(sum(vm.net_sales)::numeric, 2) from vm
           where vm.store = q.store and vm.day between q.quarter_start and q.quarter_end) as vm_sales,
         (select count(*) from vm
           where vm.store = q.store and vm.day between q.quarter_start and q.quarter_end) as vm_days
  from q
),
k as (
  select j.*,
         case when quarter_end < date '2025-10-01'        then 'not usable: books incomplete'
              when quarter_end >= current_date            then 'open: quarter not finished'
              when coalesce(last_month_sales, 0) <= 0     then 'waiting: sales not posted yet'
              else 'complete' end as status
  from j
)
select store, quarter_start, quarter_end,
       status, sales,
       -- Only when Vita Mojo covers the quarter; a few closed or unsynced days are allowed.
       case when vm_days >= (quarter_end - quarter_start) - 3 then vm_sales end as vitamojo_sales,
       food_and_packaging, delivery_commission, marketing, staff, other_costs,
       case when status = 'complete' then
         sales + other_income - food_and_packaging - delivery_commission - marketing - staff - other_costs
       end as store_profit,
       left_out_drawings_wgc,
       case when status = 'complete' then
         round(100 * food_and_packaging / sales, 1) end as food_pct,
       case when status = 'complete' then
         round(100 * delivery_commission / sales, 1) end as commission_pct,
       case when status = 'complete' then
         round(100 * marketing / sales, 1) end as marketing_pct,
       -- 0.00 means every Xero line landed in exactly one column.
       coalesce(sales, 0) + other_income - food_and_packaging - delivery_commission - marketing - staff
         - other_costs - left_out_drawings_wgc - xero_net_profit as check_should_be_zero
from k;

revoke all on integrations.xero_store_months, integrations.xero_store_quarters from public, anon, authenticated;
grant select on integrations.xero_store_months, integrations.xero_store_quarters to service_role;

commit;

select * from integrations.xero_store_quarters order by store, quarter_start;
