// Meal deals per day (lunchtime deals included) from vm-extractor's nightly
// "Meal Deals Sold" pull. The weekly get_meal_deals cannot say which day a deal
// sold on; this can, for any past day from 2026-03-02.
import { getVMSupabaseServer } from "@/lib/vm-analytics/client";
import { shortStore } from "@/lib/vm-analytics/constants";
import { addDaysIso, checkRange, daysBetween, r2, resolveStores, runTool, todayLondon } from "./common";
import type { AnalystResult, RangeInput } from "./types";

const DAILY_MEAL_DEALS_START = "2026-03-02";
const LUNCH_DEALS_START = "2026-11-27";
const BY_DAY_LIMIT = 31;
const PAGE = 1000;

type Row = { store: string; business_date: string; meal_deal_name: string; deals_sold: number | null; net_sales: number | string | null; is_lunchtime: boolean };

type Subtotal = { deals_sold: number; net_sales: number; by_store: Record<string, { deals_sold: number; net_sales: number }> };

export type DailyMealDealsData = {
  from: string;
  to: string;
  stores: string[];
  lunchtime: Subtotal;
  all_deals: Subtotal;
  deals: Array<{ meal_deal: string; is_lunchtime: boolean; deals_sold: number; net_sales: number; by_store: Record<string, number> }>;
  /** One row per date; the both-store totals are null when any store did not sync that day. */
  by_day?: Array<{
    date: string;
    deals_sold: number | null;
    lunchtime_deals: number | null;
    by_store: Record<string, { synced: boolean; deals_sold: number; lunchtime_deals: number; lunchtime_net_sales: number }>;
  }>;
};

const v = (x: number | string | null | undefined): number => Number(x ?? 0) || 0;

function subtotal(rows: Row[], stores: string[]): Subtotal {
  const by_store: Subtotal["by_store"] = {};
  for (const s of stores) by_store[s] = { deals_sold: 0, net_sales: 0 };
  let sold = 0, net = 0;
  for (const r of rows) {
    const s = by_store[shortStore(r.store)];
    s.deals_sold += v(r.deals_sold);
    s.net_sales += v(r.net_sales);
    sold += v(r.deals_sold);
    net += v(r.net_sales);
  }
  for (const s of Object.values(by_store)) s.net_sales = r2(s.net_sales);
  return { deals_sold: sold, net_sales: r2(net), by_store };
}

