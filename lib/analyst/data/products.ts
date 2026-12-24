// Products, categories, new launches and meal deals for one Vita Mojo week,
// computed by the same rules as the Product Performance page
// (app/(protected)/vm-analytics/products/page.tsx): NET revenue, hidden and
// excluded products dropped by the shared constants, Churros folded into
// Desserts, and WoW from summed totals, never an average of store percentages.
import {
  getCategoryItemsNet,
  getLunchDeals,
  getLunchDealsChannelDetail,
  getMealDeals,
  getNewLaunches,
  getProductsNet,
} from "@/lib/vm-analytics/queries";
import { isExcludedProduct, isHiddenProduct, normalizeItem, shortStore } from "@/lib/vm-analytics/constants";
import { n } from "@/lib/vm-analytics/format";
import type { ProductCategoryRow } from "@/lib/vm-analytics/types";
import { boolArg, changePct, intArg, pctOf, r2, resolveStores, resolveVmWeek, runTool } from "./common";
import type { AnalystResult, WeekInput } from "./types";

const PRODUCTS_SOURCE = "Vita Mojo product sales, NET (Pro view vm_v_product_category_net), as the Product Performance dashboard";

async function scopedRows(week: string, prev: string | null, vmNames: string[]) {
  const [cur, before] = await Promise.all([
    getProductsNet(week),
    prev ? getProductsNet(prev) : Promise.resolve<ProductCategoryRow[]>([]),
  ]);
  const inScope = (r: ProductCategoryRow) => vmNames.includes(r.store);
  return { cur: cur.filter(inScope), before: before.filter(inScope) };
}

// ── Top products ─────────────────────────────────────────────────────────────

type ProductLine = {
  rank: number;
  item: string;
  units: number;
  net_sales: number;
  units_last_week: number | null;
  net_sales_last_week: number | null;
  net_sales_wow_pct: number | null;
  units_wow_pct: number | null;
};

export type TopProductsData = {
  week: string;
  ranked_by: "units" | "net_sales";
  products: ProductLine[];
  totals: {
    listed: { items: number; units: number; net_sales: number };
    all_ranked_items: { items: number; units: number; net_sales: number };
  };
};

export async function getTopProducts(
  input: WeekInput & { limit?: unknown; rankBy?: unknown; includeDrinksAndSides?: unknown },
): Promise<AnalystResult<TopProductsData>> {
  return runTool("get_top_products", async () => {
    const limit = intArg(input.limit, 10, 1, 50, "limit");
    const rankBy = input.rankBy === "units" ? "units" : "net_sales";
    const includeAll = boolArg(input.includeDrinksAndSides);
    const { week, prev, notes } = await resolveVmWeek(input.weekStart);
    const stores = await resolveStores(input.store);
    const { cur, before } = await scopedRows(week, prev, stores.map((s) => s.vmName));

    // Previous week keyed by store + item so a store that didn't sell it last
    // week adds nothing to the base (the page's aggregate()).
    const prevMap = new Map<string, { revenue: number; units: number }>();
    for (const r of before) {
      const k = `${r.store}::${r.item_name}`;
      const p = prevMap.get(k) ?? { revenue: 0, units: 0 };
      p.revenue += n(r.gross_sales);
      p.units += n(r.units_sold);
      prevMap.set(k, p);
    }
    const byItem = new Map<string, { units: number; revenue: number; prevRevenue: number; prevUnits: number; hadPrev: boolean }>();
    for (const r of cur) {
      const c = byItem.get(r.item_name) ?? { units: 0, revenue: 0, prevRevenue: 0, prevUnits: 0, hadPrev: false };
      c.units += n(r.units_sold);
      c.revenue += n(r.gross_sales);
      const p = prevMap.get(`${r.store}::${r.item_name}`);
      if (p) {
        c.prevRevenue += p.revenue;
        c.prevUnits += p.units;
        c.hadPrev = true;
      }
      byItem.set(r.item_name, c);
    }

    const ranked = Array.from(byItem.entries())
      .filter(([item]) => !isHiddenProduct(item) && (includeAll || !isExcludedProduct(item)))
      .sort(([, a], [, b]) => (rankBy === "units" ? b.units - a.units || b.revenue - a.revenue : b.revenue - a.revenue));
    const top = ranked.slice(0, limit);

    const products: ProductLine[] = top.map(([item, c], i) => ({
      rank: i + 1,
      item,
      units: c.units,
      net_sales: r2(c.revenue),
      units_last_week: prev ? c.prevUnits : null,
      net_sales_last_week: prev ? r2(c.prevRevenue) : null,
      net_sales_wow_pct: prev && c.hadPrev ? changePct(c.revenue, c.prevRevenue) : null,
      units_wow_pct: prev && c.hadPrev ? changePct(c.units, c.prevUnits) : null,
    }));
    const sum = (list: typeof ranked) => ({
      items: list.length,
      units: list.reduce((t, [, c]) => t + c.units, 0),
      net_sales: r2(list.reduce((t, [, c]) => t + c.revenue, 0)),
    });

    const missing: string[] = [];
    if (cur.length === 0) missing.push(`No product rows for the week of ${week}.`);
    if (!prev) missing.push("The week before is not in Vita Mojo, so there is no week-on-week.");
    notes.push(
      includeAll
        ? "Drinks, sides and sauces are included."
        : "Drinks, sides, sauces and add-ons are left out of the ranking, as on the Product Performance dashboard (set include_drinks_and_sides to include them).",
    );
    if (rankBy === "net_sales") notes.push("Ranked by net sales. The dashboard's own list ranks by units sold.");
    notes.push("Item names are the till's; the same dish can appear under two names.");

    return {
      scope: { store: input.store, week, rank_by: rankBy, limit: String(limit) },
      sources: [PRODUCTS_SOURCE],
      units: { net_sales: "GBP net", units: "count", net_sales_wow_pct: "% change vs the week before" },
      data: { week, ranked_by: rankBy, products, totals: { listed: sum(top), all_ranked_items: sum(ranked) } },
      missing,
      notes,
    };
  });
}

