// The AI Analyst's read-only data tools. Every function only READS; none
// writes to PMS or the Pro project. The registry is what a model will be given
// as its tool list later, and what the admin test page drives today.
import { getChannelSplit } from "./channels";
import { getWeekComparison } from "./comparisons";
import { getLabour } from "./labour";
import { getTodaySoFar } from "./live";
import { getPayouts } from "./payouts";
import { getWeeklyProfit } from "./profit";
import { getSales } from "./sales";
import { describeAnalystViews, runReadonlyQuery, ROW_CAP } from "./readonly-sql";
import { getAttendance, getAttendanceIssues, getOnShiftNow, getPendingApprovals } from "./staff";
import { getCategorySales, getMealDealSales, getNewLaunchesSales, getTopProducts } from "./products";
import { getDailyMealDeals } from "./daily-meal-deals";
import { getDaypartSales, getHourlySales, getWeekdaySales } from "./trading";
import { getChannelByDay, getLoyalty, getStoreComparison, getWeeklyTrend, getYearOnYear } from "./vm-compare";
import { getLiveWageBill, getNiMonthly, getPayOwed } from "./wages";
import { parseStoreKey } from "./common";
import type { AnalystResult } from "./types";
import type { JsonSchema } from "@/lib/ai/types";

export type ToolInputKind = "range" | "week" | "store" | "month" | "sql" | "none";

export type AnalystTool = {
  name: string;
  description: string;
  input: ToolInputKind;
  /** Optional parameters on top of the input kind's required ones. */
  extra?: Record<string, JsonSchema>;
  run: (raw: Record<string, unknown>) => Promise<AnalystResult<unknown>>;
};

const str = (raw: Record<string, unknown>, k: string) => String(raw[k] ?? "");
const week = (raw: Record<string, unknown>) => ({ store: parseStoreKey(raw.store), weekStart: str(raw, "weekStart") });
const range = (raw: Record<string, unknown>) => ({ store: parseStoreKey(raw.store), from: str(raw, "from"), to: str(raw, "to") });

