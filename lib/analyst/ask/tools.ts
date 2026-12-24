import "server-only";
import { createHash } from "crypto";
import { ANALYST_TOOLS, runAnalystTool, type ToolInputKind } from "@/lib/analyst/data";
import { addDaysIso, mondayOf, todayLondon } from "@/lib/analyst/data/common";
import type { AnalystResult } from "@/lib/analyst/data/types";
import type { AgentTool } from "@/lib/ai/agent";
import type { JsonSchema } from "@/lib/ai/types";
import { getAnalystDb } from "./db";

/** A result longer than this is cut before the model sees it; it is resent every later round, so it is kept to ~6k tokens. */
const MAX_RESULT_CHARS = 24_000;

const DATE: JsonSchema = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" };
const STORE: JsonSchema = {
  type: "string",
  enum: ["hitchin", "stevenage", "all"],
  description: 'Which store: "hitchin", "stevenage", or "all" for both.',
};

function schemaFor(kind: ToolInputKind, extra: Record<string, JsonSchema> = {}): JsonSchema {
  // The kind's own fields are required; a tool's extra fields are optional.
  const obj = (properties: Record<string, JsonSchema>): JsonSchema => ({
    type: "object",
    properties: { ...properties, ...extra },
    required: Object.keys(properties),
    additionalProperties: false,
  });
  switch (kind) {
    case "range":
      return obj({
        store: STORE,
        from: { ...DATE, description: "First day, YYYY-MM-DD (UK date)." },
        to: { ...DATE, description: "Last day, YYYY-MM-DD (UK date), inclusive." },
      });
    case "week":
      return obj({ store: STORE, weekStart: { ...DATE, description: "The Monday the week starts on, YYYY-MM-DD." } });
    case "store":
      return obj({ store: STORE });
    case "month":
      return obj({ store: STORE, month: { type: "string", pattern: "^\\d{4}-\\d{2}$", description: "Calendar month, YYYY-MM." } });
    case "sql":
      return obj({
        sql: { type: "string", description: "One SELECT over ONE database's views. Use sum() for any total." },
        database: {
          type: "string",
          enum: ["pms", "vm"],
          description: '"pms" for analyst_ro views (staff, rota, cash, payouts, alerts); "vm" for analyst_vm views (Vita Mojo sales).',
        },
      });
    case "none":
      return { type: "object", properties: {}, additionalProperties: false };
  }
}

