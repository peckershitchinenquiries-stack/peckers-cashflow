// When the stores trade: sales in an hour window on given days, by weekday over
// a range, and by daypart for a week. Same sources as the Daypart dashboard
// (app/(protected)/vm-analytics/daypart/page.tsx) and get_sales.
import { getVMSupabaseServer } from "@/lib/vm-analytics/client";
import {
  getDailyNetSalesByHour,
  getDaypartChannelDetail,
  getDaypartChannels,
  getHourlyNetActivity,
} from "@/lib/vm-analytics/queries";
import { shortStore } from "@/lib/vm-analytics/constants";
import { n } from "@/lib/vm-analytics/format";
import {
  addDaysIso,
  checkRange,
  daysBetween,
  intArg,
  pctOf,
  r2,
  resolveStores,
  resolveVmWeek,
  runTool,
  todayLondon,
} from "./common";
import type { AnalystResult, RangeInput, WeekInput } from "./types";

// Daily (and daily-by-hour) coverage starts here, as in sales.ts.
const DAILY_START = "2026-03-02";
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const weekdayOf = (iso: string) => WEEKDAYS[(new Date(`${iso}T12:00:00Z`).getUTCDay() + 6) % 7];
const hourLabel = (h: number) => `${String(h).padStart(2, "0")}:00`;

/** Range clipped to what the overnight daily feed can hold, with the reasons. */
function clipDaily(from: string, to: string) {
  const notes: string[] = [];
  const missing: string[] = [];
  const yesterday = addDaysIso(todayLondon(), -1);
  let end = to;
  if (end > yesterday) {
    end = yesterday;
    notes.push(`Today and later are not in the daily feed (it syncs overnight); range cut to ${end}. Use get_today_so_far for today.`);
  }
  let start = from;
  if (start < DAILY_START) {
    missing.push(`No daily sales before ${DAILY_START}; ${start} to ${addDaysIso(DAILY_START, -1)} is not covered.`);
    start = DAILY_START;
  }
  return { start, end, notes, missing };
}

// ── Hourly window ────────────────────────────────────────────────────────────

export type HourlySalesData = {
  hours: { from_hour: number; to_hour: number; label: string };
  window_total: { net_sales: number; days_with_data: number; avg_per_day: number | null; share_of_day_pct: number | null };
  by_store: Array<{ store: string; net_sales: number; share_of_day_pct: number | null }>;
  by_hour: Array<{ hour: string; net_sales: number; by_store: Record<string, number> }>;
  by_day?: Array<{ date: string; weekday: string; store: string; window_net_sales: number; day_net_sales: number }>;
};

