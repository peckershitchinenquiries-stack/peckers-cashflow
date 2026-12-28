-- READ ONLY. Run in the Pro "peckers" project after a Xero sync.
-- One month's Xero P&L per store, with Vita Mojo net sales underneath.
-- For another month, change the date in the first line of the query.
with m as (select date '2026-11-01' as first_day),
org as (
  select t->>'tenantId' as id, initcap(t->>'tenantName') as store
  from integrations.xero_connection c
  cross join lateral jsonb_array_elements(c.tenants) t
)
select org.store, 'Xero' as source, p.section, p.account_name as line, p.row_type,
       p.amount, org.id as xero_org_id, p.id as sort
from integrations.xero_pnl p
join org on org.id = p.tenant_id
join m on p.period_start = m.first_day
where p.period_type = 'month' and p.tracking_category_id is null
union all
select k.store, 'Vita Mojo', '', 'Net sales, ' || count(k.net_sales) || ' days loaded', 'total',
       round(sum(k.net_sales)::numeric, 2), null, 9000000000
from public.vm_v_daily_kpi k
cross join m
where k.business_date::date >= m.first_day
  and k.business_date::date < (m.first_day + interval '1 month')
group by k.store
order by store, sort;
