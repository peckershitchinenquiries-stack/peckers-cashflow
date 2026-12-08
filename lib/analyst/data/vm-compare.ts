// Store comparison, year-on-year over several weeks, the weekly trend (for
// "unusual weeks"), loyalty, and channels over exact calendar ranges. Built on
// the same queries and breakdown as the Executive, Store Comparison and Loyalty
// dashboards (lib/vm-analytics/queries.ts, channels.ts).
import { getVMSupabaseServer } from "@/lib/vm-analytics/client";
import {
  getComparison,
  getExecChannelsMulti,
  getExecMulti,
  getLoyaltyMemberBase,
  getLoyaltyMemberSales,
  getLoyaltySignups,
  getWeeks,
  getYoyMulti,
  sumYoyRows,
  yoyWeekIso,
} from "@/lib/vm-analytics/queries";
import { aggregator, buildBreakdown, ownDelivery, type Breakdown } from "@/lib/vm-analytics/channels";
import {
  EXCEPTION_THRESHOLDS,
  LOYALTY_ALL_STORES,
  STORES,
  isDeliveryChannel,
  shortStore,
} from "@/lib/vm-analytics/constants";
import { n } from "@/lib/vm-analytics/format";
import type { ExecChannelRow, ExecRow, YoyRow } from "@/lib/vm-analytics/types";
import {
  addDaysIso,
  changePct,
  checkRange,
  checkWeeks,
  daysBetween,
  pctOf,
  r2,
  resolveStores,
  resolveVmWeek,
  runTool,
  todayLondon,
  weeksOverlapping,
} from "./common";
import type { AnalystResult, RangeInput, StoreKey, WeekInput } from "./types";

const EXEC_SOURCE = "Vita Mojo weekly exec + channel tables, as the Executive dashboard";

/** Completed, loaded weeks overlapping a range; the rest reported, never zero-filled. */
async function loadedWeeks(from: string, to: string) {
  checkRange(from, to, 7 * 13);
  const wanted = weeksOverlapping(from, to);
  checkWeeks(wanted);
  const available = new Set((await getWeeks()).map((w) => w.week_start_iso));
  const weeks = wanted.filter((w) => available.has(w));
  const missing = wanted.filter((w) => !available.has(w)).map((w) => `Week of ${w} is not in Vita Mojo (not finished or not loaded).`);
  if (weeks.length === 0) throw new Error(`None of the weeks from ${wanted[0]} to ${wanted[wanted.length - 1]} are in Vita Mojo yet.`);
  const notes = wanted[0] < from || addDaysIso(wanted[wanted.length - 1], 6) > to
    ? [`Weekly data only: whole weeks ${wanted[0]} to ${addDaysIso(wanted[wanted.length - 1], 6)} are used. For an exact calendar range use get_sales or get_channel_by_day.`]
    : [];
  return { weeks, missing, notes };
}

type Figures = {
  net_sales: number;
  orders: number;
  aov: number | null;
  customers: number;
  delivery_net_sales: number;
  in_store_net_sales: number;
  own_delivery_net_sales: number;
  aggregator_net_sales: number;
  delivery_pct: number | null;
  in_store_pct: number | null;
  own_delivery_pct: number | null;
  aggregator_pct: number | null;
  delivery_aov: number | null;
  in_store_aov: number | null;
};

function figures(b: Breakdown): Figures {
  const own = ownDelivery(b.delivery);
  const agg = aggregator(b.delivery);
  return {
    net_sales: r2(b.netSales),
    orders: b.orders,
    aov: b.orders > 0 ? r2(b.aov) : null,
    customers: b.customers,
    delivery_net_sales: r2(b.delivery.netSales),
    in_store_net_sales: r2(b.inStore.netSales),
    own_delivery_net_sales: r2(own.netSales),
    aggregator_net_sales: r2(agg.netSales),
    delivery_pct: pctOf(b.delivery.netSales, b.netSales),
    in_store_pct: pctOf(b.inStore.netSales, b.netSales),
    own_delivery_pct: pctOf(own.netSales, b.netSales),
    aggregator_pct: pctOf(agg.netSales, b.netSales),
    delivery_aov: b.delivery.orders > 0 ? r2(b.delivery.aov) : null,
    in_store_aov: b.inStore.orders > 0 ? r2(b.inStore.aov) : null,
  };
}