// ── Categories ───────────────────────────────────────────────────────────────

const canonicalCategory = (name: string): string => (name.toLowerCase() === "churros" ? "Desserts" : name);

type CategoryLine = {
  category: string;
  units: number;
  net_sales: number;
  share_of_net_pct: number | null;
  net_sales_last_week: number | null;
  net_sales_wow_pct: number | null;
  by_store: Array<{ store: string; net_sales: number; net_sales_last_week: number | null; net_sales_wow_pct: number | null }>;
  top_items: Array<{ item: string; units: number; net_sales: number }>;
};

export type CategorySalesData = {
  week: string;
  categories: CategoryLine[];
  biggest_rise: { category: string; net_sales_wow_pct: number } | null;
  biggest_fall: { category: string; net_sales_wow_pct: number } | null;
  totals: { units: number; net_sales: number; net_sales_last_week: number | null; net_sales_wow_pct: number | null };
};

export async function getCategorySales(input: WeekInput): Promise<AnalystResult<CategorySalesData>> {
  return runTool("get_category_sales", async () => {
    const { week, prev, notes } = await resolveVmWeek(input.weekStart);
    const stores = await resolveStores(input.store);
    const vmNames: string[] = stores.map((s) => s.vmName);
    const [curAll, prevAll] = await Promise.all([
      getCategoryItemsNet(week),
      prev ? getCategoryItemsNet(prev) : Promise.resolve<ProductCategoryRow[]>([]),
    ]);
    const visible = (r: ProductCategoryRow) => vmNames.includes(r.store) && !isHiddenProduct(r.item_name);
    const cur = curAll.filter(visible);
    const before = prevAll.filter(visible);

    type Agg = { units: number; revenue: number };
    const add = (m: Map<string, Agg>, k: string, r: ProductCategoryRow) => {
      const c = m.get(k) ?? { units: 0, revenue: 0 };
      c.units += n(r.units_sold);
      c.revenue += n(r.gross_sales);
      m.set(k, c);
    };
    const curCat = new Map<string, Agg>();
    const prevCat = new Map<string, Agg>();
    const curStoreCat = new Map<string, Agg>();
    const prevStoreCat = new Map<string, Agg>();
    const curItems = new Map<string, Agg>();
    for (const r of cur) {
      const cat = canonicalCategory(r.category);
      add(curCat, cat, r);
      add(curStoreCat, `${r.store}::${cat}`, r);
      add(curItems, `${cat}::${r.item_name}`, r);
    }
    for (const r of before) {
      const cat = canonicalCategory(r.category);
      add(prevCat, cat, r);
      add(prevStoreCat, `${r.store}::${cat}`, r);
    }

    const totalNet = Array.from(curCat.entries()).filter(([c]) => c !== "Uncategorised").reduce((t, [, a]) => t + a.revenue, 0);
    const categories: CategoryLine[] = Array.from(curCat.entries())
      .filter(([c]) => c !== "Uncategorised")
      .map(([category, a]) => {
        const p = prevCat.get(category)?.revenue ?? 0;
        return {
          category,
          units: a.units,
          net_sales: r2(a.revenue),
          share_of_net_pct: pctOf(a.revenue, totalNet),
          net_sales_last_week: prev ? r2(p) : null,
          net_sales_wow_pct: prev ? changePct(a.revenue, p) : null,
          by_store: vmNames.map((s) => {
            const c = curStoreCat.get(`${s}::${category}`)?.revenue ?? 0;
            const ps = prevStoreCat.get(`${s}::${category}`)?.revenue ?? 0;
            return { store: shortStore(s), net_sales: r2(c), net_sales_last_week: prev ? r2(ps) : null, net_sales_wow_pct: prev ? changePct(c, ps) : null };
          }),
          top_items: Array.from(curItems.entries())
            .filter(([k]) => k.startsWith(`${category}::`))
            .sort(([, x], [, y]) => y.revenue - x.revenue)
            .slice(0, 5)
            .map(([k, it]) => ({ item: k.slice(category.length + 2), units: it.units, net_sales: r2(it.revenue) })),
        };
      })
      .sort((a, b) => b.net_sales - a.net_sales);

    const withWow = categories.filter((c) => c.net_sales_wow_pct != null);
    const rise = withWow.reduce<CategoryLine | null>((b, c) => (!b || c.net_sales_wow_pct! > b.net_sales_wow_pct! ? c : b), null);
    const fall = withWow.reduce<CategoryLine | null>((b, c) => (!b || c.net_sales_wow_pct! < b.net_sales_wow_pct! ? c : b), null);
    const prevTotal = Array.from(prevCat.entries()).filter(([c]) => c !== "Uncategorised").reduce((t, [, a]) => t + a.revenue, 0);

    const missing: string[] = [];
    if (cur.length === 0) missing.push(`No product rows for the week of ${week}.`);
    if (!prev) missing.push("The week before is not in Vita Mojo, so there is no week-on-week.");
    notes.push("Categories include drinks and sides (only hidden products are dropped), and the Uncategorised data-quality bucket is left out, as on the dashboard.");

    return {
      scope: { store: input.store, week },
      sources: [PRODUCTS_SOURCE],
      units: { net_sales: "GBP net", share_of_net_pct: "% of category net sales", net_sales_wow_pct: "% change vs the week before" },
      data: {
        week,
        categories,
        biggest_rise: rise ? { category: rise.category, net_sales_wow_pct: rise.net_sales_wow_pct! } : null,
        biggest_fall: fall ? { category: fall.category, net_sales_wow_pct: fall.net_sales_wow_pct! } : null,
        totals: {
          units: categories.reduce((t, c) => t + c.units, 0),
          net_sales: r2(totalNet),
          net_sales_last_week: prev ? r2(prevTotal) : null,
          net_sales_wow_pct: prev ? changePct(totalNet, prevTotal) : null,
        },
      },
      missing,
      notes,
    };
  });
}