export async function getHourlySales(
  input: RangeInput & { fromHour?: unknown; toHour?: unknown },
): Promise<AnalystResult<HourlySalesData>> {
  return runTool("get_hourly_sales", async () => {
    checkRange(input.from, input.to);
    const fromHour = intArg(input.fromHour, 0, 0, 23, "from_hour");
    const toHour = intArg(input.toHour, 24, 1, 24, "to_hour");
    if (toHour <= fromHour) throw new Error(`to_hour (${toHour}) must be after from_hour (${fromHour}).`);
    const stores = await resolveStores(input.store);
    const slugs = new Map<string, string>(stores.map((s) => [s.key, shortStore(s.vmName)]));
    const { start, end, notes, missing } = clipDaily(input.from, input.to);

    const rows = start <= end
      ? (await getDailyNetSalesByHour(start, end)).filter((r) => slugs.has(String(r.store_slug ?? "").toLowerCase()))
      : [];
    const storeOf = (r: { store_slug: string | null }) => slugs.get(String(r.store_slug ?? "").toLowerCase())!;
    const inWindow = rows.filter((r) => n(r.hour) >= fromHour && n(r.hour) < toHour);

    const days = start <= end ? daysBetween(start, end) : [];
    for (const s of slugs.values()) {
      const have = new Set(rows.filter((r) => storeOf(r) === s).map((r) => r.business_date));
      const gaps = days.filter((d) => !have.has(d));
      if (gaps.length) missing.push(`${s}: no hourly sales for ${gaps.join(", ")}.`);
    }

    const sum = (list: typeof rows) => list.reduce((t, r) => t + n(r.net_sales), 0);
    const windowNet = sum(inWindow);
    const dayNet = sum(rows);
    const daysWithData = new Set(rows.map((r) => r.business_date)).size;

    const byHour = new Map<number, { net: number; byStore: Record<string, number> }>();
    for (const r of inWindow) {
      const h = Math.trunc(n(r.hour));
      const c = byHour.get(h) ?? { net: 0, byStore: {} };
      c.net += n(r.net_sales);
      c.byStore[storeOf(r)] = (c.byStore[storeOf(r)] ?? 0) + n(r.net_sales);
      byHour.set(h, c);
    }

    const data: HourlySalesData = {
      hours: { from_hour: fromHour, to_hour: toHour, label: `${hourLabel(fromHour)}–${hourLabel(toHour % 24)}` },
      window_total: {
        net_sales: r2(windowNet),
        days_with_data: daysWithData,
        avg_per_day: daysWithData > 0 ? r2(windowNet / daysWithData) : null,
        share_of_day_pct: pctOf(windowNet, dayNet),
      },
      by_store: Array.from(slugs.values()).map((s) => {
        const w = sum(inWindow.filter((r) => storeOf(r) === s));
        return { store: s, net_sales: r2(w), share_of_day_pct: pctOf(w, sum(rows.filter((r) => storeOf(r) === s))) };
      }),
      by_hour: Array.from(byHour.entries())
        .sort(([a], [b]) => a - b)
        .map(([h, c]) => ({
          hour: `${hourLabel(h)}–${hourLabel((h + 1) % 24)}`,
          net_sales: r2(c.net),
          by_store: Object.fromEntries(Object.entries(c.byStore).map(([k, v]) => [k, r2(v)])),
        })),
    };
    if (days.length <= 14) {
      const keys = new Map<string, { w: number; d: number; store: string; date: string }>();
      for (const r of rows) {
        const k = `${r.business_date}|${storeOf(r)}`;
        const c = keys.get(k) ?? { w: 0, d: 0, store: storeOf(r), date: r.business_date };
        c.d += n(r.net_sales);
        if (n(r.hour) >= fromHour && n(r.hour) < toHour) c.w += n(r.net_sales);
        keys.set(k, c);
      }
      data.by_day = Array.from(keys.values())
        .sort((a, b) => a.date.localeCompare(b.date) || a.store.localeCompare(b.store))
        .map((c) => ({ date: c.date, weekday: weekdayOf(c.date), store: c.store, window_net_sales: r2(c.w), day_net_sales: r2(c.d) }));
    }
    notes.push(`The window covers whole clock hours from ${hourLabel(fromHour)} up to (not including) ${hourLabel(toHour % 24)}. Order counts are not available per hour per day.`);

    return {
      scope: { store: input.store, from: input.from, to: input.to, from_hour: String(fromHour), to_hour: String(toHour) },
      sources: ["Vita Mojo net sales by hour per day (Pro view vm_v_daily_net_sales_by_hour), as the Daypart heat map"],
      units: { net_sales: "GBP net", share_of_day_pct: "% of the same days' net sales" },
      data,
      missing,
      notes,
    };
  });
}

// ── By weekday ───────────────────────────────────────────────────────────────

type DayKpi = { store: string; business_date: string; net_sales: number | null; orders: number | null };

type WeekdayLine = {
  weekday: string;
  days: number;
  net_sales: number;
  avg_net_sales_per_day: number | null;
  orders: number;
  avg_orders_per_day: number | null;
  aov: number | null;
};

export type WeekdaySalesData = {
  weekdays: WeekdayLine[];
  busiest_by_avg_net_sales: string | null;
  quietest_by_avg_net_sales: string | null;
  busiest_by_avg_orders: string | null;
  by_store: Array<{ store: string; weekdays: WeekdayLine[]; busiest_by_avg_net_sales: string | null }>;
  totals: { days: number; net_sales: number; orders: number };
};

function weekdayLines(rows: DayKpi[]): WeekdayLine[] {
  return WEEKDAYS.map((weekday) => {
    const list = rows.filter((r) => weekdayOf(r.business_date) === weekday);
    const days = new Set(list.map((r) => r.business_date)).size;
    const net = list.reduce((t, r) => t + n(r.net_sales), 0);
    const orders = list.reduce((t, r) => t + n(r.orders), 0);
    return {
      weekday,
      days,
      net_sales: r2(net),
      avg_net_sales_per_day: days ? r2(net / days) : null,
      orders,
      avg_orders_per_day: days ? r2(orders / days) : null,
      aov: orders ? r2(net / orders) : null,
    };
  }).filter((l) => l.days > 0);
}

const pick = (lines: WeekdayLine[], key: "avg_net_sales_per_day" | "avg_orders_per_day", dir: 1 | -1) =>
  lines.reduce<WeekdayLine | null>((b, l) => (l[key] != null && (!b || dir * (l[key]! - b[key]!) > 0) ? l : b), null)?.weekday ?? null;