// ── Store comparison ─────────────────────────────────────────────────────────

export type StoreComparisonData = {
  week: string;
  stores: Array<{ store: string } & Figures & { net_sales_wow_pct: number | null; new_customer_pct: number | null; gross_sales: number | null }>;
  difference_stevenage_minus_hitchin: Record<string, number | null>;
  combined: Figures;
};

export async function getStoreComparison(input: WeekInput): Promise<AnalystResult<StoreComparisonData>> {
  return runTool("get_store_comparison", async () => {
    const { week, prev, notes } = await resolveVmWeek(input.weekStart);
    const [cmp, exec, chans, prevExec, prevChans] = await Promise.all([
      getComparison(week),
      getExecMulti([week]),
      getExecChannelsMulti([week]),
      prev ? getExecMulti([prev]) : Promise.resolve<ExecRow[]>([]),
      prev ? getExecChannelsMulti([prev]) : Promise.resolve<ExecChannelRow[]>([]),
    ]);
    const stores = STORES.map((s) => {
      const f = figures(buildBreakdown([s], exec, chans));
      const p = prev ? buildBreakdown([s], prevExec, prevChans) : null;
      const c = cmp.find((r) => r.store === s);
      return {
        store: shortStore(s),
        ...f,
        net_sales_wow_pct: p ? changePct(f.net_sales, p.netSales) : null,
        new_customer_pct: c ? r2(n(c.new_customer_pct)) : null,
        gross_sales: c ? r2(n(c.gross_sales)) : null,
      };
    });
    const [h, s] = stores;
    const diff: Record<string, number | null> = {};
    for (const k of ["net_sales", "orders", "aov", "customers", "delivery_net_sales", "in_store_net_sales", "delivery_pct", "in_store_pct", "own_delivery_pct", "aggregator_pct", "delivery_aov", "in_store_aov"] as const) {
      const a = s[k], b = h[k];
      diff[k] = a == null || b == null ? null : r2(a - b);
    }
    return {
      scope: { week },
      sources: [EXEC_SOURCE, "Store comparison view (vm_v_store_comparison) for gross sales and new-customer %"],
      units: { net_sales: "GBP net", aov: "GBP (net ÷ orders)", "*_pct": "% of that store's net sales", net_sales_wow_pct: "% change vs the week before" },
      data: { week, stores, difference_stevenage_minus_hitchin: diff, combined: figures(buildBreakdown(STORES, exec, chans)) },
      missing: exec.length ? [] : [`No exec rows for the week of ${week}.`],
      notes: [...notes, "Always both stores; the store argument is ignored. Customers are per store, so combined customers can count someone who used both."],
    };
  });
}

// ── Year on year (whole weeks) ───────────────────────────────────────────────

type YoyMetric = { metric: string; unit: string; this_year: number | null; last_year: number | null; yoy_pct: number | null; basis?: string };

export type YearOnYearData = {
  weeks: string[];
  last_year_weeks: string[];
  matched_last_year_weeks: number;
  metrics: YoyMetric[];
  by_week: Array<{ week: string; last_year_week: string; net_sales: number; last_year_net_sales: number | null; yoy_pct: number | null }>;
};

const yoyTable = (store: StoreKey) => (store === "all" ? null : store === "hitchin" ? "Peckers Hitchin" : "Peckers Stevenage");

