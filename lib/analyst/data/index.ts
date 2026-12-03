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
import { parseStoreKey } from "./common";
import type { AnalystResult } from "./types";

export type ToolInputKind = "range" | "week" | "store" | "sql" | "none";

export type AnalystTool = {
  name: string;
  description: string;
  input: ToolInputKind;
  run: (raw: Record<string, unknown>) => Promise<AnalystResult<unknown>>;
};

const str = (raw: Record<string, unknown>, k: string) => String(raw[k] ?? "");

export const ANALYST_TOOLS: AnalystTool[] = [
  {
    name: "get_sales",
    description: "Net sales, orders, AOV, delivery % vs in-store % and new vs returning customers for a day or date range (up to 92 days).",
    input: "range",
    run: (raw) => getSales({ store: parseStoreKey(raw.store), from: str(raw, "from"), to: str(raw, "to") }),
  },
  {
    name: "get_channel_split",
    description: "Net sales and orders by channel (own delivery, Deliveroo, Uber Eats, Just Eat, kiosk, till, click & collect) for whole weeks.",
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
    description: "Weekly labour cost, labour % of net sales and budget %, per store, for completed weeks.",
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
    name: "describe_analyst_views",
    description: "Lists the read-only PMS views (staff, attendance, shifts, rota, approvals, deliveries, daily cash, payouts and their lines/adjustments, manual NI lines, weekly reports, alerts) with what every column means. Call before writing SQL.",
    input: "none",
    run: () => describeAnalystViews(),
  },
  {
    name: "run_readonly_query",
    description: `Runs ONE SELECT over the analyst_ro views for long-tail questions: attendance, rota, deliveries, daily cash, stored payout lines and Post Office draws, weekly report status, alerts. Prefer the curated tools for sales, labour % and profit. Max ${ROW_CAP} rows, 5 seconds.`,
    input: "sql",
    run: (raw) => runReadonlyQuery({ sql: raw.sql }),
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
