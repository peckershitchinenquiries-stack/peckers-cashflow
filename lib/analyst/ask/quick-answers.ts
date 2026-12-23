// Quick questions: fixed tool calls with dates resolved here (London time),
// rendered as deterministic markdown. No model is called. To add one, append
// an entry: an id, a button label, the calls, and a render function.
import "server-only";
import type { AnalystOk, AnalystResult } from "@/lib/analyst/data/types";
import type { SalesData } from "@/lib/analyst/data/sales";
import type { DailyMealDealsData } from "@/lib/analyst/data/daily-meal-deals";
import type { TodaySoFarData } from "@/lib/analyst/data/live";
import type { WeekComparisonData } from "@/lib/analyst/data/comparisons";
import type { LabourData } from "@/lib/analyst/data/labour";
import type { PayoutData } from "@/lib/analyst/data/payouts";
import type { AttendanceData, OnShiftData, PendingData } from "@/lib/analyst/data/staff";
import { addDaysIso, changePct } from "@/lib/analyst/data/common";
import { weekContext, type WeekContext } from "./prompts";
import {
  attendanceCountsTable,
  attendanceListTable,
  change,
  comparisonTable,
  day,
  dayVsDayTable,
  failed,
  footer,
  gbp,
  labourTable,
  lunchDealsByDayTable,
  lunchDealsTable,
  num,
  onShiftMarkdown,
  payoutTable,
  pendingMarkdown,
  pct,
  salesTable,
  todayTable,
} from "./render";

export type QuickCall = { tool: string; input: Record<string, unknown> };

export type QuickDef = {
  id: string;
  label: string;
  calls: (w: WeekContext) => QuickCall[];
  /** Results arrive in the order of `calls`. Only called when every call succeeded. */
  render: (results: AnalystOk<unknown>[], w: WeekContext) => string;
};

const yesterday = (w: WeekContext) => addDaysIso(w.today, -1);
const data = <T,>(r: AnalystOk<unknown>) => r.data as T;

/** "Hitchin 22, Stevenage 34" from a subtotal's per-store counts. */
const perStore = (d: DailyMealDealsData, by: DailyMealDealsData["lunchtime"]["by_store"]) =>
  d.stores.map((s) => `${s.replace(/^Peckers\s+/i, "")} ${num(by[s]?.deals_sold ?? 0)}`).join(", ");

function lunchHeadline(d: DailyMealDealsData, when: string): string {
  if (d.lunchtime.deals_sold === 0) return `**No lunchtime deals sold ${when}.**`;
  return `**${num(d.lunchtime.deals_sold)} lunchtime deals ${when}** (${gbp(d.lunchtime.net_sales)} net): ${perStore(d, d.lunchtime.by_store)}.`;
}

const allDealsLine = (d: DailyMealDealsData) =>
  `All meal deals, lunchtime included: ${num(d.all_deals.deals_sold)} (${gbp(d.all_deals.net_sales)} net).`;