async function fetchRows(stores: string[], from: string, to: string): Promise<Row[]> {
  const out: Row[] = [];
  for (let page = 0; page < 20; page++) {
    const { data, error } = await getVMSupabaseServer()
      .from("vm_v_daily_meal_deals")
      .select("store, business_date, meal_deal_name, deals_sold, net_sales, is_lunchtime")
      .in("store", stores)
      .gte("business_date", from)
      .lte("business_date", to)
      .order("business_date")
      .order("store")
      .order("meal_deal_name")
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw new Error(`vm_v_daily_meal_deals: ${error.message}`);
    const rows = (data ?? []) as Row[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
  throw new Error("vm_v_daily_meal_deals: more rows than expected; narrow the range.");
}

export async function getDailyMealDeals(input: RangeInput): Promise<AnalystResult<DailyMealDealsData>> {
  return runTool("get_daily_meal_deals", async () => {
    checkRange(input.from, input.to);
    const stores = await resolveStores(input.store);
    const names = stores.map((s) => shortStore(s.vmName));
    const notes: string[] = [];
    const missing: string[] = [];

    const yesterday = addDaysIso(todayLondon(), -1);
    let to = input.to;
    if (to > yesterday) {
      to = yesterday;
      notes.push(`Today and later are not in the daily feed (it syncs overnight). Range cut to ${to}.`);
    }
    let from = input.from;
    if (from < DAILY_MEAL_DEALS_START) {
      missing.push(`No daily meal deals before ${DAILY_MEAL_DEALS_START}; ${from} to ${addDaysIso(DAILY_MEAL_DEALS_START, -1)} is not covered.`);
      from = DAILY_MEAL_DEALS_START;
    }

    const rows = from <= to ? await fetchRows(stores.map((s) => s.vmName), from, to) : [];
    const days = from <= to ? daysBetween(from, to) : [];

    // VM Hub only lists deals that sold, so a store with no rows at all on a day was not synced.
    const synced = new Map<string, Set<string>>();
    for (const r of rows) {
      const k = shortStore(r.store);
      if (!synced.has(k)) synced.set(k, new Set());
      synced.get(k)!.add(r.business_date);
    }
    for (const s of names) {
      const gaps = days.filter((d) => !synced.get(s)?.has(d));
      if (gaps.length) missing.push(`${s}: meal deals not synced for ${gaps.join(", ")}; those days are not counted (not 0).`);
    }
    if (to < LUNCH_DEALS_START) {
      notes.push(`The lunchtime deals started on ${LUNCH_DEALS_START}; before that there were none to sell, so lunchtime 0 is not missing data.`);
    } else if (from < LUNCH_DEALS_START) {
      notes.push(`The lunchtime deals started on ${LUNCH_DEALS_START}; days before that have none.`);
    }

    const lunchRows = rows.filter((r) => r.is_lunchtime);
    const deals = new Map<string, { lunch: boolean; sold: number; net: number; byStore: Record<string, number> }>();
    for (const r of rows) {
      const c = deals.get(r.meal_deal_name) ?? { lunch: r.is_lunchtime, sold: 0, net: 0, byStore: {} };
      c.sold += v(r.deals_sold);
      c.net += v(r.net_sales);
      const s = shortStore(r.store);
      c.byStore[s] = (c.byStore[s] ?? 0) + v(r.deals_sold);
      deals.set(r.meal_deal_name, c);
    }

    const data: DailyMealDealsData = {
      from,
      to,
      stores: names,
      lunchtime: subtotal(lunchRows, names),
      all_deals: subtotal(rows, names),
      deals: Array.from(deals.entries())
        .map(([meal_deal, c]) => ({ meal_deal, is_lunchtime: c.lunch, deals_sold: c.sold, net_sales: r2(c.net), by_store: c.byStore }))
        .sort((a, b) => b.deals_sold - a.deals_sold),
    };
    if (days.length <= BY_DAY_LIMIT) {
      data.by_day = days.map((date) => {
        const by_store: NonNullable<DailyMealDealsData["by_day"]>[number]["by_store"] = {};
        for (const store of names) {
          const dayRows = rows.filter((r) => r.business_date === date && shortStore(r.store) === store);
          const lunch = dayRows.filter((r) => r.is_lunchtime);
          by_store[store] = {
            synced: dayRows.length > 0,
            deals_sold: dayRows.reduce((t, r) => t + v(r.deals_sold), 0),
            lunchtime_deals: lunch.reduce((t, r) => t + v(r.deals_sold), 0),
            lunchtime_net_sales: r2(lunch.reduce((t, r) => t + v(r.net_sales), 0)),
          };
        }
        const all = Object.values(by_store);
        const complete = all.every((x) => x.synced);
        return {
          date,
          deals_sold: complete ? all.reduce((t, x) => t + x.deals_sold, 0) : null,
          lunchtime_deals: complete ? all.reduce((t, x) => t + x.lunchtime_deals, 0) : null,
          by_store,
        };
      });
    }

    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: ["Vita Mojo 'Meal Deals Sold', pulled per day overnight (Pro view vm_v_daily_meal_deals)"],
      units: { deals_sold: "count of deals", lunchtime_deals: "count of deals", net_sales: "GBP net" },
      data,
      missing,
      notes: [
        ...notes,
        "Lunchtime deals = Any Burger / Any Wrap / Any Tender / Any Wings - Lunchtime Deal and Lunch Time 2 Piece Meal Deal. 'How many lunchtime deals' = lunchtime.deals_sold; 'how many meal deals' = all_deals.deals_sold.",
        "A synced day with no lunchtime rows sold none; an unsynced day is listed under missing.",
      ],
    };
  });
}
