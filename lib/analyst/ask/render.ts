// Deterministic markdown for tool results: the quick answers and the weekly
// brief's tables. No model is involved, so every figure here is exactly what
// the tool returned; totals are the tool's own (or SQL's), never added here.
import { shortStore } from "@/lib/vm-analytics/constants";
import { gbp, hrs, num, pct, signedPct } from "./numfmt";
import type { AnalystResult } from "@/lib/analyst/data/types";
import type { SalesData } from "@/lib/analyst/data/sales";
import type { DailyMealDealsData } from "@/lib/analyst/data/daily-meal-deals";
import { changePct } from "@/lib/analyst/data/common";
import type { TodaySoFarData } from "@/lib/analyst/data/live";
import type { WeekComparisonData } from "@/lib/analyst/data/comparisons";
import type { LabourData } from "@/lib/analyst/data/labour";
import type { PayoutData } from "@/lib/analyst/data/payouts";
import type { ProfitData } from "@/lib/analyst/data/profit";
import type { AlertSummary, AttendanceData, AttendanceIssuesData, CountRow, OnShiftData, PendingData } from "@/lib/analyst/data/staff";

type Align = "l" | "r";

const DASH = "—";

// Every number goes through numfmt: cut at 2 decimals, never rounded.
export { gbp, pct, num, hrs } from "./numfmt";
export const change = signedPct;