export const QUICK_ANSWERS: QuickDef[] = [
  {
    id: "yesterday_sales",
    label: "Yesterday's sales",
    calls: (w) => [{ tool: "get_sales", input: { store: "all", from: yesterday(w), to: yesterday(w) } }],
    render: ([r], w) => {
      const d = data<SalesData>(r);
      const gross = d.total.gross_sales == null ? "" : ` (${gbp(d.total.gross_sales)} gross)`;
      return `**Net sales ${day(yesterday(w))}: ${gbp(d.total.net_sales)}**${gross} across both stores.\n\n${salesTable(d)}`;
    },
  },
  {
    id: "yesterday_vs_last_week",
    label: "Yesterday vs same day last week",
    calls: (w) => [
      { tool: "get_sales", input: { store: "all", from: yesterday(w), to: yesterday(w) } },
      { tool: "get_sales", input: { store: "all", from: addDaysIso(yesterday(w), -7), to: addDaysIso(yesterday(w), -7) } },
    ],
    render: ([r1, r2], w) => {
      const a = data<SalesData>(r1), b = data<SalesData>(r2);
      const y = yesterday(w), ly = addDaysIso(y, -7);
      const diff = changePct(a.total.net_sales, b.total.net_sales);
      const vs = diff == null ? `against ${gbp(b.total.net_sales)} on ${day(ly)}` : `${change(diff)} on ${day(ly)} (${gbp(b.total.net_sales)})`;
      return `**Net sales ${day(y)}: ${gbp(a.total.net_sales)}**, ${vs}, both stores.\n\n${dayVsDayTable(a, b, y, ly)}`;
    },
  },
  {
    id: "lunch_deals_yesterday",
    label: "Lunchtime deals yesterday",
    calls: (w) => [{ tool: "get_daily_meal_deals", input: { store: "all", from: yesterday(w), to: yesterday(w) } }],
    render: ([r], w) => {
      const d = data<DailyMealDealsData>(r);
      return [lunchHeadline(d, `on ${day(yesterday(w))}`), lunchDealsTable(d), allDealsLine(d)].join("\n\n");
    },
  },
  {
    id: "lunch_deals_last_week",
    label: "Lunchtime deals last week",
    calls: (w) => [{ tool: "get_daily_meal_deals", input: { store: "all", from: w.lastWorkWeek.start, to: w.lastWorkWeek.end } }],
    render: ([r], w) => {
      const d = data<DailyMealDealsData>(r);
      return [
        lunchHeadline(d, `in the week ${day(w.lastWorkWeek.start)}–${day(w.lastWorkWeek.end)}`),
        lunchDealsTable(d),
        lunchDealsByDayTable(d),
        allDealsLine(d),
      ].join("\n\n");
    },
  },
  {
    id: "today_so_far",
    label: "Today so far",
    calls: () => [{ tool: "get_today_so_far", input: { store: "all" } }],
    render: ([r]) => {
      const d = data<TodaySoFarData>(r);
      const asOf = d.as_of ? new Date(d.as_of).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" }) : "now";
      return [
        `**${gbp(d.gross_sales)} gross so far today** (${num(d.orders)} orders), as of ${asOf}.`,
        todayTable(d),
        "_These are GROSS sales from the live feed; daily and weekly figures elsewhere are NET, so don't compare them directly._",
        d.stale ? "_The live feed says it is behind; figures may be out of date._" : "",
      ].filter(Boolean).join("\n\n");
    },
  },
  {
    id: "last_week_vs_before",
    label: "Last week vs week before",
    calls: (w) => [{ tool: "get_week_comparison", input: { store: "all", weekStart: w.lastWorkWeek.start } }],
    render: ([r], w) => {
      const d = data<WeekComparisonData>(r);
      return `Both stores, work week ${day(w.lastWorkWeek.start)}–${day(w.lastWorkWeek.end)} against the week before and the same week last year.\n\n${comparisonTable(d)}`;
    },
  },
  {
    id: "who_worked_yesterday",
    label: "Who worked yesterday",
    calls: (w) => [{ tool: "get_attendance", input: { store: "all", from: yesterday(w), to: yesterday(w) } }],
    render: ([r], w) => {
      const d = data<AttendanceData>(r);
      const total = d.counts.find((c) => c.all_stores && c.all_types);
      if (!total) return `**Nobody clocked in on ${day(yesterday(w))}.**`;
      return [
        `**${num(total.people)} ${total.people === 1 ? "person" : "people"} worked on ${day(yesterday(w))}**, managers and cover drivers included.`,
        attendanceCountsTable(d.counts),
        attendanceListTable(d, false),
      ].join("\n\n");
    },
  },
  {
    id: "on_shift_now",
    label: "Who's on shift now",
    calls: () => [{ tool: "get_on_shift_now", input: { store: "all" } }],
    render: ([r]) => onShiftMarkdown(data<OnShiftData>(r)),
  },
  {
    id: "pending_approvals",
    label: "Pending approvals",
    calls: () => [{ tool: "get_pending_approvals", input: { store: "all" } }],
    render: ([r]) => pendingMarkdown(data<PendingData>(r)),
  },
  {
    id: "post_office_draws",
    label: "Post Office draws, last 5 weeks",
    // payout_week is the Monday of the paying Tuesday; this week's pays last work week.
    calls: (w) => [{ tool: "get_payouts", input: { store: "all", from: addDaysIso(w.thisMonday, -28), to: addDaysIso(w.thisMonday, 6) } }],
    render: ([r]) => {
      const d = data<PayoutData>(r);
      return `**Post Office draw over the last 5 payouts: ${gbp(d.totals.all_stores.post_office_draw)}** across both stores (${num(d.totals.all_stores.weeks)} payout week${d.totals.all_stores.weeks === 1 ? "" : "s"} found).\n\n${payoutTable(d)}\n\n_A draft payout can still be regenerated; a confirmed one is locked._`;
    },
  },
  {
    id: "labour_last_week",
    label: "Labour % last week",
    calls: (w) => [{ tool: "get_labour", input: { store: "all", from: w.lastWorkWeek.start, to: w.lastWorkWeek.end } }],
    render: ([r], w) => {
      const d = data<LabourData>(r);
      const both = d.combined_by_week?.[0];
      const lead = both ? `**Labour ${both.labour_pct == null ? "% not available" : pct(both.labour_pct)} of net sales** for work week ${day(w.lastWorkWeek.start)}–${day(w.lastWorkWeek.end)}, both stores (${gbp(both.labour_cost)} on ${gbp(both.net_sales)}).` : "";
      return [lead, labourTable(d)].filter(Boolean).join("\n\n");
    },
  },
];

export function quickMenu(): Array<{ id: string; label: string }> {
  return QUICK_ANSWERS.map((q) => ({ id: q.id, label: q.label }));
}

export function findQuick(id: string): QuickDef | null {
  return QUICK_ANSWERS.find((q) => q.id === id) ?? null;
}

/** Builds the saved answer: the rendered card, or each failure stated plainly. */
export function renderQuick(def: QuickDef, results: AnalystResult<unknown>[], w = weekContext()): string {
  const errors = results.map(failed).filter((x): x is string => Boolean(x));
  const body = errors.length ? errors.join("\n\n") : def.render(results as AnalystOk<unknown>[], w);
  const foot = footer(results);
  return foot ? `${body}\n\n${foot}` : body;
}