export async function getYearOnYear(input: RangeInput): Promise<AnalystResult<YearOnYearData>> {
  return runTool("get_year_on_year", async () => {
    const { weeks, missing, notes } = await loadedWeeks(input.from, input.to);
    const stores = await resolveStores(input.store);
    const vmNames: string[] = stores.map((s) => s.vmName);
    const [exec, chans, ly] = await Promise.all([
      getExecMulti(weeks),
      getExecChannelsMulti(weeks),
      getYoyMulti(weeks, yoyTable(input.store)),
    ]);
    const cur = figures(buildBreakdown(vmNames, exec, chans));
    const complete = ly.matched === ly.requested;
    if (!complete) missing.push(`Only ${ly.matched} of ${ly.requested} last-year weeks are in the historical import, so period YoY % is not given (by_week still shows the weeks that match).`);
    const y = ly.rows.length ? sumYoyRows(ly.rows) : null;

    const row = (metric: string, unit: string, now: number | null, before: number | null, basis?: string): YoyMetric => ({
      metric,
      unit,
      this_year: now,
      last_year: before,
      yoy_pct: complete && !basis && (unit === "GBP" || unit === "count") ? changePct(now, before) : null,
      ...(basis ? { basis } : {}),
    });
    const money = (v: unknown) => (v == null ? null : r2(n(v)));
    const lyOrders = y ? n(y.total_orders) : null;
    const metrics: YoyMetric[] = [
      row("Net sales", "GBP", cur.net_sales, money(y?.total_sales)),
      row("Delivery net sales", "GBP", cur.delivery_net_sales, money(y?.delivery_sales)),
      row("Own delivery net sales", "GBP", cur.own_delivery_net_sales, money(y?.own_delivery_sales)),
      row("Aggregator net sales", "GBP", cur.aggregator_net_sales, money(y?.aggregate_sales)),
      row("In-store net sales", "GBP", cur.in_store_net_sales, money(y?.in_store_sales)),
      row("Orders", "count", cur.orders, lyOrders),
      row("AOV (blended)", "GBP", cur.aov, y && lyOrders ? r2(n(y.total_sales) / lyOrders) : null),
      row("Customers", "count", cur.customers, y ? n(y.total_customers) : null),
      row("Delivery %", "% of net sales", cur.delivery_pct, y ? pctOf(n(y.delivery_sales), n(y.total_sales)) : null),
      row("In-store %", "% of net sales", cur.in_store_pct, y ? pctOf(n(y.in_store_sales), n(y.total_sales)) : null),
    ];
    // Channel revenue only from the *_sales columns; the unsuffixed ones are order
    // counts (CLAUDE.md), so they are compared to this year's ORDERS and labelled.
    const b = buildBreakdown(vmNames, exec, chans);
    const channels: Array<[string, keyof YoyRow, keyof YoyRow]> = [
      ["Deliveroo", "deliveroo_sales", "deliveroo"],
      ["Uber Eats", "uber_eats_sales", "uber_eats"],
      ["Just Eat", "just_eat_sales", "just_eat"],
      ["Kiosk", "kiosk_sales", "kiosk"],
      ["Click & Collect", "click_collect_sales", "click_collect"],
      ["Till (eat-in)", "till_eat_in_sales", "till_eat_in"],
      ["Till (takeaway)", "till_takeaway_sales", "till_takeaway"],
    ];
    for (const [name, salesKey, ordersKey] of channels) {
      const now = b.delivery.channels.concat(b.inStore.channels).find((c) => c.channel === name);
      const lySales = y ? y[salesKey] : null;
      if (y && (lySales === null || lySales === undefined)) {
        metrics.push(row(`${name} orders`, "count", now ? now.orders : null, n(y[ordersKey]), "orders: last year has no channel revenue for every week in the period"));
      } else {
        metrics.push(row(`${name} net sales`, "GBP", now ? r2(now.netSales) : null, y ? r2(n(lySales)) : null));
      }
    }

    const by_week = weeks.map((w) => {
      const net = buildBreakdown(vmNames, exec.filter((r) => r.week_start === w), []).netSales;
      const lyRow = ly.rows.find((r) => String(r.week_commencing).slice(0, 10) === yoyWeekIso(w));
      const lyNet = lyRow ? n(lyRow.total_sales) : null;
      return { week: w, last_year_week: yoyWeekIso(w), net_sales: r2(net), last_year_net_sales: lyNet == null ? null : r2(lyNet), yoy_pct: changePct(net, lyNet) };
    });

    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: [EXEC_SOURCE, `Last year: ${input.store === "all" ? "vm_yoy_both_stores" : `vm_yoy_${input.store}`} (historical import; channel revenue from the *_sales columns only)`],
      units: { yoy_pct: "% change vs the same weeks last year (364 days back)" },
      data: { weeks, last_year_weeks: weeks.map(yoyWeekIso), matched_last_year_weeks: ly.matched, metrics, by_week },
      missing,
      notes: [...notes, "Last year's weeks are the same weekdays 364 days back. For one week with week-on-week too, get_week_comparison gives the same YoY for that week."],
    };
  });
}