export function day(iso: string | null | undefined): string {
  if (!iso) return DASH;
  return new Date(`${iso.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
// PMS names the shops "Hitchin Peckers"; VM names them "Peckers Hitchin".
const store = (s: string | null | undefined) => (s ? shortStore(s).replace(/\s+Peckers$/i, "") : DASH);
const TYPE: Record<string, string> = { employee: "Employee", manager: "Manager", cover_driver: "Cover driver" };
const type = (t: string | null | undefined) => (t ? TYPE[t] ?? t : DASH);

export function table(headers: string[], rows: string[][], align?: Align[]): string {
  if (!rows.length) return "_None._";
  const sep = headers.map((_, i) => (align?.[i] === "r" ? "---:" : "---"));
  return [headers, sep, ...rows].map((r) => `| ${r.map(cell).join(" | ")} |`).join("\n");
}

/** Source, missing data and the tool's own notes under a result. */
export function footer(results: AnalystResult<unknown>[], opts: { notes?: boolean } = {}): string {
  const sources = new Set<string>();
  const missing: string[] = [];
  const notes: string[] = [];
  for (const r of results) {
    if (!r.ok) continue;
    r.sources.forEach((s) => sources.add(s));
    missing.push(...r.missing);
    if (opts.notes) notes.push(...r.notes);
  }
  const out: string[] = [];
  if (missing.length) out.push(`**Missing:**\n${missing.map((m) => `- ${m}`).join("\n")}`);
  if (notes.length) out.push(`**Notes:**\n${Array.from(new Set(notes)).map((m) => `- ${m}`).join("\n")}`);
  if (sources.size) out.push(`_Source: ${Array.from(sources).join("; ")}._`);
  return out.join("\n\n");
}

export function failed(r: AnalystResult<unknown>): string | null {
  return r.ok ? null : `_Could not load this (${r.error}). Nothing is assumed in its place._`;
}

// ── Per-tool renderers ───────────────────────────────────────────────────────

export function salesTable(d: SalesData): string {
  const row = (label: string, f: SalesData["total"]) => [label, gbp(f.net_sales), gbp(f.gross_sales), num(f.orders), gbp(f.aov), pct(f.delivery_pct), pct(f.in_store_pct)];
  const rows = d.by_store.map((s) => row(s.store, s));
  if (d.by_store.length > 1) rows.push(row("**Both stores**", d.total));
  return table(["Store", "Net sales", "Gross sales", "Orders", "AOV (net)", "Delivery % of net", "In-store % of net"], rows, ["l", "r", "r", "r", "r", "r", "r"]);
}

/** Two single days side by side (e.g. yesterday and the same weekday a week before), per store and both. */
export function dayVsDayTable(a: SalesData, b: SalesData, aIso: string, bIso: string): string {
  const row = (label: string, x: SalesData["total"], y: SalesData["total"] | undefined) => [
    label,
    gbp(x.net_sales), gbp(y?.net_sales), change(changePct(x.net_sales, y?.net_sales ?? null)),
    gbp(x.gross_sales), gbp(y?.gross_sales),
    num(x.orders), num(y?.orders), change(changePct(x.orders, y?.orders ?? null)),
  ];
  const rows = a.by_store.map((s) => row(s.store, s, b.by_store.find((t) => t.store === s.store)));
  if (a.by_store.length > 1) rows.push(row("**Both stores**", a.total, b.total));
  const A = day(aIso), B = day(bIso);
  return table(
    ["Store", `Net ${A}`, `Net ${B}`, "Change", `Gross ${A}`, `Gross ${B}`, `Orders ${A}`, `Orders ${B}`, "Change"],
    rows,
    ["l", "r", "r", "r", "r", "r", "r", "r", "r"],
  );
}

/** Each lunchtime deal per store, with the tool's own lunchtime totals as the last row. */
export function lunchDealsTable(d: DailyMealDealsData): string {
  const both = d.stores.length > 1;
  const rows = d.deals
    .filter((x) => x.is_lunchtime)
    .map((x) => [x.meal_deal, ...d.stores.map((s) => num(x.by_store[s] ?? 0)), ...(both ? [num(x.deals_sold)] : []), gbp(x.net_sales)]);
  if (!rows.length) return "_No lunchtime deals sold._";
  rows.push([
    "**All lunchtime deals**",
    ...d.stores.map((s) => num(d.lunchtime.by_store[s]?.deals_sold ?? 0)),
    ...(both ? [num(d.lunchtime.deals_sold)] : []),
    gbp(d.lunchtime.net_sales),
  ]);
  const head = ["Deal", ...d.stores.map(store), ...(both ? ["Both stores"] : []), "Net sales"];
  return table(head, rows, ["l", ...head.slice(1).map(() => "r" as const)]);
}

/** Lunchtime deals per day per store; a day a store did not sync says so instead of 0. */
export function lunchDealsByDayTable(d: DailyMealDealsData): string {
  const both = d.stores.length > 1;
  const rows = (d.by_day ?? []).map((r) => [
    day(r.date),
    ...d.stores.map((s) => (r.by_store[s]?.synced ? num(r.by_store[s].lunchtime_deals) : "not synced")),
    ...(both ? [num(r.lunchtime_deals)] : []),
  ]);
  const head = ["Day", ...d.stores.map(store), ...(both ? ["Both stores"] : [])];
  return table(head, rows, ["l", ...head.slice(1).map(() => "r" as const)]);
}

export function todayTable(d: TodaySoFarData): string {
  const rows = d.by_store.map((s) => [store(s.store), gbp(s.gross_sales), num(s.orders), gbp(s.aov)]);
  if (d.by_store.length > 1) rows.push(["**Both stores**", gbp(d.gross_sales), num(d.orders), gbp(d.aov)]);
  return table(["Store", "Gross sales", "Orders", "AOV"], rows, ["l", "r", "r", "r"]);
}

const KEY_METRICS = new Set(["Net sales", "Delivery net sales", "In-store net sales", "Orders", "AOV (blended)", "Customers", "Delivery %", "In-store %"]);

export function comparisonTable(d: WeekComparisonData, all = false): string {
  const fmt = (unit: string, v: number | null) => (unit === "GBP" ? gbp(v) : unit === "count" ? num(v) : pct(v));
  const rows = d.metrics
    .filter((m) => all || KEY_METRICS.has(m.metric))
    .map((m) => {
      const lyUnit = m.yoy_basis ? "count" : m.unit;
      return [m.metric, fmt(m.unit, m.this_week), fmt(m.unit, m.last_week), change(m.wow_pct), m.last_year == null ? DASH : `${fmt(lyUnit, m.last_year)}${m.yoy_basis ? " orders" : ""}`, change(m.yoy_pct)];
    });
  return table(
    ["Metric", `Wk ${day(d.week)}`, `Wk ${day(d.last_week)}`, "WoW", `Wk ${day(d.last_year_week)} (LY)`, "YoY"],
    rows,
    ["l", "r", "r", "r", "r", "r"],
  );
}

export function labourTable(d: LabourData): string {
  const rows = d.weeks.map((w) => [day(w.week), w.store, gbp(w.labour_cost), gbp(w.net_sales), pct(w.labour_pct), pct(w.budget_pct), num(w.unapproved_days)]);
  for (const c of d.combined_by_week ?? []) rows.push([day(c.week), "**Both stores**", gbp(c.labour_cost), gbp(c.net_sales), pct(c.labour_pct), DASH, DASH]);
  return table(["Week of", "Store", "Labour cost", "Net sales", "Labour %", "Budget %", "Unapproved days"], rows, ["l", "l", "r", "r", "r", "r", "r"]);
}

export function profitTable(d: ProfitData): string {
  const order = (s: string) => (/both/i.test(s) ? 2 : /hitchin/i.test(s) ? 0 : 1);
  const rows = [...d.weeks]
    .sort((a, b) => b.week.localeCompare(a.week) || order(a.store) - order(b.store))
    .map((w) => {
      const p = w.pnl;
      const name = /both/i.test(w.store) ? "**Both stores**" : w.store;
      if (!p) return [day(w.week), name, w.status ?? DASH, DASH, DASH, DASH, DASH, DASH, DASH, DASH];
      return [day(w.week), name, w.status ?? DASH, gbp(p.net_sales), gbp(p.labour), pct(p.labour_pct), pct(p.labour_budget_pct || null), gbp(p.aggregator_costs), gbp(p.net_margin), pct(p.net_margin_pct_of_gross)];
    });
  return table(
    ["Week of", "Store", "Report", "Net sales", "Wages", "Wages %", "Budget %", "Aggregator", "Net margin £", "Net margin % (of gross sales)"],
    rows,
    ["l", "l", "l", "r", "r", "r", "r", "r", "r", "r"],
  );
}

function paidLabel(p: PayoutData["payouts"][number]): string {
  return `paid ${day(p.payment_date ?? addDays(p.payout_week, 1))} for work week ${day(p.work_week.start)}–${day(p.work_week.end)}`;
}

export function payoutTable(d: PayoutData): string {
  const rows = d.payouts.map((p) => [paidLabel(p), p.store, p.status, gbp(p.cash_collected), gbp(p.total_wages), gbp(p.adjustments), gbp(p.post_office_draw), gbp(p.surplus_carried_forward)]);
  for (const [s, t] of Object.entries(d.totals.by_store)) {
    rows.push([`**Total, ${t.weeks} week${t.weeks === 1 ? "" : "s"}**`, s, DASH, gbp(t.cash_collected), gbp(t.total_wages), gbp(t.adjustments), gbp(t.post_office_draw), DASH]);
  }
  if (Object.keys(d.totals.by_store).length > 1) {
    const t = d.totals.all_stores;
    rows.push([`**Total, ${t.weeks} week${t.weeks === 1 ? "" : "s"}**`, "**Both stores**", DASH, gbp(t.cash_collected), gbp(t.total_wages), gbp(t.adjustments), gbp(t.post_office_draw), DASH]);
  }
  return table(["Payout", "Store", "Status", "Cash collected", "Cash wages", "Adjustments", "Post Office draw", "Surplus c/f"], rows, ["l", "l", "l", "r", "r", "r", "r", "r"]);
}

function countLabel(r: { all_stores: boolean; store: string | null }): string {
  return r.all_stores ? "**Both stores**" : store(r.store);
}

export function attendanceCountsTable(counts: CountRow[]): string {
  const rows = counts.map((c) => [countLabel(c), c.all_types ? "**All staff**" : type(c.person_type), num(c.people), num(c.days ?? null), hrs(c.worked_hours ?? null)]);
  return table(["Store", "Type", "People", "Days", "Hours worked"], rows, ["l", "l", "r", "r", "r"]);
}

export function attendanceListTable(d: AttendanceData, showDate: boolean): string {
  const rows = d.days.map((r) => [
    ...(showDate ? [day(r.work_date)] : []),
    r.name,
    type(r.person_type),
    store(r.store),
    r.first_in ?? DASH,
    r.still_clocked_in ? "still in" : r.last_out ?? DASH,
    hrs(r.worked_hours),
    `${r.approval_state}${r.shift_count > 1 ? ` · ${r.shift_count} shifts` : ""}${r.manual_entry ? " · manual" : ""}${r.auto_clocked_out ? " · auto clock-out" : ""}`,
  ]);
  const head = [...(showDate ? ["Date"] : []), "Name", "Type", "Store", "In", "Out", "Hours", "Status"];
  return table(head, rows) + (d.truncated ? "\n\n_Only the first 200 rows are shown; the counts above are complete._" : "");
}

export function onShiftMarkdown(d: OnShiftData): string {
  const total = d.counts.find((c) => c.all_stores && c.all_types);
  const parts = [`**${num(total?.people ?? 0)} ${total?.people === 1 ? "person is" : "people are"} clocked in** as of ${d.as_of_london.slice(11) || "now"} (UK time).`];
  if (d.counts.length) {
    parts.push(table(["Store", "Type", "People"], d.counts.map((c) => [countLabel(c), c.all_types ? "**All staff**" : type(c.person_type), num(c.people)]), ["l", "l", "r"]));
  }
  parts.push(
    table(
      ["Name", "Type", "Store", "Clocked in", "Hours so far"],
      d.on_shift.map((r) => [r.name, type(r.person_type), store(r.store), `${r.clock_in}${r.open_since_earlier_day ? ` (${day(r.work_date)})` : ""}${r.manual_entry ? " · manual" : ""}`, hrs(r.hours_so_far)]),
      ["l", "l", "l", "l", "r"],
    ),
  );
  if (d.booked_not_clocked_in.length) {
    parts.push(
      `**Booked now but not clocked in**\n\n${table(["Name", "Type", "Store", "Booked"], d.booked_not_clocked_in.map((r) => [r.name, type(r.person_type), store(r.store), `${r.start_time}–${r.end_time ?? "?"}`]))}`,
    );
  }
  if (d.on_shift.some((r) => r.open_since_earlier_day)) parts.push("_A shift dated an earlier day is probably a forgotten clock-out the nightly sweep hasn't closed yet._");
  return parts.join("\n\n");
}

export function pendingMarkdown(d: PendingData): string {
  const total = d.counts.find((c) => c.all_stores && c.all_types);
  if (!total) return "**Nothing is waiting for approval.**";
  const parts = [`**${num(total.items)} item${total.items === 1 ? "" : "s"} waiting for approval** (${num(total.people)} ${total.people === 1 ? "person" : "people"}), oldest from ${day(total.oldest_date)}. None of it is paid until approved.`];
  parts.push(
    table(
      ["Store", "Type", "People", "Items", "Oldest"],
      d.counts.map((c) => [countLabel(c), c.all_types ? "**All staff**" : type(c.person_type), num(c.people), num(c.items), day(c.oldest_date)]),
      ["l", "l", "r", "r", "l"],
    ),
  );
  parts.push(
    table(
      ["Date", "Store", "Name", "Waiting for", "In–out", "Hours", "Drops"],
      d.items.map((r) => [
        day(r.work_date),
        store(r.store),
        r.name,
        `${r.waiting_for}${r.manual_entry ? " · manual" : ""}${r.auto_clocked_out ? " · auto clock-out" : ""}`,
        r.clock_in ? `${r.clock_in}–${r.clock_out ?? "?"}` : DASH,
        hrs(r.clocked_hours),
        num(r.deliveries),
      ]),
      ["l", "l", "l", "l", "l", "r", "r"],
    ) + (d.truncated ? "\n\n_Only the first 200 items are shown; the counts above are complete._" : ""),
  );
  return parts.join("\n\n");
}

export function issuesMarkdown(d: AttendanceIssuesData): string {
  const missed = new Map(d.missed_by_store.map((m) => [m.all_stores ? "*" : m.store ?? "", m.missed_shifts]));
  const rows = d.counts.map((c) => [
    countLabel(c),
    num(c.people),
    num(c.attendance_days),
    hrs(c.worked_hours),
    num(c.unapproved_days),
    num(c.auto_clock_outs),
    num(c.manual_entries),
    d.missed_checked ? num(missed.get(c.all_stores ? "*" : c.store ?? "") ?? 0) : DASH,
  ]);
  const parts = [table(["Store", "People", "Days worked", "Hours worked", "Unapproved days", "Auto clock-outs", "Manual entries", "Missed booked shifts"], rows, ["l", "r", "r", "r", "r", "r", "r", "r"])];
  const list = (title: string, items: Array<{ date: string; store: string | null; name: string; extra?: string }>) =>
    items.length ? `**${title}**\n\n${table(["Date", "Store", "Name", ""], items.map((i) => [day(i.date), store(i.store), i.name, i.extra ?? ""]))}` : null;
  parts.push(
    ...[
      list("Missed booked shifts", d.missed_shifts.map((m) => ({ date: m.shift_date, store: m.store, name: m.name, extra: `booked ${m.start_time ?? "?"}–${m.end_time ?? "?"} · ${type(m.person_type)}` }))),
      list("Auto clock-outs", d.auto_clock_outs.map((m) => ({ date: m.work_date, store: m.store, name: m.name, extra: type(m.person_type) }))),
      list("Manual entries", d.manual_entries.map((m) => ({ date: m.work_date, store: m.store, name: m.name, extra: type(m.person_type) }))),
    ].filter((x): x is string => Boolean(x)),
  );
  return parts.join("\n\n");
}

export function alertsMarkdown(d: AlertSummary): string {
  const total = d.counts.find((c) => c.all);
  if (!total) return "No alerts were raised.";
  const rows = d.counts.filter((c) => !c.all).map((c) => [c.severity ?? DASH, (c.alert_type ?? DASH).replace(/_/g, " "), num(c.raised), num(c.still_open)]);
  rows.push(["**All**", "", num(total.raised), num(total.still_open)]);
  const parts = [table(["Severity", "Type", "Raised", "Still open"], rows, ["l", "l", "r", "r"])];
  if (d.open_critical.length) {
    parts.push(`**Open critical alerts**\n\n${table(["Raised", "Store", "Alert", "About"], d.open_critical.map((a) => [a.raised, store(a.store), a.title, day(a.subject_date)]))}`);
  }
  return parts.join("\n\n");
}