export async function getWeekdaySales(input: RangeInput): Promise<AnalystResult<WeekdaySalesData>> {
  return runTool("get_weekday_sales", async () => {
    checkRange(input.from, input.to);
    const stores = await resolveStores(input.store);
    const { start, end, notes, missing } = clipDaily(input.from, input.to);
    let rows: DayKpi[] = [];
    if (start <= end) {
      const { data, error } = await getVMSupabaseServer()
        .from("vm_v_daily_kpi")
        .select("store, business_date, net_sales, orders")
        .in("store", stores.map((s) => s.vmName))
        .gte("business_date", start)
        .lte("business_date", end);
      if (error) throw new Error(`vm_v_daily_kpi: ${error.message}`);
      // NULL net sales is a day that did not sync, not a day with no trade.
      rows = ((data ?? []) as DayKpi[]).filter((r) => r.net_sales != null);
    }
    const days = start <= end ? daysBetween(start, end) : [];
    for (const s of stores) {
      const have = new Set(rows.filter((r) => r.store === s.vmName).map((r) => r.business_date));
      const gaps = days.filter((d) => !have.has(d));
      if (gaps.length) missing.push(`${shortStore(s.vmName)}: no sales for ${gaps.join(", ")} (left out of the averages).`);
    }
    // Combined: one figure per date across the stores, so averages are per trading day.
    const combined: DayKpi[] = Array.from(
      rows.reduce((m, r) => {
        const c = m.get(r.business_date) ?? { store: "all", business_date: r.business_date, net_sales: 0, orders: 0 };
        c.net_sales = n(c.net_sales) + n(r.net_sales);
        c.orders = n(c.orders) + n(r.orders);
        return m.set(r.business_date, c);
      }, new Map<string, DayKpi>()).values(),
    );
    const lines = weekdayLines(combined);
    notes.push("Busiest/quietest compare the AVERAGE per day, so a weekday that occurs more often in the range is not favoured.");

    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: ["Vita Mojo daily KPI (Pro view vm_v_daily_kpi), as get_sales"],
      units: { net_sales: "GBP net", avg_net_sales_per_day: "GBP net per trading day", aov: "GBP (net ÷ orders)", orders: "count" },
      data: {
        weekdays: lines,
        busiest_by_avg_net_sales: pick(lines, "avg_net_sales_per_day", 1),
        quietest_by_avg_net_sales: pick(lines, "avg_net_sales_per_day", -1),
        busiest_by_avg_orders: pick(lines, "avg_orders_per_day", 1),
        by_store: stores.map((s) => {
          const sl = weekdayLines(rows.filter((r) => r.store === s.vmName));
          return { store: shortStore(s.vmName), weekdays: sl, busiest_by_avg_net_sales: pick(sl, "avg_net_sales_per_day", 1) };
        }),
        totals: {
          days: combined.length,
          net_sales: r2(rows.reduce((t, r) => t + n(r.net_sales), 0)),
          orders: rows.reduce((t, r) => t + n(r.orders), 0),
        },
      },
      missing,
      notes,
    };
  });
}

// ── By daypart ───────────────────────────────────────────────────────────────

// Rank 1 is the morning bucket, which the Daypart dashboard leaves out.
const MORNING_RANK = 1;
const isAggregator = (ch: string) => /deliveroo|uber|just\s*eat/i.test(ch);
const isOwn = (ch: string) => /own|direct/i.test(ch);

type DaypartLine = {
  daypart: string;
  orders: number;
  net_sales: number;
  aov: number | null;
  share_of_net_pct: number | null;
  delivery: { orders: number; net_sales: number; aov: number | null };
  in_store: { orders: number; net_sales: number; aov: number | null };
  own_delivery: { orders: number; net_sales: number } | null;
  aggregators: { orders: number; net_sales: number } | null;
};

export type DaypartSalesData = {
  week: string;
  dayparts: DaypartLine[];
  by_hour: Array<{ hour: string; orders: number; net_sales: number; aov: number | null }>;
  busiest_daypart: string | null;
  busiest_hour: string | null;
  totals: { orders: number; net_sales: number };
};