// ── Weekly trend (unusual weeks) ─────────────────────────────────────────────

const AVG_DEVIATION_FLAG_PCT = 15;

export type WeeklyTrendData = {
  weeks: Array<{
    week: string;
    net_sales: number;
    orders: number;
    aov: number | null;
    delivery_pct: number | null;
    net_sales_wow_pct: number | null;
    vs_period_average_pct: number | null;
    last_year_net_sales: number | null;
    yoy_pct: number | null;
    flags: string[];
  }>;
  period_average_net_sales: number;
  highest_week: string | null;
  lowest_week: string | null;
  totals: { weeks: number; net_sales: number; orders: number };
};

export async function getWeeklyTrend(input: RangeInput): Promise<AnalystResult<WeeklyTrendData>> {
  return runTool("get_weekly_trend", async () => {
    const { weeks: loaded, missing, notes } = await loadedWeeks(input.from, input.to);
    const stores = await resolveStores(input.store);
    const vmNames: string[] = stores.map((s) => s.vmName);
    // One extra week before the first, so the first week has a WoW too.
    const first = loaded[0];
    const before = addDaysIso(first, -7);
    const available = new Set((await getWeeks()).map((w) => w.week_start_iso));
    const fetchWeeks = available.has(before) ? [before, ...loaded] : loaded;
    // getExecChannelsMulti sums across the weeks it is given, so one call per week.
    const [exec, chansByWeek, ly] = await Promise.all([
      getExecMulti(fetchWeeks),
      Promise.all(fetchWeeks.map((w) => getExecChannelsMulti([w]))),
      getYoyMulti(loaded, yoyTable(input.store)),
    ]);
    const perWeek = new Map<string, Figures>();
    fetchWeeks.forEach((w, i) => {
      perWeek.set(w, figures(buildBreakdown(vmNames, exec.filter((r) => r.week_start === w), chansByWeek[i])));
    });
    const total = loaded.reduce((t, w) => t + perWeek.get(w)!.net_sales, 0);
    const avg = loaded.length ? total / loaded.length : 0;
    const t = EXCEPTION_THRESHOLDS;
    const rows = loaded.map((w) => {
      const f = perWeek.get(w)!;
      const p = perWeek.get(addDaysIso(w, -7));
      const wow = p ? changePct(f.net_sales, p.net_sales) : null;
      const vsAvg = changePct(f.net_sales, avg);
      const lyRow = ly.rows.find((r) => String(r.week_commencing).slice(0, 10) === yoyWeekIso(w));
      const lyNet = lyRow ? n(lyRow.total_sales) : null;
      const flags: string[] = [];
      if (wow != null && wow < t.salesDeclinePct) flags.push(`net sales down more than ${Math.abs(t.salesDeclinePct)}% on the week before`);
      if (vsAvg != null && Math.abs(vsAvg) > AVG_DEVIATION_FLAG_PCT) flags.push(`${vsAvg > 0 ? "above" : "below"} the period average by more than ${AVG_DEVIATION_FLAG_PCT}%`);
      if (f.orders === 0) flags.push("no channel orders loaded");
      return {
        week: w,
        net_sales: f.net_sales,
        orders: f.orders,
        aov: f.aov,
        delivery_pct: f.delivery_pct,
        net_sales_wow_pct: wow,
        vs_period_average_pct: vsAvg,
        last_year_net_sales: lyNet == null ? null : r2(lyNet),
        yoy_pct: changePct(f.net_sales, lyNet),
        flags,
      };
    });
    const hi = rows.reduce<(typeof rows)[number] | null>((b, r) => (!b || r.net_sales > b.net_sales ? r : b), null);
    const lo = rows.reduce<(typeof rows)[number] | null>((b, r) => (!b || r.net_sales < b.net_sales ? r : b), null);
    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: [EXEC_SOURCE, "Thresholds from the Weekly Exception report (EXCEPTION_THRESHOLDS)"],
      units: { net_sales: "GBP net", "*_pct": "% change", delivery_pct: "% of net sales" },
      data: {
        weeks: rows,
        period_average_net_sales: r2(avg),
        highest_week: hi?.week ?? null,
        lowest_week: lo?.week ?? null,
        totals: { weeks: rows.length, net_sales: r2(total), orders: rows.reduce((s, r) => s + r.orders, 0) },
      },
      missing,
      notes: [
        ...notes,
        `A week is flagged when net sales fall more than ${Math.abs(t.salesDeclinePct)}% on the week before (the Weekly Exception report's rule) or sit more than ${AVG_DEVIATION_FLAG_PCT}% from the period average. Explain flags with the figures given (channels, YoY), and say when the cause is not in the data.`,
      ],
    };
  });
}

