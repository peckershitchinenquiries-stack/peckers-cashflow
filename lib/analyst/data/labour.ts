import { getLabourByStoreWeek, getLabourTargets, type LabourWeekRow } from "@/lib/vm-analytics/labour";
import { shortStore } from "@/lib/vm-analytics/constants";
import {
  addDaysIso,
  checkRange,
  checkWeeks,
  pctOf,
  r2,
  resolveStores,
  runTool,
  todayLondon,
  weeksOverlapping,
} from "./common";
import type { AnalystResult, RangeInput } from "./types";

type LabourWeek = {
  week: string;
  store: string;
  labour_cost: number;
  cost_source: "weekly_report" | "approved_hours";
  net_sales: number | null;
  revenue_source: "vm" | "cash_sheet" | null;
  labour_pct: number | null;
  budget_pct: number | null;
  /** labour_pct − budget_pct, in percentage points; positive = over budget. */
  vs_budget_pts: number | null;
  breakdown: { ni: number; cash: number; delivery: number; managers: number; cover_drivers: number };
  paid_hours: number;
  rota_hours: number;
  unapproved_days: number;
};

export type LabourData = {
  weeks: LabourWeek[];
  /** Per week, both stores together. Only when store = "all". */
  combined_by_week?: Array<{ week: string; labour_cost: number; net_sales: number | null; labour_pct: number | null }>;
  range_total: { labour_cost: number; net_sales: number | null; labour_pct: number | null };
};

function weekOf(r: LabourWeekRow, budget: number | undefined, label: string): LabourWeek {
  return {
    week: r.week_start,
    store: label,
    labour_cost: r.total_cost,
    cost_source: r.cost_source,
    net_sales: r.net_sales,
    revenue_source: r.revenue_source,
    labour_pct: r.labour_pct,
    budget_pct: budget ?? null,
    vs_budget_pts: budget != null && r.labour_pct != null ? r2(r.labour_pct - budget) : null,
    breakdown: {
      ni: r.ni_cost,
      cash: r.cash_cost,
      delivery: r.delivery_cost,
      managers: r.manager_cost,
      cover_drivers: r.cover_driver_cost,
    },
    paid_hours: r.total_hours,
    rota_hours: r.rota_hours,
    unapproved_days: r.unapproved_days,
  };
}

/**
 * Weekly labour cost and labour % per store, exactly as the Labour Cost
 * dashboard computes it (lib/vm-analytics/labour.ts — nothing restated here).
 */
export async function getLabour(input: RangeInput): Promise<AnalystResult<LabourData>> {
  return runTool("get_labour", async () => {
    checkRange(input.from, input.to);
    const requested = weeksOverlapping(input.from, input.to);
    checkWeeks(requested);
    const stores = await resolveStores(input.store);
    const thisMonday = weeksOverlapping(todayLondon(), todayLondon())[0];
    const weeks = requested.filter((w) => w < thisMonday);
    const missing: string[] = [];
    const notes = ["Weekly grain: whole Monday–Sunday weeks overlapping the range."];
    if (weeks.length < requested.length) {
      notes.push("The current week is left out: its days are not approved yet, so its labour would read far too low.");
    }
    if (weeks.length === 0) throw new Error("No completed week in this range.");
    for (const s of stores) if (!s.pmsId) missing.push(`${shortStore(s.vmName)}: no PMS store mapped (stores.vm_store_name).`);

    const [{ rows, load_error }, targets] = await Promise.all([
      getLabourByStoreWeek(weeks),
      getLabourTargets(weeks),
    ]);
    if (load_error) notes.push(`Partial load: ${load_error}`);

    const ids = new Set(stores.map((s) => s.pmsId).filter(Boolean));
    const label = (id: string) => shortStore(stores.find((s) => s.pmsId === id)?.vmName ?? id);
    const scoped = rows.filter((r) => ids.has(r.store_id));
    const out = scoped
      .map((r) => weekOf(r, targets.get(`${r.store_id}|${r.week_start}`), label(r.store_id)))
      .sort((a, b) => a.week.localeCompare(b.week) || a.store.localeCompare(b.store));

    for (const w of out) {
      if (w.unapproved_days > 0) missing.push(`${w.store} week of ${w.week}: ${w.unapproved_days} day(s) still unapproved, so the figure may rise.`);
      if (w.net_sales == null) missing.push(`${w.store} week of ${w.week}: no net sales, so no labour %.`);
      if (w.cost_source === "approved_hours") notes.push(`${w.store} week of ${w.week}: no Weekly Report labour yet, costed from approved hours.`);
    }

    const sumSales = (list: LabourWeek[]) =>
      list.some((w) => w.net_sales == null) ? null : r2(list.reduce((t, w) => t + (w.net_sales ?? 0), 0));
    const totalCost = r2(out.reduce((t, w) => t + w.labour_cost, 0));
    const totalSales = sumSales(out);

    const data: LabourData = {
      weeks: out,
      range_total: { labour_cost: totalCost, net_sales: totalSales, labour_pct: pctOf(totalCost, totalSales) },
    };
    if (input.store === "all") {
      data.combined_by_week = weeks.map((wk) => {
        const list = out.filter((w) => w.week === wk);
        const cost = r2(list.reduce((t, w) => t + w.labour_cost, 0));
        const sales = sumSales(list);
        return { week: wk, labour_cost: cost, net_sales: sales, labour_pct: pctOf(cost, sales) };
      });
    }

    return {
      scope: { store: input.store, from: input.from, to: input.to, weeks: `${weeks[0]} to ${addDaysIso(weeks[weeks.length - 1], 6)}` },
      sources: [
        "Labour: the Weekly Report's labour lines (frozen at lock) where a report exists, else approved hours priced by lib/cash-flow.ts — same as the Labour Cost dashboard",
        "Net sales: Vita Mojo weekly exec view, cash sheet as fallback",
        "Budget %: weekly_reports.labour_budget_pct",
      ],
      units: { labour_cost: "GBP", net_sales: "GBP", labour_pct: "% of net sales", budget_pct: "% of net sales", paid_hours: "hours", rota_hours: "hours" },
      data,
      missing,
      notes,
    };
  });
}
