import {
  getExecChannelsMulti,
  getExecMulti,
  getWeeks,
  getYoy,
  yoyWeekIso,
} from "@/lib/vm-analytics/queries";
import { aggregator, buildBreakdown, ownDelivery } from "@/lib/vm-analytics/channels";
import { n } from "@/lib/vm-analytics/format";
import type { YoyRow } from "@/lib/vm-analytics/types";
import {
  addDaysIso,
  assertIsoDate,
  changePct,
  mondayOf,
  pctOf,
  r2,
  resolveStores,
  runTool,
} from "./common";
import type { AnalystResult, WeekInput } from "./types";

type Metric = {
  metric: string;
  unit: string;
  this_week: number | null;
  last_week: number | null;
  wow_pct: number | null;
  last_year: number | null;
  yoy_pct: number | null;
  /** Set when last year's figure is on a different basis than this week's. */
  yoy_basis?: string;
};

export type WeekComparisonData = {
  week: string;
  last_week: string;
  last_year_week: string;
  metrics: Metric[];
};

async function weekFigures(weekIso: string, vmNames: string[]) {
  const [exec, chans] = await Promise.all([getExecMulti([weekIso]), getExecChannelsMulti([weekIso])]);
  const b = buildBreakdown(vmNames, exec, chans);
  const byChannel = (name: string) => b.delivery.channels.concat(b.inStore.channels).find((c) => c.channel === name);
  return { b, own: ownDelivery(b.delivery), agg: aggregator(b.delivery), byChannel };
}

// Prior-year channel row: net sales from the *_sales columns, else the order
// count from the unsuffixed column — never revenue from the order-count columns.
function yoyChannel(y: YoyRow, salesKey: keyof YoyRow, ordersKey: keyof YoyRow) {
  const sales = y[salesKey];
  if (sales !== null && sales !== undefined) return { value: n(sales), basis: undefined };
  return { value: n(y[ordersKey]), basis: "orders (no channel revenue for that week)" };
}