// Seconds a result may be reused. Closed past periods change rarely (a late
// approval at most), so they keep longer than anything touching today.
function ttlSeconds(name: string, kind: ToolInputKind, input: Record<string, unknown>): number {
  if (name === "describe_analyst_views") return 24 * 3600;
  if (name === "get_today_so_far" || name === "get_on_shift_now" || name === "get_live_wage_bill") return 60;
  if (name === "get_pending_approvals" || name === "get_pay_owed") return 120;
  if (name === "get_payouts") return 5 * 60;
  // Approvals keep landing on past days, and the current month is still open.
  if (name === "get_ni_monthly") return String(input.month ?? "") < todayLondon().slice(0, 7) ? 1800 : 300;
  if (kind === "sql") return 120;
  // Approvals and late manual entries keep changing past attendance for days.
  if (name === "get_attendance" || name === "get_attendance_issues") {
    return String(input.to ?? "") < todayLondon() ? 600 : 60;
  }
  const today = todayLondon();
  const end = kind === "range" ? String(input.to ?? "") : kind === "week" ? addDaysIso(String(input.weekStart ?? today), 6) : today;
  if (kind === "week" && mondayOf(String(input.weekStart ?? today)) !== String(input.weekStart ?? "")) return 120;
  return end && end < today ? 3600 : 120;
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export function toolKind(name: string): ToolInputKind | null {
  return ANALYST_TOOLS.find((t) => t.name === name)?.input ?? null;
}

/**
 * Runs a data tool through the shared result cache. Used by the model, quick answers and the brief.
 * `fresh` skips the cached copy (the brief must reflect a Weekly Report or payout edited minutes ago) but still refreshes it.
 */
export async function cachedRun(
  name: string,
  kind: ToolInputKind,
  input: Record<string, unknown>,
  opts: { fresh?: boolean } = {},
): Promise<{ result: AnalystResult<unknown>; cached: boolean }> {
  // v5: get_meal_deals adds a lunchtime subtotal; older copies lack it.
  const key = createHash("sha256").update(`v5|${name}|${stableJson(input)}`).digest("hex");
  const db = getAnalystDb();
  // The cache is an optimisation: any failure here falls through to a live run.
  if (!opts.fresh) {
    try {
      const { data } = await db.from("tool_cache").select("result, expires_at").eq("cache_key", key).maybeSingle();
      const row = data as { result: AnalystResult<unknown>; expires_at: string } | null;
      if (row && Date.parse(row.expires_at) > Date.now()) return { result: row.result, cached: true };
    } catch {
      // live run below
    }
  }
  const result = await runAnalystTool(name, input);
  if (result.ok) {
    // A catalogue missing one database (not set up yet) must not stick for a day.
    const ttl = name === "describe_analyst_views" && result.missing.length ? 300 : ttlSeconds(name, kind, input);
    void db
      .from("tool_cache")
      .upsert({ cache_key: key, tool: name, result, created_at: new Date().toISOString(), expires_at: new Date(Date.now() + ttl * 1000).toISOString() })
      .then(() => {
        if (Math.random() < 0.05) return db.from("tool_cache").delete().lt("expires_at", new Date().toISOString());
      })
      .then(undefined, () => undefined);
  }
  return { result, cached: false };
}

function forModel(result: AnalystResult<unknown>): string {
  const json = JSON.stringify(result);
  // The catalogue is a reference the model needs whole, and it is only called as a fallback.
  if (json.length <= MAX_RESULT_CHARS || result.tool === "describe_analyst_views") return json;
  return JSON.stringify({
    ok: result.ok,
    tool: result.tool,
    truncated: true,
    note: `This result was ${json.length} characters and was cut to ${MAX_RESULT_CHARS}. Narrow the question (fewer days, one store, or an aggregate SQL query) instead of quoting partial figures.`,
    partial_json: json.slice(0, MAX_RESULT_CHARS),
  });
}

const LABELS: Record<string, string> = {
  get_sales: "Fetching sales",
  get_channel_split: "Splitting sales by channel",
  get_week_comparison: "Comparing weeks",
  get_today_so_far: "Reading today's live sales",
  get_labour: "Costing labour",
  get_weekly_profit: "Reading the weekly P&L",
  get_payouts: "Reading payouts",
  get_attendance: "Checking attendance",
  get_on_shift_now: "Checking who's on shift",
  get_pending_approvals: "Checking pending approvals",
  get_attendance_issues: "Checking attendance issues",
  get_top_products: "Ranking products",
  get_category_sales: "Comparing menu categories",
  get_new_launches: "Checking new launches",
  get_meal_deals: "Counting meal deals",
  get_daily_meal_deals: "Counting meal deals by day",
  get_hourly_sales: "Reading hourly sales",
  get_weekday_sales: "Comparing weekdays",
  get_daypart_sales: "Reading dayparts",
  get_store_comparison: "Comparing the stores",
  get_year_on_year: "Comparing with last year",
  get_weekly_trend: "Reading the weekly trend",
  get_loyalty: "Reading loyalty",
  get_channel_by_day: "Splitting sales by channel",
  get_live_wage_bill: "Costing today's wages",
  get_pay_owed: "Working out pay owed",
  get_ni_monthly: "Reading NI monthly",
  describe_analyst_views: "Reading the view catalogue",
};

/** The progress line shown while a tool runs, e.g. "Querying attendance days, shifts". */
export function toolLabel(name: string, input: Record<string, unknown>): string {
  if (name === "run_readonly_query") {
    const sql = String(input.sql ?? "").toLowerCase();
    const views = Array.from(new Set(Array.from(sql.matchAll(/\b(?:from|join)\s+(?:analyst_(?:ro|vm)\.)?([a-z_]+)/g), (m) => m[1])));
    return views.length ? `Querying ${views.map((v) => v.replace(/_/g, " ")).join(", ")}` : "Running a query";
  }
  return LABELS[name] ?? `Running ${name}`;
}

/**
 * Both databases' view catalogues as compact text for the cached system prompt,
 * so the model can write SQL without a describe_analyst_views round. Null if
 * nothing can be read; the model then falls back to the tool.
 */
export async function viewCatalogue(): Promise<string | null> {
  const { result } = await cachedRun("describe_analyst_views", "none", {}).catch(() => ({ result: null }));
  if (!result?.ok) return null;
  type View = { view: string; database?: string; description: string | null; columns: Array<{ name: string; type: string; description: string | null }> };
  const views = (result.data as { views: View[] }).views;
  if (!views.length) return null;
  const heads: Record<string, string> = {
    pms: 'database "pms" (schema analyst_ro): staff, attendance, rota, deliveries, cash, payouts, NI lines, weekly reports, alerts',
    vm: 'database "vm" (schema analyst_vm): Vita Mojo sales',
  };
  const lines: string[] = [];
  for (const db of ["pms", "vm"]) {
    const list = views.filter((v) => (v.database ?? "pms") === db);
    if (!list.length) {
      lines.push(`## ${heads[db]}: NOT AVAILABLE right now (not set up or unreachable); use the curated tools instead.`);
      continue;
    }
    lines.push(`## ${heads[db]}`);
    for (const v of list) {
      lines.push(`${v.view}${v.description ? ` — ${v.description}` : ""}`);
      for (const c of v.columns) lines.push(`  ${c.name} (${c.type})${c.description ? `: ${c.description}` : ""}`);
    }
  }
  return lines.join("\n");
}

/** The analyst data tools as the agent sees them: schemas + a cached, read-only runner. */
export function analystAgentTools(): AgentTool[] {
  return ANALYST_TOOLS.map((t) => ({
    spec: { name: t.name, description: t.description, parameters: schemaFor(t.input, t.extra) },
    label: (input) => toolLabel(t.name, input),
    run: async (input) => {
      const { result, cached } = await cachedRun(t.name, t.input, input);
      return { content: forModel(result), isError: !result.ok, cached };
    },
  }));
}