export async function getDaypartSales(input: WeekInput): Promise<AnalystResult<DaypartSalesData>> {
  return runTool("get_daypart_sales", async () => {
    const { week, notes } = await resolveVmWeek(input.weekStart);
    const stores = await resolveStores(input.store);
    const vmNames: string[] = stores.map((s) => s.vmName);
    const [detailAll, hourlyAll] = await Promise.all([getDaypartChannelDetail(week), getHourlyNetActivity(week)]);
    const detail = detailAll.filter((r) => vmNames.includes(r.store) && r.daypart_rank !== MORNING_RANK);
    const detailed = detail.length > 0;
    const basic = detailed ? [] : (await getDaypartChannels(week)).filter((r) => vmNames.includes(r.store) && r.daypart_rank !== MORNING_RANK);

    type Acc = { rank: number; o: number; r: number; dO: number; dR: number; iO: number; iR: number; ownO: number; ownR: number; aggO: number; aggR: number };
    const m = new Map<string, Acc>();
    const acc = (daypart: string, rank: number) => {
      const a = m.get(daypart) ?? { rank, o: 0, r: 0, dO: 0, dR: 0, iO: 0, iR: 0, ownO: 0, ownR: 0, aggO: 0, aggR: 0 };
      m.set(daypart, a);
      return a;
    };
    for (const r of detail) {
      const a = acc(r.daypart, r.daypart_rank);
      const o = n(r.orders), rev = n(r.net_sales);
      a.o += o; a.r += rev;
      if (r.channel_group === "delivery") { a.dO += o; a.dR += rev; } else { a.iO += o; a.iR += rev; }
      if (isOwn(r.channel_name)) { a.ownO += o; a.ownR += rev; } else if (isAggregator(r.channel_name)) { a.aggO += o; a.aggR += rev; }
    }
    for (const r of basic) {
      const a = acc(r.daypart, r.daypart_rank);
      const o = n(r.orders), rev = n(r.net_sales);
      a.o += o; a.r += rev;
      if (r.channel === "Delivery") { a.dO += o; a.dR += rev; } else if (r.channel === "In-store") { a.iO += o; a.iR += rev; }
    }
    const aov = (rev: number, o: number) => (o > 0 ? r2(rev / o) : null);
    const totalNet = Array.from(m.values()).reduce((t, a) => t + a.r, 0);
    const dayparts: DaypartLine[] = Array.from(m.entries())
      .sort(([, a], [, b]) => a.rank - b.rank)
      .map(([daypart, a]) => ({
        daypart,
        orders: a.o,
        net_sales: r2(a.r),
        aov: aov(a.r, a.o),
        share_of_net_pct: pctOf(a.r, totalNet),
        delivery: { orders: a.dO, net_sales: r2(a.dR), aov: aov(a.dR, a.dO) },
        in_store: { orders: a.iO, net_sales: r2(a.iR), aov: aov(a.iR, a.iO) },
        own_delivery: detailed ? { orders: a.ownO, net_sales: r2(a.ownR) } : null,
        aggregators: detailed ? { orders: a.aggO, net_sales: r2(a.aggR) } : null,
      }));

    const hours = new Map<number, { o: number; r: number }>();
    for (const r of hourlyAll.filter((x) => vmNames.includes(x.store))) {
      const h = Math.trunc(n(r.hour));
      const c = hours.get(h) ?? { o: 0, r: 0 };
      c.o += n(r.orders);
      c.r += n(r.net_sales);
      hours.set(h, c);
    }
    const byHour = Array.from(hours.entries())
      .sort(([a], [b]) => a - b)
      .map(([h, c]) => ({ hour: `${hourLabel(h)}–${hourLabel((h + 1) % 24)}`, orders: c.o, net_sales: r2(c.r), aov: aov(c.r, c.o) }));

    const missing: string[] = [];
    if (dayparts.length === 0) missing.push(`No daypart rows for the week of ${week}.`);
    if (byHour.length === 0) missing.push(`No hourly rows for the week of ${week}.`);
    if (!detailed && dayparts.length) notes.push("Only the delivery / in-store split is available this week, so own delivery and aggregators are null.");
    notes.push("Dayparts: Lunch 11:00–14:00, Afternoon 14:00–17:00, Dinner 17:00–20:00, Night 20:00–24:00. The morning bucket is left out, as on the dashboard.");

    return {
      scope: { store: input.store, week },
      sources: ["Vita Mojo daypart × channel (vm_v_daypart_channel_detail) and hourly net activity (vm_v_hourly_net_activity), as the Daypart dashboard"],
      units: { net_sales: "GBP net", aov: "GBP (net ÷ orders)", orders: "count", share_of_net_pct: "% of the week's daypart net sales" },
      data: {
        week,
        dayparts,
        by_hour: byHour,
        busiest_daypart: dayparts.reduce<DaypartLine | null>((b, d) => (!b || d.net_sales > b.net_sales ? d : b), null)?.daypart ?? null,
        busiest_hour: byHour.reduce<(typeof byHour)[number] | null>((b, h) => (!b || h.net_sales > b.net_sales ? h : b), null)?.hour ?? null,
        totals: { orders: dayparts.reduce((t, d) => t + d.orders, 0), net_sales: r2(totalNet) },
      },
      missing,
      notes,
    };
  });
}
