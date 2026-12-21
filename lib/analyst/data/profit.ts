import { loadStoreWeekFigures, type StoreWeekFigures } from "@/lib/weekly-report-figures";
import { combineInputs, type WeeklyReportStatus } from "@/lib/weekly-report";
import { generateWeeklySummary, type SalesData, type WeeklySummaryInputs } from "@/lib/vm-analytics/weekly-summary";
import { shortStore } from "@/lib/vm-analytics/constants";
import {
  checkRange,
  r2,
  resolveStores,
  runTool,
  weeksOverlapping,
} from "./common";
import type { AnalystResult, RangeInput } from "./types";

const MAX_PROFIT_WEEKS = 8;

type Pnl = {
  gross_sales: number;
  net_sales: number;
  cogs: number;
  gross_margin: number;
  gross_margin_pct: number;
  labour: number;
  labour_pct: number;
  labour_budget_pct: number;
  /** labour_pct − labour_budget_pct, in percentage points; positive = over budget. */
  labour_vs_budget_pts: number;
  occupancy: number;
  packaging: number;
  marketing: number;
  finance_costs: number;
  store_contribution: number;
  store_contribution_pct: number;
  aggregator_costs: number;
  net_margin: number;
  /** Of GROSS sales — the Weekly Report's own definition. */
  net_margin_pct_of_gross: number;
};

export type ProfitWeek = {
  week: string;
  store: string;
  status: WeeklyReportStatus | null;
  /** True when the figures are the lock-time snapshot rather than live. */
  frozen: boolean;
  pnl: Pnl | null;
};

export type ProfitData = { weeks: ProfitWeek[] };

// Weekly Report percentages are fractions (0.3); the analyst speaks 0–100.
const pct = (x: number | undefined) => r2((x ?? 0) * 100);

function pnlOf(sales: SalesData, inputs: WeeklySummaryInputs): Pnl {
  const s = generateWeeklySummary(sales, inputs);
  const m = (entity: string) => s.metrics.find((x) => x.entity === entity);
  return {
    gross_sales: r2(sales.gross_sales),
    net_sales: r2(sales.net_sales),
    cogs: r2(m("COGS")?.actual ?? 0),
    gross_margin: r2(m("Gross Margin")?.actual ?? 0),
    gross_margin_pct: pct(m("Gross Margin")?.actual_pct),
    labour: r2(m("Labour")?.actual ?? 0),
    labour_pct: pct(m("Labour")?.actual_pct),
    labour_budget_pct: pct(m("Labour")?.budget_pct),
    labour_vs_budget_pts: r2(pct(m("Labour")?.actual_pct) - pct(m("Labour")?.budget_pct)),
    occupancy: r2(m("Occupancy Costs")?.actual ?? 0),
    packaging: r2(m("Packaging Costs")?.actual ?? 0),
    marketing: r2(m("Marketing")?.actual ?? 0),
    finance_costs: r2(m("Finance Costs")?.actual ?? 0),
    store_contribution: r2(s.totals.store_contribution ?? 0),
    store_contribution_pct: pct(s.totals.store_contribution_pct),
    aggregator_costs: r2(m("Aggregator Costs")?.actual ?? 0),
    net_margin: r2(s.totals.net_margin ?? 0),
    net_margin_pct_of_gross: pct(s.totals.net_margin_pct),
  };
}

/**
 * Weekly P&L — gross margin, labour, store contribution and net margin — from
 * the Weekly Report, using the report's own calculation and its frozen
 * snapshot once locked.
 */
export async function getWeeklyProfit(input: RangeInput): Promise<AnalystResult<ProfitData>> {
  return runTool("get_weekly_profit", async () => {
    checkRange(input.from, input.to);
    const weeks = weeksOverlapping(input.from, input.to);
    if (weeks.length > MAX_PROFIT_WEEKS) throw new Error(`Range covers ${weeks.length} weeks; the limit here is ${MAX_PROFIT_WEEKS}.`);
    const stores = await resolveStores(input.store);
    const missing: string[] = [];
    const notes: string[] = [
      "A 'draft' report may still change; 'locked' or 'sent' figures are frozen.",
      "Net margin % is measured against GROSS sales, as the Weekly Report does; every other % is of net sales.",
    ];

    const out: ProfitWeek[] = [];
    for (const week of weeks) {
      const perStore: Array<{ name: string; f: StoreWeekFigures | null }> = await Promise.all(
        stores.map(async (s) => ({
          name: shortStore(s.vmName),
          f: s.pmsId ? await loadStoreWeekFigures(s.pmsId, s.vmName, week) : null,
        })),
      );
      for (const { name, f } of perStore) {
        if (!f) {
          missing.push(`${name}: no PMS store mapped.`);
          continue;
        }
        if (f.bundle.load_error) throw new Error(`${name} week of ${week}: ${f.bundle.load_error}`);
        if (!f.inputs) missing.push(`${name} week of ${week}: no Weekly Report yet.`);
        else if (f.sales.net_sales <= 0) missing.push(`${name} week of ${week}: no Vita Mojo sales, so margins cannot be computed.`);
        out.push({
          week,
          store: name,
          status: f.status,
          frozen: f.frozen,
          pnl: f.inputs && f.sales.net_sales > 0 ? pnlOf(f.sales, f.inputs) : null,
        });
      }
      if (input.store === "all" && perStore.length === 2) {
        const [a, b] = perStore.map((p) => p.f);
        if (a?.inputs && b?.inputs && a.sales.net_sales > 0 && b.sales.net_sales > 0) {
          out.push({
            week,
            store: "Both stores",
            status: null,
            frozen: a.frozen && b.frozen,
            pnl: pnlOf(
              {
                gross_sales: a.sales.gross_sales + b.sales.gross_sales,
                net_sales: a.sales.net_sales + b.sales.net_sales,
              },
              combineInputs(a.inputs, b.inputs),
            ),
          });
        } else {
          notes.push(`Week of ${week}: no combined figure, because both stores need a report and sales.`);
        }
      }
    }

    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: [
        "PMS weekly_reports (+ lines, labour lines); snapshot once locked — via loadStoreWeekFigures, as the Weekly Report and admin dashboard",
        "Sales: Vita Mojo weekly exec (net) and store comparison (gross) views",
      ],
      units: { "*": "GBP", "*_pct": "% of net sales", net_margin_pct_of_gross: "% of gross sales" },
      data: { weeks: out },
      missing,
      notes,
    };
  });
}
