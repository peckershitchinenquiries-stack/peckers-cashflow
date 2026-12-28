-- READ ONLY. Run in the Pro "peckers" project.
-- Every month, per store: Xero's P&L totals beside Vita Mojo net sales, to see which months to trust.
-- Vita Mojo daily sales start on 2026-03-02, so earlier months have nothing to compare with.
with org as (
  select t->>'tenantId' as id, initcap(t->>'tenantName') as store
  from integrations.xero_connection c
  cross join lateral jsonb_array_elements(c.tenants) t
),
x as (
  select org.store, p.period_start as month,
         sum(p.amount) filter (where p.row_type = 'total' and p.account_name = 'Total Income')        as xero_sales,
         sum(p.amount) filter (where p.row_type = 'total' and p.account_name = 'Total Cost of Sales') as xero_food_and_packaging,
         sum(p.amount) filter (where p.row_type = 'account' and p.account_name ilike '%commission%')  as xero_commission,
         sum(p.amount) filter (where p.row_type = 'account' and p.account_name ilike '%marketing%')   as xero_marketing,
         sum(p.amount) filter (where p.row_type = 'total' and p.account_name = 'Net Profit')          as xero_net_profit
  from integrations.xero_pnl p
  join org on org.id = p.tenant_id
  where p.period_type = 'month' and p.tracking_category_id is null
  group by org.store, p.period_start
),
v as (
  select initcap(k.store) as store,
         date_trunc('month', k.business_date::date)::date as month,
         round(sum(k.net_sales)::numeric, 2) as vitamojo_sales,
         count(k.net_sales) as vitamojo_days
  from public.vm_v_daily_kpi k
  group by 1, 2
)
select store, month, x.xero_sales, v.vitamojo_sales, v.vitamojo_days,
       round(100 * x.xero_sales / nullif(v.vitamojo_sales, 0), 0)              as xero_sales_pct_of_vm,
       x.xero_food_and_packaging,
       round(100 * x.xero_food_and_packaging / nullif(v.vitamojo_sales, 0), 1) as food_pct_of_vm_sales,
       x.xero_commission, x.xero_marketing, x.xero_net_profit
from x
full join v using (store, month)
order by store, month;
