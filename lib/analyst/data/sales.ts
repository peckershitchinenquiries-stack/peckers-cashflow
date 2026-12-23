import { getVMSupabaseServer } from "@/lib/vm-analytics/client";
import { shortStore } from "@/lib/vm-analytics/constants";
import {
  checkRange,
  daysBetween,
  pctOf,
  r2,
  resolveStores,
  runTool,
  todayLondon,
  addDaysIso,
} from "./common";
import type { AnalystResult, RangeInput } from "./types";

// vm_v_daily_kpi coverage begins here; nothing older exists at daily grain.
const DAILY_KPI_START = "2026-03-02";
const BY_DAY_LIMIT = 14;

type KpiRow = {
  store: string;
  business_date: string;
  net_sales: number | null;
  gross_sales: number | null;
  orders: number | null;
  delivery_net_sales: number | null;
  collection_net_sales: number | null;
  eat_in_net_sales: number | null;
  other_net_sales: number | null;
  delivery_orders: number | null;
  collection_orders: number | null;
  eat_in_orders: number | null;
  other_orders: number | null;
  new_customers: number | null;
  return_customers: number | null;
};

export type SalesFigures = {
  net_sales: number | null;
  gross_sales: number | null;
  orders: number | null;
  aov: number | null;
  delivery_net_sales: number | null;
  in_store_net_sales: number | null;
  delivery_pct: number | null;
  in_store_pct: number | null;
  delivery_orders: number | null;
  in_store_orders: number | null;
  new_customers: number | null;
  returning_customers: number | null;
  returning_pct: number | null;
  days_with_data: number;
};

export type SalesData = {
  total: SalesFigures;
  by_store: Array<{ store: string } & SalesFigures>;
  by_day?: Array<{ date: string; store: string; net_sales: number | null; gross_sales: number | null; orders: number | null }>;
};

const v = (x: number | string | null | undefined): number => Number(x ?? 0) || 0;

function figuresOf(rows: KpiRow[]): SalesFigures {
  if (rows.length === 0) {
    return {
      net_sales: null, gross_sales: null, orders: null, aov: null,
      delivery_net_sales: null, in_store_net_sales: null, delivery_pct: null, in_store_pct: null,
      delivery_orders: null, in_store_orders: null, new_customers: null, returning_customers: null,
      returning_pct: null, days_with_data: 0,
    };
  }
  let net = 0, gross = 0, orders = 0, del = 0, inStore = 0, delOrd = 0, inOrd = 0, nw = 0, ret = 0;
  for (const r of rows) {
    net += v(r.net_sales);
    gross += v(r.gross_sales);
    orders += v(r.orders);
    del += v(r.delivery_net_sales);
    inStore += v(r.collection_net_sales) + v(r.eat_in_net_sales) + v(r.other_net_sales);
    delOrd += v(r.delivery_orders);
    inOrd += v(r.collection_orders) + v(r.eat_in_orders) + v(r.other_orders);
    nw += v(r.new_customers);
    ret += v(r.return_customers);
  }
  return {
    net_sales: r2(net),
    // A day whose gross did not sync would otherwise count as £0 and understate the total.
    gross_sales: rows.some((r) => r.gross_sales == null) ? null : r2(gross),
    orders,
    aov: orders > 0 ? r2(net / orders) : null,
    delivery_net_sales: r2(del),
    in_store_net_sales: r2(inStore),
    delivery_pct: pctOf(del, net),
    in_store_pct: pctOf(inStore, net),
    delivery_orders: delOrd,
    in_store_orders: inOrd,
    new_customers: nw,
    returning_customers: ret,
    returning_pct: pctOf(ret, nw + ret),
    days_with_data: new Set(rows.map((r) => r.business_date)).size,
  };
}

/**
 * Net sales, orders, AOV, delivery vs in-store and new vs returning customers
 * for any day or date range, from Vita Mojo's daily KPI view.
 */
export async function getSales(input: RangeInput): Promise<AnalystResult<SalesData>> {
  return runTool("get_sales", async () => {
    checkRange(input.from, input.to);
    const stores = await resolveStores(input.store);
    const notes: string[] = [];
    const missing: string[] = [];

    const yesterday = addDaysIso(todayLondon(), -1);
    let to = input.to;
    if (to > yesterday) {
      to = yesterday;
      notes.push(`Today and later are not in the daily feed (it syncs overnight). Range cut to ${to}; use get_today_so_far for today.`);
    }
    let from = input.from;
    if (from < DAILY_KPI_START) {
      missing.push(`No daily sales before ${DAILY_KPI_START}; ${from} to ${addDaysIso(DAILY_KPI_START, -1)} is not covered.`);
      from = DAILY_KPI_START;
    }

    let rows: KpiRow[] = [];
    if (from <= to) {
      const { data, error } = await getVMSupabaseServer()
        .from("vm_v_daily_kpi")
        .select(
          "store, business_date, net_sales, gross_sales, orders, delivery_net_sales, collection_net_sales, eat_in_net_sales, other_net_sales, delivery_orders, collection_orders, eat_in_orders, other_orders, new_customers, return_customers",
        )
        .in("store", stores.map((s) => s.vmName))
        .gte("business_date", from)
        .lte("business_date", to)
        .order("business_date");
      if (error) throw new Error(`vm_v_daily_kpi: ${error.message}`);
      // NULL net sales means the day did not sync, not a day with no trade.
      rows = ((data ?? []) as KpiRow[]).filter((r) => r.net_sales != null);
    }

    const days = from <= to ? daysBetween(from, to) : [];
    for (const s of stores) {
      const have = new Set(rows.filter((r) => r.store === s.vmName).map((r) => r.business_date));
      const gaps = days.filter((d) => !have.has(d));
      if (gaps.length) missing.push(`${shortStore(s.vmName)}: no sales for ${gaps.join(", ")}.`);
      const noGross = rows.filter((r) => r.store === s.vmName && r.gross_sales == null).map((r) => r.business_date);
      if (noGross.length) missing.push(`${shortStore(s.vmName)}: no gross sales for ${noGross.join(", ")}, so gross is not totalled.`);
    }
    if (days.length > 1) {
      notes.push("New and returning customers are summed per day, so someone ordering on two days counts twice across a range.");
    }

    const data: SalesData = {
      total: figuresOf(rows),
      by_store: stores.map((s) => ({
        store: shortStore(s.vmName),
        ...figuresOf(rows.filter((r) => r.store === s.vmName)),
      })),
    };
    if (days.length <= BY_DAY_LIMIT) {
      data.by_day = rows.map((r) => ({
        date: r.business_date,
        store: shortStore(r.store),
        net_sales: r.net_sales == null ? null : r2(v(r.net_sales)),
        gross_sales: r.gross_sales == null ? null : r2(v(r.gross_sales)),
        orders: r.orders,
      }));
    }

    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: ["Vita Mojo daily KPI (Pro project view vm_v_daily_kpi), synced overnight"],
      units: {
        net_sales: "GBP", gross_sales: "GBP", aov: "GBP (net sales ÷ orders)",
        delivery_net_sales: "GBP", in_store_net_sales: "GBP",
        delivery_pct: "% of net sales", in_store_pct: "% of net sales",
        returning_pct: "% of customers", orders: "count",
      },
      data,
      missing,
      notes,
    };
  });
}