// ── Loyalty ──────────────────────────────────────────────────────────────────

export type LoyaltyData = {
  weeks: Array<{
    week: string;
    loyalty_customers: number | null;
    member_orders: number | null;
    member_order_share_pct: number | null;
    member_net_sales: number | null;
    member_aov: number | null;
    signups: number | null;
    cumulative_signups: number | null;
  }>;
  member_base: { as_of_week: string; total_members: number; active_members: number; active_30d_members: number; lapsed_members: number } | null;
  totals: { member_orders: number; member_net_sales: number; signups: number };
};

export async function getLoyalty(input: RangeInput): Promise<AnalystResult<LoyaltyData>> {
  return runTool("get_loyalty", async () => {
    checkRange(input.from, input.to, 7 * 13);
    const wanted = weeksOverlapping(input.from, input.to);
    checkWeeks(wanted);
    const store = input.store === "all" ? LOYALTY_ALL_STORES : (await resolveStores(input.store))[0].vmName;
    const [sales, signups, base] = await Promise.all([
      getLoyaltyMemberSales(store),
      getLoyaltySignups(),
      getLoyaltyMemberBase(store),
    ]);
    const missing: string[] = [];
    const rows = wanted.map((w) => {
      const s = sales.find((r) => r.week_start === w);
      const g = signups.find((r) => r.week_start === w && r.store === store);
      if (!s) missing.push(`No loyalty sales row for the week of ${w}.`);
      return {
        week: w,
        loyalty_customers: s ? n(s.member_customers) : null,
        member_orders: s ? n(s.member_orders) : null,
        member_order_share_pct: s ? r2(100 * n(s.member_order_share)) : null,
        member_net_sales: s ? r2(n(s.member_net_sales)) : null,
        member_aov: s && s.member_aov != null ? r2(n(s.member_aov)) : null,
        signups: g ? n(g.signups) : null,
        cumulative_signups: g ? n(g.cumulative_signups) : null,
      };
    });
    const inRange = base.filter((b) => b.week_start <= addDaysIso(wanted[wanted.length - 1], 6)).sort((a, b) => a.week_start.localeCompare(b.week_start));
    const latest = inRange[inRange.length - 1] ?? null;
    if (!latest) missing.push("No member-base snapshot covers this range (snapshots start 2026-10-05).");
    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: ["Loyalty dashboard views (vm_v_loyalty_member_sales, vm_v_loyalty_signups, vm_v_loyalty_member_base)"],
      units: { loyalty_customers: "distinct members who ordered that week", member_net_sales: "GBP net", member_order_share_pct: "% of all orders" },
      data: {
        weeks: rows,
        member_base: latest
          ? {
              as_of_week: latest.week_start,
              total_members: n(latest.total_members),
              active_members: n(latest.active_members),
              active_30d_members: n(latest.active_30d_members),
              lapsed_members: n(latest.lapsed_members),
            }
          : null,
        totals: {
          member_orders: rows.reduce((t, r) => t + (r.member_orders ?? 0), 0),
          member_net_sales: r2(rows.reduce((t, r) => t + (r.member_net_sales ?? 0), 0)),
          signups: rows.reduce((t, r) => t + (r.signups ?? 0), 0),
        },
      },
      missing,
      notes: [
        "Weekly data only (whole weeks overlapping the range).",
        "loyalty_customers is distinct per WEEK; a member who ordered in two weeks counts in both, so weeks are never added up into a month's customer count. For 'how many loyalty customers', give the weekly figures and the member base (total / active members).",
        "store 'all' reads the 'All stores' rows, which count a member who used both stores once.",
      ],
    };
  });
}