export const ANALYST_TOOLS: AnalystTool[] = [
  {
    name: "get_sales",
    description: "Net AND gross sales, orders, AOV, delivery % vs in-store % and new vs returning customers for any past day or date range (up to 92 days, from 2026-03-02). Use it for 'gross sales yesterday' or any past day; only today needs get_today_so_far.",
    input: "range",
    run: (raw) => getSales({ store: parseStoreKey(raw.store), from: str(raw, "from"), to: str(raw, "to") }),
  },
  {
    name: "get_channel_split",
    description: "Net sales and orders by channel (own delivery, Deliveroo, Uber Eats, Just Eat, kiosk, till, click & collect) for whole weeks, plus vs_previous: each channel and group against the same number of weeks just before, with change in £, % and orders, ranked, and the biggest riser / faller. Use for 'which channel grew most'.",
    input: "range",
    run: (raw) => getChannelSplit({ store: parseStoreKey(raw.store), from: str(raw, "from"), to: str(raw, "to") }),
  },
  {
    name: "get_week_comparison",
    description: "One week against the week before (WoW) and the same week last year (YoY): sales, channels, orders, AOV, customers, delivery %.",
    input: "week",
    run: (raw) => getWeekComparison({ store: parseStoreKey(raw.store), weekStart: str(raw, "weekStart") }),
  },
  {
    name: "get_today_so_far",
    description: "Today's gross sales and orders so far from the live feed.",
    input: "store",
    run: (raw) => getTodaySoFar({ store: parseStoreKey(raw.store) }),
  },
  {
    name: "get_labour",
    description: "Weekly labour cost, labour % of net sales, budget % and vs_budget_pts (labour % minus budget %, positive = over budget), per store, for completed weeks.",
    input: "range",
    run: (raw) => getLabour({ store: parseStoreKey(raw.store), from: str(raw, "from"), to: str(raw, "to") }),
  },
  {
    name: "get_weekly_profit",
    description: "Weekly P&L from the Weekly Report: gross margin, labour, store contribution, net margin (up to 8 weeks).",
    input: "range",
    run: (raw) => getWeeklyProfit({ store: parseStoreKey(raw.store), from: str(raw, "from"), to: str(raw, "to") }),
  },
  {
    name: "get_payouts",
    description: "Tuesday cash payout by payout week (any range up to 13 weeks): cash collected, wages paid in cash, adjustments, Post Office draw (what staff may call the 'Tuesday draw'), surplus. Returns totals per store and combined — use those for sums.",
    input: "range",
    run: (raw) => getPayouts({ store: parseStoreKey(raw.store), from: str(raw, "from"), to: str(raw, "to") }),
  },
  {
    name: "get_attendance",
    description: "Who worked on a day or a few days (up to 7): one row per person per day (name, type, store, first in / last out, hours, approval state), plus counts of people, days and hours per store and person type and overall (employees, managers, cover drivers). Use for 'who worked' and 'how many staff worked'.",
    input: "range",
    run: (raw) => getAttendance({ store: parseStoreKey(raw.store), from: str(raw, "from"), to: str(raw, "to") }),
  },
  {
    name: "get_on_shift_now",
    description: "Who is clocked in right now (name, type, store, clock-in time, hours so far) with counts per store and type, plus anyone booked on the rota for this moment who has not clocked in.",
    input: "store",
    run: (raw) => getOnShiftNow({ store: parseStoreKey(raw.store) }),
  },
  {
    name: "get_pending_approvals",
    description: "Completed work still waiting for sign-off on Daily Approval (not paid until approved): counts per store and type, counts per date, and the items.",
    input: "store",
    run: (raw) => getPendingApprovals({ store: parseStoreKey(raw.store) }),
  },
  {
    name: "get_attendance_issues",
    description: "Attendance health for a range (up to 31 days): attendance days, people, hours, unapproved days, auto clock-outs, manual entries and booked rota shifts nobody clocked in for, with counts per store and overall, by_person counts (who was auto clocked out most), and the lists.",
    input: "range",
    run: (raw) => getAttendanceIssues({ store: parseStoreKey(raw.store), from: str(raw, "from"), to: str(raw, "to") }),
  },
  {
    name: "get_top_products",
    description: "Top menu items for one completed week by net sales (or units), with last week and WoW %, as the Product Performance dashboard (drinks, sides and sauces left out unless include_drinks_and_sides). Returns totals for the listed items and for all ranked items.",
    input: "week",
    extra: {
      limit: { type: "integer", description: "How many items, 1-50 (default 10)." },
      rank_by: { type: "string", enum: ["net_sales", "units"], description: "Rank by net sales (default) or units sold (the dashboard's own order)." },
      include_drinks_and_sides: { type: "boolean", description: "Include drinks, sides and sauces (default false)." },
    },
    run: (raw) => getTopProducts({ ...week(raw), limit: raw.limit, rankBy: raw.rank_by, includeDrinksAndSides: raw.include_drinks_and_sides }),
  },
  {
    name: "get_category_sales",
    description: "Net sales and units per menu category for one completed week, with WoW % (combined and per store), each category's top items, and the biggest rise and fall. Use for 'which category grew / fell most'.",
    input: "week",
    run: (raw) => getCategorySales(week(raw)),
  },
  {
    name: "get_new_launches",
    description: "How the curated new launches sold in one completed week: units, net sales, WoW %, and launches that sold nothing.",
    input: "week",
    run: (raw) => getNewLaunchesSales(week(raw)),
  },
  {
    name: "get_meal_deals",
    description: "Meal deals for one completed week: how many of each deal were sold and their net sales (totals.deals_sold answers 'how many meal deals', lunchtime.deals_sold 'how many lunchtime deals'), baskets containing a deal with last week, and deal baskets by channel.",
    input: "week",
    run: (raw) => getMealDealSales(week(raw)),
  },
  {
    name: "get_daily_meal_deals",
    description: "Meal deals and LUNCHTIME deals for any past day or date range (up to 92 days, from 2026-03-02, not today): lunchtime and all-deal totals per store, each deal's count and net sales, and per day for up to 31 days. Use it for 'lunchtime deals yesterday', 'lunch deals on Friday' or 'which day sells most lunch deals'.",
    input: "range",
    run: (raw) => getDailyMealDeals(range(raw)),
  },
  {
    name: "get_hourly_sales",
    description: "Net sales in an hour window (e.g. 12:00-14:00 = from_hour 12, to_hour 14) over a day or date range (from 2026-03-02, not today): window total, average per day, share of the day, by hour and by store, and per day for up to 14 days. No order counts at this grain.",
    input: "range",
    extra: {
      from_hour: { type: "integer", description: "First hour included, 0-23 (default 0)." },
      to_hour: { type: "integer", description: "Hour the window ends at, NOT included, 1-24 (default 24). 12 to 14 covers 12:00-13:59." },
    },
    run: (raw) => getHourlySales({ ...range(raw), fromHour: raw.from_hour, toHour: raw.to_hour }),
  },
  {
    name: "get_weekday_sales",
    description: "Sales by day of the week over a date range (up to 92 days, from 2026-03-02): per weekday the days counted, total and average net sales and orders per day, AOV, and the busiest / quietest weekday (by average), combined and per store. Use for 'busiest day'.",
    input: "range",
    run: (raw) => getWeekdaySales(range(raw)),
  },
  {
    name: "get_daypart_sales",
    description: "One completed week by daypart (Lunch 11-14, Afternoon 14-17, Dinner 17-20, Night 20-24): orders, net sales, AOV, share, delivery vs in-store, own delivery vs aggregators; plus orders and net sales per clock hour for the week, and the busiest daypart and hour.",
    input: "week",
    run: (raw) => getDaypartSales(week(raw)),
  },
  {
    name: "get_store_comparison",
    description: "Hitchin vs Stevenage for one completed week, as the Store Comparison dashboard: net sales, orders, AOV (blended, delivery, in-store), customers, new-customer %, delivery / in-store / own-delivery / aggregator %, WoW %, the Stevenage-minus-Hitchin difference for each, and the combined figures. The store argument is ignored.",
    input: "week",
    run: (raw) => getStoreComparison(week(raw)),
  },
  {
    name: "get_year_on_year",
    description: "Whole weeks overlapping a range (up to 13 weeks) against the same weeks last year: net sales, delivery / in-store / own / aggregator, orders, AOV, customers, shares and each channel, plus YoY % per week. For one week with WoW as well, get_week_comparison.",
    input: "range",
    run: (raw) => getYearOnYear(range(raw)),
  },
  {
    name: "get_weekly_trend",
    description: "Week-by-week net sales, orders, AOV, delivery %, WoW %, distance from the period average and YoY % for up to 13 weeks (a quarter), with flags on unusual weeks (the Weekly Exception rule) and the highest / lowest week. Use for 'which weeks were unusual'.",
    input: "range",
    run: (raw) => getWeeklyTrend(range(raw)),
  },
  {
    name: "get_loyalty",
    description: "Loyalty per week for up to 13 weeks: loyalty customers (distinct members who ordered that week), member orders and share of orders, member net sales and AOV, sign-ups, plus the latest member base (total / active / lapsed members). Store 'all' uses the All-stores rows.",
    input: "range",
    run: (raw) => getLoyalty(range(raw)),
  },
  {
    name: "get_channel_by_day",
    description: "Net sales and orders per channel for an EXACT calendar range such as a month (up to 92 days), from the daily channel feed: per channel and store, plus totals for delivery, in-store, aggregators and own delivery. Net sales from 2026-03-02; orders only from 2026-07-01. For whole weeks, get_channel_split.",
    input: "range",
    run: (raw) => getChannelByDay(range(raw)),
  },
  {
    name: "get_live_wage_bill",
    description: "Today's wage bill so far, as the Live board's 'Wage so far': per person (employees at their NI rate x hours clocked so far, managers' fixed daily wage once clocked in, cover drivers' hours and drops) with totals per store and overall.",
    input: "store",
    run: (raw) => getLiveWageBill({ store: parseStoreKey(raw.store) }),
  },
  {
    name: "get_pay_owed",
    description: "What staff are owed so far for THIS work week (Mon to today) on next Tuesday's cash payout: approved work only, cash wages and delivery pay per person and per store, with totals. Unapproved work is not counted (see get_pending_approvals).",
    input: "store",
    run: (raw) => getPayOwed({ store: parseStoreKey(raw.store) }),
  },
  {
    name: "get_ni_monthly",
    description: "NI Monthly Summary for a calendar month (last 12 months): per store (home store) and person, total approved hours, NI hours and NI wages (capped at the monthly policy figure), cash hours and cash wages, with totals per store and overall. Manual NI lines included.",
    input: "month",
    run: (raw) => getNiMonthly({ store: parseStoreKey(raw.store), month: str(raw, "month") }),
  },
  {
    name: "describe_analyst_views",
    description: "Lists the read-only views of both databases (analyst_ro on PMS, analyst_vm on VM Analytics) with what every column means. The same catalogue is already in your instructions, so call this only if a query fails on a view or column name.",
    input: "none",
    run: () => describeAnalystViews(),
  },
  {
    name: "run_readonly_query",
    description: `Runs ONE SELECT over ONE database's read-only views (catalogue in your instructions) for long-tail questions the curated tools don't answer. database "pms": analyst_ro views (rota, attendance, deliveries, daily cash, payout lines, NI lines, weekly report status, alerts). database "vm": analyst_vm views of Vita Mojo sales (daily / hourly / weekday / daypart / channel / product / category / meal-deal / platform / year-on-year / loyalty). The two cannot be joined. Prefer the curated tools where one fits. Max ${ROW_CAP} rows, 5 seconds.`,
    input: "sql",
    run: (raw) => runReadonlyQuery({ sql: raw.sql, database: raw.database }),
  },
];

export async function runAnalystTool(name: string, raw: Record<string, unknown>): Promise<AnalystResult<unknown>> {
  const tool = ANALYST_TOOLS.find((t) => t.name === name);
  if (!tool) return { ok: false, tool: name, error: `Unknown tool "${name}".` };
  try {
    return await tool.run(raw);
  } catch (err) {
    return { ok: false, tool: name, error: err instanceof Error ? err.message : String(err) };
  }
}