// ── New launches ─────────────────────────────────────────────────────────────

export type NewLaunchesData = {
  week: string;
  launches: Array<{ launch: string; launch_date: string | null; units: number; net_sales: number; net_sales_last_week: number | null; net_sales_wow_pct: number | null }>;
  not_sold_this_week: string[];
  totals: { units: number; net_sales: number };
};

export async function getNewLaunchesSales(input: WeekInput): Promise<AnalystResult<NewLaunchesData>> {
  return runTool("get_new_launches", async () => {
    const { week, prev, notes } = await resolveVmWeek(input.weekStart);
    const stores = await resolveStores(input.store);
    const [{ cur, before }, launches] = await Promise.all([
      scopedRows(week, prev, stores.map((s) => s.vmName)),
      getNewLaunches(),
    ]);
    if (launches.length === 0) throw new Error("The new-launch list (vm_new_launches) is empty or could not be read.");

    const display = new Map<string, string>();
    const launchDate = new Map<string, string | null>();
    for (const l of launches) {
      display.set(normalizeItem(l.item_name), l.display_name);
      if (!launchDate.get(l.display_name)) launchDate.set(l.display_name, l.launch_date ?? null);
    }
    const sumBy = (rows: ProductCategoryRow[]) => {
      const m = new Map<string, { units: number; revenue: number }>();
      for (const r of rows) {
        const d = display.get(normalizeItem(r.item_name));
        if (!d) continue;
        const c = m.get(d) ?? { units: 0, revenue: 0 };
        c.units += n(r.units_sold);
        c.revenue += n(r.gross_sales);
        m.set(d, c);
      }
      return m;
    };
    const curM = sumBy(cur);
    const prevM = sumBy(before);
    const rows = Array.from(curM.entries())
      .filter(([, c]) => c.units > 0)
      .map(([launch, c]) => {
        const p = prevM.get(launch)?.revenue ?? 0;
        return {
          launch,
          launch_date: launchDate.get(launch) ?? null,
          units: c.units,
          net_sales: r2(c.revenue),
          net_sales_last_week: prev ? r2(p) : null,
          net_sales_wow_pct: prev ? changePct(c.revenue, p) : null,
        };
      })
      .sort((a, b) => b.units - a.units);
    const allLaunches = Array.from(new Set(launches.map((l) => l.display_name)));

    return {
      scope: { store: input.store, week },
      sources: [PRODUCTS_SOURCE, "Curated launch list (vm_new_launches)"],
      units: { net_sales: "GBP net", units: "count" },
      data: {
        week,
        launches: rows,
        not_sold_this_week: allLaunches.filter((l) => !rows.some((r) => r.launch === l)).sort(),
        totals: { units: rows.reduce((t, r) => t + r.units, 0), net_sales: r2(rows.reduce((t, r) => t + r.net_sales, 0)) },
      },
      missing: prev ? [] : ["The week before is not in Vita Mojo, so there is no week-on-week."],
      notes: [...notes, "Each launch rolls up every till name mapped to it in vm_new_launches. Launch dates are blank unless someone entered them."],
    };
  });
}