/** One week against the week before and the same week last year (364 days back). */
export async function getWeekComparison(input: WeekInput): Promise<AnalystResult<WeekComparisonData>> {
  return runTool("get_week_comparison", async () => {
    assertIsoDate("weekStart", input.weekStart);
    const week = mondayOf(input.weekStart);
    const prev = addDaysIso(week, -7);
    const stores = await resolveStores(input.store);
    const vmNames = stores.map((s) => s.vmName);
    const available = new Set((await getWeeks()).map((w) => w.week_start_iso));
    if (!available.has(week)) throw new Error(`Week of ${week} is not in Vita Mojo yet.`);

    const missing: string[] = [];
    const notes: string[] = [];
    if (week !== input.weekStart) notes.push(`${input.weekStart} is not a Monday; compared the week of ${week}.`);

    const cur = await weekFigures(week, vmNames);
    const last = available.has(prev) ? await weekFigures(prev, vmNames) : null;
    if (!last) missing.push(`Week of ${prev} is not in Vita Mojo, so there is no week-on-week.`);

    const yoy = await getYoy(week, input.store === "all" ? null : vmNames[0]);
    if (!yoy) missing.push(`No prior-year row for the week of ${yoyWeekIso(week)}, so there is no year-on-year.`);

    const row = (
      metric: string,
      unit: string,
      now: number | null,
      before: number | null,
      ly: number | null,
      yoyBasis?: string,
    ): Metric => {
      const sameBasis = !yoyBasis;
      return {
        metric,
        unit,
        this_week: now,
        last_week: before,
        wow_pct: unit === "GBP" || unit === "count" ? changePct(now, before) : null,
        last_year: ly,
        yoy_pct: sameBasis && (unit === "GBP" || unit === "count") ? changePct(now, ly) : null,
        ...(yoyBasis ? { yoy_basis: yoyBasis } : {}),
      };
    };
    const money = (x: number | undefined | null) => (x == null ? null : r2(x));
    const lyOrders = yoy
      ? n(yoy.total_orders) ||
        n(yoy.own_delivery) + n(yoy.deliveroo) + n(yoy.just_eat) + n(yoy.uber_eats) +
          n(yoy.click_collect) + n(yoy.kiosk) + n(yoy.till_eat_in) + n(yoy.till_takeaway)
      : null;
    const lyNet = yoy ? n(yoy.total_sales) : null;

    const metrics: Metric[] = [
      row("Net sales", "GBP", money(cur.b.netSales), money(last?.b.netSales), money(lyNet)),
      row("Delivery net sales", "GBP", money(cur.b.delivery.netSales), money(last?.b.delivery.netSales), yoy ? money(n(yoy.delivery_sales)) : null),
      row("Own delivery net sales", "GBP", money(cur.own.netSales), money(last?.own.netSales), yoy ? money(n(yoy.own_delivery_sales)) : null),
      row("Aggregator net sales", "GBP", money(cur.agg.netSales), money(last?.agg.netSales), yoy ? money(n(yoy.aggregate_sales)) : null),
      row("In-store net sales", "GBP", money(cur.b.inStore.netSales), money(last?.b.inStore.netSales), yoy ? money(n(yoy.in_store_sales)) : null),
      row("Orders", "count", cur.b.orders, last?.b.orders ?? null, lyOrders),
      row("AOV (blended)", "GBP", money(cur.b.orders ? cur.b.aov : null), money(last?.b.orders ? last.b.aov : null),
        lyNet && lyOrders ? r2(lyNet / lyOrders) : null),
      row("Customers", "count", cur.b.customers, last?.b.customers ?? null, yoy ? n(yoy.total_customers) : null),
      row("Delivery %", "% of net sales", pctOf(cur.b.delivery.netSales, cur.b.netSales),
        last ? pctOf(last.b.delivery.netSales, last.b.netSales) : null, yoy ? r2(n(yoy.delivery_pct)) : null),
      row("In-store %", "% of net sales", pctOf(cur.b.inStore.netSales, cur.b.netSales),
        last ? pctOf(last.b.inStore.netSales, last.b.netSales) : null, yoy ? r2(n(yoy.in_store_pct)) : null),
    ];

    const channelMap: Array<[string, keyof YoyRow, keyof YoyRow]> = [
      ["Deliveroo", "deliveroo_sales", "deliveroo"],
      ["Uber Eats", "uber_eats_sales", "uber_eats"],
      ["Just Eat", "just_eat_sales", "just_eat"],
      ["Kiosk", "kiosk_sales", "kiosk"],
      ["Click & Collect", "click_collect_sales", "click_collect"],
      ["Till (eat-in)", "till_eat_in_sales", "till_eat_in"],
      ["Till (takeaway)", "till_takeaway_sales", "till_takeaway"],
    ];
    for (const [name, salesKey, ordersKey] of channelMap) {
      const ly = yoy ? yoyChannel(yoy, salesKey, ordersKey) : null;
      const now = cur.byChannel(name);
      const before = last?.byChannel(name);
      metrics.push(
        row(`${name} net sales`, "GBP", now ? r2(now.netSales) : null, before ? r2(before.netSales) : null,
          ly ? (ly.basis ? ly.value : r2(ly.value)) : null, ly?.basis),
      );
    }

    return {
      scope: { store: input.store, weekStart: input.weekStart },
      sources: [
        "This/last week: Vita Mojo weekly exec + channel tables (as the Executive dashboard)",
        `Last year: ${input.store === "all" ? "vm_yoy_both_stores" : `vm_yoy_${input.store}`} (historical import)`,
      ],
      units: { wow_pct: "% change", yoy_pct: "% change" },
      data: { week, last_week: prev, last_year_week: yoyWeekIso(week), metrics },
      missing,
      notes,
    };
  });
}