// ── Channels over an exact calendar range ────────────────────────────────────

const DAILY_NET_START = "2026-03-02";
const DAILY_ORDERS_START = "2026-07-01";
const PAGE = 1000;

type RawRow = { store: string; week_start: string; channel: string | null; net_sales?: string | null; number_of_orders?: string | null };

async function rawDaily(table: string, column: string, stores: string[], from: string, to: string): Promise<RawRow[]> {
  const out: RawRow[] = [];
  for (let page = 0; page < 20; page++) {
    const { data, error } = await getVMSupabaseServer()
      .from(table)
      .select(`store, week_start, channel, ${column}`)
      .in("store", stores)
      .gte("week_start", from)
      .lte("week_start", to)
      .order("id")
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    const rows = (data ?? []) as unknown as RawRow[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
  throw new Error(`${table}: more rows than expected; narrow the range.`);
}

const num = (v: unknown) => {
  const x = Number(String(v ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(x) ? x : 0;
};

export type ChannelByDayData = {
  channels: Array<{ channel: string; group: "delivery" | "in_store"; net_sales: number; orders: number | null; share_of_net_pct: number | null; by_store: Record<string, { net_sales: number; orders: number | null }> }>;
  totals: {
    net_sales: number;
    orders: number | null;
    delivery: { net_sales: number; orders: number | null };
    in_store: { net_sales: number; orders: number | null };
    aggregators: { net_sales: number; orders: number | null };
    own_delivery: { net_sales: number; orders: number | null };
  };
};

export async function getChannelByDay(input: RangeInput): Promise<AnalystResult<ChannelByDayData>> {
  return runTool("get_channel_by_day", async () => {
    checkRange(input.from, input.to);
    const stores = await resolveStores(input.store);
    const vmNames: string[] = stores.map((s) => s.vmName);
    const notes: string[] = [];
    const missing: string[] = [];
    const yesterday = addDaysIso(todayLondon(), -1);
    const to = input.to > yesterday ? yesterday : input.to;
    if (to !== input.to) notes.push(`Today and later are not in the daily feed; range cut to ${to}.`);
    const from = input.from < DAILY_NET_START ? DAILY_NET_START : input.from;
    if (from !== input.from) missing.push(`No daily channel sales before ${DAILY_NET_START}.`);
    const ordersKnown = from >= DAILY_ORDERS_START;
    if (!ordersKnown) missing.push(`Daily channel ORDER counts start ${DAILY_ORDERS_START}; orders are null for this range (net sales are complete).`);
    if (from > to) throw new Error("Nothing in the daily feed for that range.");

    const [sales, orders] = await Promise.all([
      rawDaily("vm_daily_net_sales_by_channel_raw", "net_sales", vmNames, from, to),
      ordersKnown ? rawDaily("vm_daily_orders_by_channel_raw", "number_of_orders", vmNames, from, to) : Promise.resolve<RawRow[]>([]),
    ]);
    const days = daysBetween(from, to);
    for (const s of vmNames) {
      const have = new Set(sales.filter((r) => r.store === s).map((r) => r.week_start));
      const gaps = days.filter((d) => !have.has(d));
      if (gaps.length) missing.push(`${shortStore(s)}: no channel sales for ${gaps.join(", ")}.`);
    }

    type Acc = { net: number; orders: number; byStore: Record<string, { net: number; orders: number }> };
    const m = new Map<string, Acc>();
    const acc = (ch: string) => {
      const a = m.get(ch) ?? { net: 0, orders: 0, byStore: {} };
      m.set(ch, a);
      return a;
    };
    for (const r of sales) {
      if (!r.channel) continue;
      const a = acc(r.channel);
      const s = (a.byStore[shortStore(r.store)] ??= { net: 0, orders: 0 });
      a.net += num(r.net_sales);
      s.net += num(r.net_sales);
    }
    for (const r of orders) {
      if (!r.channel) continue;
      const a = acc(r.channel);
      const s = (a.byStore[shortStore(r.store)] ??= { net: 0, orders: 0 });
      a.orders += num(r.number_of_orders);
      s.orders += num(r.number_of_orders);
    }
    const totalNet = Array.from(m.values()).reduce((t, a) => t + a.net, 0);
    const group = (pred: (ch: string) => boolean) => {
      const list = Array.from(m.entries()).filter(([ch]) => pred(ch));
      return { net_sales: r2(list.reduce((t, [, a]) => t + a.net, 0)), orders: ordersKnown ? list.reduce((t, [, a]) => t + a.orders, 0) : null };
    };
    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: ["Vita Mojo daily net sales and orders by channel (vm_daily_net_sales_by_channel_raw, vm_daily_orders_by_channel_raw), synced overnight"],
      units: { net_sales: "GBP net", orders: "count", share_of_net_pct: "% of net sales in the range" },
      data: {
        channels: Array.from(m.entries())
          .map(([channel, a]) => ({
            channel,
            group: isDeliveryChannel(channel) ? ("delivery" as const) : ("in_store" as const),
            net_sales: r2(a.net),
            orders: ordersKnown ? a.orders : null,
            share_of_net_pct: pctOf(a.net, totalNet),
            by_store: Object.fromEntries(Object.entries(a.byStore).map(([k, v]) => [k, { net_sales: r2(v.net), orders: ordersKnown ? v.orders : null }])),
          }))
          .sort((a, b) => b.net_sales - a.net_sales),
        totals: {
          net_sales: r2(totalNet),
          orders: ordersKnown ? Array.from(m.values()).reduce((t, a) => t + a.orders, 0) : null,
          delivery: group(isDeliveryChannel),
          in_store: group((ch) => !isDeliveryChannel(ch)),
          aggregators: group((ch) => /deliveroo|uber|just\s*eat/i.test(ch)),
          own_delivery: group((ch) => /own|direct/i.test(ch)),
        },
      },
      missing,
      notes: [...notes, "Daily channel figures can differ by pennies from the weekly channel tables; for whole weeks get_channel_split matches the Executive dashboard exactly."],
    };
  });
}