// ── Meal deals ───────────────────────────────────────────────────────────────

export type MealDealsData = {
  week: string;
  deals: Array<{ meal_deal: string; deals_sold: number; net_sales: number; by_store: Record<string, number> }>;
  baskets: Array<{ store: string; deal_baskets: number; deal_baskets_last_week: number | null; change: number | null }> | null;
  by_channel: Array<{ channel: string; channel_group: string; deal_baskets: number; net_sales: number }>;
  totals: {
    deals_sold: number;
    net_sales: number;
    by_store: Record<string, { deals_sold: number; net_sales: number }>;
    deal_baskets: number | null;
  };
  lunchtime: { deals_sold: number; net_sales: number; by_store: Record<string, number> };
};

export async function getMealDealSales(input: WeekInput): Promise<AnalystResult<MealDealsData>> {
  return runTool("get_meal_deals", async () => {
    const { week, notes } = await resolveVmWeek(input.weekStart);
    const stores = await resolveStores(input.store);
    const vmNames: string[] = stores.map((s) => s.vmName);
    const missing: string[] = [];
    const [sold, baskets, channels] = await Promise.all([
      getLunchDeals(week),
      // vm_v_meal_deals can time out on a cold cache; the counts above still stand.
      getMealDeals(week).catch(() => null),
      getLunchDealsChannelDetail(week),
    ]);

    const deals = new Map<string, { sold: number; revenue: number; byStore: Record<string, number> }>();
    const storeTotals: Record<string, { deals_sold: number; net_sales: number }> = {};
    for (const r of sold.filter((x) => vmNames.includes(x.store))) {
      const name = String(r.meal_deal_name ?? "").trim();
      const s = shortStore(r.store);
      const c = deals.get(name) ?? { sold: 0, revenue: 0, byStore: {} };
      c.sold += n(r.no_of_meal_deals);
      c.revenue += n(r.net_sales);
      c.byStore[s] = (c.byStore[s] ?? 0) + n(r.no_of_meal_deals);
      deals.set(name, c);
      const t = (storeTotals[s] ??= { deals_sold: 0, net_sales: 0 });
      t.deals_sold += n(r.no_of_meal_deals);
      t.net_sales += n(r.net_sales);
    }
    for (const t of Object.values(storeTotals)) t.net_sales = r2(t.net_sales);
    const lunch = Array.from(deals.entries()).filter(([name]) => /lunch/i.test(name));
    if (deals.size === 0) missing.push(`No meal-deal sales rows for the week of ${week}.`);

    const basketRows = baskets
      ? baskets.filter((b) => vmNames.includes(b.store)).map((b) => ({
          store: shortStore(b.store),
          deal_baskets: n(b.deal_baskets),
          deal_baskets_last_week: b.prev_deal_baskets == null ? null : n(b.prev_deal_baskets),
          change: b.deal_baskets_delta == null ? null : n(b.deal_baskets_delta),
        }))
      : null;
    if (!baskets) missing.push("Meal-deal basket counts (vm_v_meal_deals) timed out; the deal counts are unaffected.");

    const chan = new Map<string, { group: string; baskets: number; revenue: number }>();
    for (const r of channels.filter((x) => vmNames.includes(x.store))) {
      const c = chan.get(r.channel_name) ?? { group: r.channel_group, baskets: 0, revenue: 0 };
      c.baskets += n(r.deal_baskets);
      c.revenue += n(r.net_sales);
      chan.set(r.channel_name, c);
    }

    return {
      scope: { store: input.store, week },
      sources: [
        "Vita Mojo 'Meal Deals Sold' report (vm_meal_deals_sold)",
        "Meal-deal baskets (vm_v_meal_deals, Weekly Exception report) and by channel (vm_v_lunch_deals_channel_detail)",
      ],
      units: { deals_sold: "count of deals", deal_baskets: "orders containing a deal", net_sales: "GBP net" },
      data: {
        week,
        deals: Array.from(deals.entries())
          .map(([meal_deal, c]) => ({ meal_deal, deals_sold: c.sold, net_sales: r2(c.revenue), by_store: c.byStore }))
          .sort((a, b) => b.deals_sold - a.deals_sold),
        baskets: basketRows,
        by_channel: Array.from(chan.entries())
          .map(([channel, c]) => ({ channel, channel_group: c.group, deal_baskets: c.baskets, net_sales: r2(c.revenue) }))
          .sort((a, b) => b.deal_baskets - a.deal_baskets),
        totals: {
          deals_sold: Array.from(deals.values()).reduce((t, c) => t + c.sold, 0),
          net_sales: r2(Array.from(deals.values()).reduce((t, c) => t + c.revenue, 0)),
          by_store: storeTotals,
          deal_baskets: basketRows ? basketRows.reduce((t, b) => t + b.deal_baskets, 0) : null,
        },
        lunchtime: {
          deals_sold: lunch.reduce((t, [, c]) => t + c.sold, 0),
          net_sales: r2(lunch.reduce((t, [, c]) => t + c.revenue, 0)),
          by_store: lunch.reduce<Record<string, number>>((acc, [, c]) => {
            for (const [s, k] of Object.entries(c.byStore)) acc[s] = (acc[s] ?? 0) + k;
            return acc;
          }, {}),
        },
      },
      missing,
      notes: [
        ...notes,
        "deals_sold counts every deal; deal_baskets counts orders with at least one deal, so an order with two deals is 2 deals but 1 basket. 'How many meal deals' = totals.deals_sold; 'how many lunchtime deals' = lunchtime.deals_sold (deals with 'lunch' in the name, sold from 2026-11-27).",
        "by_channel net_sales is the whole basket's value, not just the deal.",
      ],
    };
  });
}
