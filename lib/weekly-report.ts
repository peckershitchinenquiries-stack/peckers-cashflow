// =============================================================
// Weekly Report — turning typed line items into the ten scalars the existing
// P&L engine already consumes.
//
// PURE module (no Supabase, no server imports) so the same maths runs on the
// server, in the client grids and in a test. It deliberately does NOT touch
// lib/vm-analytics/weekly-summary.ts: that file already implements every
// workbook formula correctly, including the reversed labour variance and the
// GROSS-sales denominator on Net Margin. What changes with this module is only
// where its inputs come from — roll-ups of line items instead of ten hand-typed
// numbers.
// =============================================================

import type { WeeklySummaryInputs } from "./vm-analytics/weekly-summary";
import type { WeekOption } from "./vm-analytics/types";
import { addDays, londonISODate, parseISODate, startOfISOWeek, toISODate } from "./utils";

export type WeeklyReportStatus = "draft" | "locked" | "sent";

export const REPORT_SECTIONS = [
  "cogs_supplier",
  "cogs_walkern",
  "cogs_hitchin",
  "occupancy",
  "rice_bowls",
  "fillings",
  "samosas",
  "spring_rolls",
  "aggregator",
  "expense",
] as const;

export type ReportSection = (typeof REPORT_SECTIONS)[number];

export type LabourSource = "employee" | "cover_driver" | "manager" | "adhoc";

export type WeeklyReportLine = {
  id: string;
  report_id: string;
  section: ReportSection;
  label: string;
  sort_order: number;
  entry_date: string | null;
  qty: number | string | null;
  unit_rate: number | string | null;
  amount: number | string | null;
  /** Entered per expense line; null falls back to the standard rate. */
  vat_amount: number | string | null;
  /** The STANDING weekly figure a new week opens with. Null = a variable line. */
  fixed_amount: number | string | null;
  note: string | null;
};

export type WeeklyReportLabourLine = {
  id: string;
  report_id: string;
  person_name: string;
  source: LabourSource;
  employee_id: string | null;
  cover_driver_id: string | null;
  manager_id: string | null;
  hours: number | string | null;
  ni_hours: number | string | null;
  ni_rate: number | string | null;
  cash_hours: number | string | null;
  cash_rate: number | string | null;
  /** Typed totals for a line that is not priced by the hour. Null = the product. */
  ni_total_override: number | string | null;
  cash_total_override: number | string | null;
  deliveries: number | null;
  delivery_pay: number | string | null;
  /** A hand-entered line every new week opens with, figures and all — migration 068. */
  standing: boolean;
  sort_order: number;
};

export type WeeklyReport = {
  id: string;
  store_id: string;
  week_start: string;
  status: WeeklyReportStatus;
  packaging_costs: number | string | null;
  marketing: number | string | null;
  finance_costs: number | string | null;
  /** Null on a store that does not supply Meppershall — migration 051. */
  meppershall: number | string | null;
  cogs_hitchin: number | string | null;
  gross_margin_budget_pct: number | string | null;
  labour_budget_pct: number | string | null;
  snapshot: WeeklyReportSnapshot | null;
  locked_at: string | null;
  locked_by: string | null;
  sent_at: string | null;
  sent_by: string | null;
  sent_to: string[] | null;
};

/** What lock freezes: the sales it was computed against plus every input. */
export type WeeklyReportSnapshot = {
  gross_sales: number;
  net_sales: number;
  inputs: WeeklySummaryInputs;
  section_totals: Record<ReportSection, number>;
  labour_total: number;
  locked_at: string;
};

// ---------------- section metadata ----------------

export type SectionShape = "amount" | "qty_rate" | "dated" | "commission";

export type SectionDef = {
  key: ReportSection;
  title: string;
  /** Column header for `label` — a supplier, a day, a site, a platform. */
  labelHeading: string;
  shape: SectionShape;
  /** Default £/unit for a new line on a qty x rate section. */
  defaultUnitRate?: number;
  /** Which summary figure this section rolls into — null = record only. */
  feeds: string | null;
  /** The paper sheet leaves this column blank as often as not — see `expense`. */
  labelOptional?: boolean;
  /** A line under the grid's heading, where the sheet needs explaining. */
  blurb?: string;
};

export const REPORT_TABS = [
  "summary",
  "cogs",
  "walkern",
  "hitchin",
  "fillings",
  "labour",
  "occupancy",
  "aggregator",
  "expenses",
  "channels",
] as const;

export type ReportTab = (typeof REPORT_TABS)[number];

export function isReportTab(v: unknown): v is ReportTab {
  return typeof v === "string" && (REPORT_TABS as readonly string[]).includes(v);
}

/**
 * A manager's free-text note against one sheet — the invoice numbers scribbled
 * in the paper grid's empty right-hand column. Record only: nothing here is
 * summed, and nothing reaches the P&L.
 */
export type WeeklyReportNotes = Partial<Record<ReportTab, string>>;

/** What the sheet's note box offers to hold, per tab. */
export const NOTE_PLACEHOLDERS: Record<ReportTab, string> = {
  summary: "Anything the owners should read alongside this week's figures.",
  cogs: "e.g. invoice numbers — Magna 113, 142, 170 oil",
  walkern: "What went to Walkern, and anything unusual about it.",
  hitchin: "Why stock moved, and who asked for it.",
  fillings: "Counts you want to remember, batches, anything short.",
  labour: "Cover, overtime, anything that explains the hours.",
  occupancy: "One-offs, invoices still to come.",
  aggregator: "Promotions, refunds, commission disputes.",
  expenses: "Receipts still to come in, or anything unclear on one.",
  channels: "Outages, promotions — anything that explains the mix.",
};

export const SECTION_DEFS: Record<ReportSection, SectionDef> = {
  cogs_supplier: {
    key: "cogs_supplier",
    title: "Cost of Goods",
    labelHeading: "Supplier",
    shape: "amount",
    feeds: "COGS",
  },
  cogs_walkern: {
    key: "cogs_walkern",
    title: "COGS Walkern",
    labelHeading: "Item",
    shape: "amount",
    feeds: null,
  },
  cogs_hitchin: {
    key: "cogs_hitchin",
    title: "COGS transferred out",
    labelHeading: "Item",
    shape: "amount",
    feeds: "COGS transfer (credited back against COGS)",
  },
  occupancy: {
    key: "occupancy",
    title: "Occupancy Costs",
    labelHeading: "Cost",
    shape: "amount",
    feeds: "Occupancy Costs",
    blurb:
      "These are standing costs — the paper sheet calls the whole page Fixed Costs. A new week opens with each one's usual figure already entered, so only what differs needs typing. They are ordinary cells: overtype any of them.",
  },
  rice_bowls: {
    key: "rice_bowls",
    title: "Rice Bowls",
    labelHeading: "Day",
    shape: "qty_rate",
    defaultUnitRate: 2.5,
    feeds: "Fillings and Samosas",
  },
  fillings: {
    key: "fillings",
    title: "Fillings",
    labelHeading: "Site",
    shape: "amount",
    feeds: "Fillings and Samosas",
  },
  samosas: {
    key: "samosas",
    title: "Samosas",
    labelHeading: "Site",
    shape: "qty_rate",
    defaultUnitRate: 0.7,
    feeds: "Fillings and Samosas",
  },
  spring_rolls: {
    key: "spring_rolls",
    title: "Spring Rolls",
    labelHeading: "Day",
    shape: "qty_rate",
    defaultUnitRate: 0.8,
    feeds: "Fillings and Samosas",
  },
  aggregator: {
    key: "aggregator",
    title: "Aggregator Summary",
    labelHeading: "Platform",
    shape: "commission",
    feeds: "Aggregator Costs",
  },
  expense: {
    key: "expense",
    title: "Weekly Expenses",
    labelHeading: "Place",
    shape: "dated",
    feeds: null,
    // The till-roll expense sheet is receipts in a pile: many carry no place
    // and no date, only an amount. Demanding either would leave them unrecorded.
    labelOptional: true,
  },
};

/**
 * The OTHER store. Goods move both ways — Hitchin covers a Stevenage shortage
 * and Stevenage covers Hitchin's — so the transfer sheet on each store's report
 * is named after where the goods went, never after a fixed store.
 */
export function otherStoreName(storeName: string): string {
  return /hitchin/i.test(storeName) ? "Stevenage" : "Hitchin";
}

export function transferTitle(storeName: string): string {
  return `COGS to ${otherStoreName(storeName)}`;
}

/** The four sub-tables that make up the summary's "Fillings and Samosas". */
export const FILLINGS_SECTIONS: ReportSection[] = [
  "rice_bowls",
  "fillings",
  "samosas",
  "spring_rolls",
];

export const VAT_RATE = 0.2;

// ---------------- the default sheet ----------------

/**
 * The lines a store enters EVERY week — its suppliers, its occupancy costs, the
 * sites it sends fillings to — plus the standing budget percentages.
 *
 * Taken from each store's week of 2026-09-14. A manager should be typing
 * AMOUNTS, not retyping fifteen supplier names, so a report opened for a store
 * with no history starts in this shape rather than empty.
 *
 * Only the starting shape: every grid still adds and removes rows freely, and
 * from the second week on the carry-forward copies whatever the manager
 * actually kept. So a supplier dropped once stays dropped without this list
 * ever being edited — the same reason the carry-forward has no template.
 *
 * One row per supplier, not one per invoice. The Cost of Goods grid is a column
 * per invoice and opens MIN_INVOICE_COLUMNS wide, so the cells are already
 * there to type into.
 */
/**
 * A default line: a bare label, or a label with its STANDING weekly figure —
 * the rows highlighted yellow on the paper sheet, which the manager copies
 * forward rather than re-reading off an invoice. The amounts below are the ones
 * both stores were running at w/c 2026-09-21.
 */
export type DefaultLine = string | readonly [label: string, fixedAmount: number];

export type ReportDefaults = {
  lines: Partial<Record<ReportSection, DefaultLine[]>>;
  gross_margin_budget_pct: number;
  labour_budget_pct: number;
};

/** The figures a standing labour line opens a week with. */
export type StandingLabourLine = Pick<
  WeeklyReportLabourLine,
  "person_name" | "ni_hours" | "ni_rate" | "cash_hours" | "cash_rate" | "cash_total_override"
>;

/**
 * On BOTH stores' sheets every week, at the same figures. Apoorva is costed in
 * full at each store — that is how the workbook carries her, not a double count
 * to fix. India Out Source is a job bought for a flat £50, hence the typed total.
 */
export const STANDING_LABOUR_DEFAULTS: StandingLabourLine[] = [
  {
    person_name: "Apoorva",
    ni_hours: 22.5,
    ni_rate: 14.1,
    cash_hours: 0,
    cash_rate: 0,
    cash_total_override: null,
  },
  {
    person_name: "India Out Source",
    ni_hours: 0,
    ni_rate: 0,
    cash_hours: 45,
    cash_rate: 0,
    cash_total_override: 50,
  },
];

/** A salaried manager's week when no contract hours are set — the workbook's 45. */
export const MANAGER_CONTRACT_HOURS = 45;

export function defaultLabel(line: DefaultLine): string {
  return typeof line === "string" ? line : line[0];
}

export function defaultFixedAmount(line: DefaultLine): number | null {
  return typeof line === "string" ? null : line[1];
}

const STEVENAGE_DEFAULTS: ReportDefaults = {
  lines: {
    cogs_supplier: [
      "Magna",
      "MS Foods",
      "Bidfood",
      ["T Quality", 415],
      ["JJ's", 55],
      // A credit, not a cost: the oil collection pays the store back.
      ["Oil", -128],
      ["Hulses", 310],
      ["Soft Drinks", 380],
      ["Lovely Singh", 200],
      ["Edwards Wine", 115],
      ["Costco", 50],
      ["Amazon + Nisbets", 15],
      ["One Stop", 20],
      ["Samosa", 289],
      ["Blue Rolls & Gloves", 145],
      "Veggie Express",
    ],
    occupancy: [
      ["Go Big", 50],
      ["Sporting Ads", 85],
      ["Accountancy Fees", 65],
      ["Business Rates", 150],
      // The only occupancy line the sheet leaves blank week after week, so it
      // carries no standing figure and opens empty like any ordinary cost.
      "Cleaning Supplies",
      ["Trade Bins", 170],
      ["Equipment", 100],
      ["NI Employers", 230],
      ["Insurance", 45],
      ["Software", 220],
      ["Lighting Power", 250],
      ["Rent", 615],
      ["Repairs", 60],
      ["Subscriptions", 75],
      ["Telephone", 10],
    ],
    cogs_walkern: ["Bidfood"],
    fillings: [
      ["Walkern", 350],
      ["Watton At Stone", 350],
    ],
    // The same fifteen unlabelled receipts every week, in the workbook's order.
    expense: [15, 15, 15, 15, 15, 15, 15, 15, 10, 15, 11, 15, 15, 15, 15].map(
      (amount) => ["", amount] as const,
    ),
  },
  gross_margin_budget_pct: 0.7,
  labour_budget_pct: 0.26,
};

const HITCHIN_DEFAULTS: ReportDefaults = {
  lines: {
    cogs_supplier: [
      "MS Foods",
      "Magna",
      "SMS Charges",
      "Bidfood",
      "Blue Rolls & Napkins",
      ["T Quality", 300],
      ["JJ's", 50],
      ["Oil", -72],
      ["Hulses", 250],
      ["Soft Drinks", 250],
      ["Lovely Singh", 150],
      ["Veggie Express", 0],
      ["Amazon", 0],
      ["NISA", 10],
      ["Butchers", 0],
      ["Costco", 50],
      "Store expense",
    ],
    occupancy: [
      ["Go Big", 70],
      ["Accountancy Fees", 65],
      ["Rates", 104],
      ["Cleaning Supplies", 40],
      ["Trade Bins", 111],
      ["Equipment", 50],
      ["NI Employers", 140],
      ["Insurance", 35],
      ["Software", 157],
      ["Lighting Power", 250],
      ["Rent", 400],
      ["Repairs", 105],
      ["Subscriptions", 75],
      ["Telephone", 10],
    ],
    // The workbook keeps this on its own SAMOSAS tab and never adds it to the
    // summary — a workbook error. Here it counts in Fillings and Samosas.
    fillings: [["Samosas", 160]],
  },
  gross_margin_budget_pct: 0.7,
  labour_budget_pct: 0.25,
};

/** Matched on the name, like `otherStoreName` — there are two stores, not a table. */
export function reportDefaults(storeName: string): ReportDefaults {
  return /hitchin/i.test(storeName) ? HITCHIN_DEFAULTS : STEVENAGE_DEFAULTS;
}

/**
 * Aggregator lines are NOT seeded: `aggregatorRows` already renders all three
 * platforms whether a commission has been entered or not.
 *
 * Expenses are dated one-off receipts, so only those with a STANDING figure are
 * seeded or carried — Stevenage's fifteen weekly ones. A one-off never is.
 */
export function defaultSeedRows(
  storeName: string,
): {
  section: ReportSection;
  label: string;
  sort_order: number;
  fixed_amount: number | null;
}[] {
  const rows: ReturnType<typeof defaultSeedRows> = [];
  for (const [section, lines] of Object.entries(reportDefaults(storeName).lines)) {
    (lines ?? []).forEach((line, index) => {
      rows.push({
        section: section as ReportSection,
        label: defaultLabel(line),
        // Suppliers are spaced so each one's invoices sort together, matching
        // what SupplierInvoiceGrid writes back.
        sort_order: section === "cogs_supplier" ? index * MAX_INVOICE_COLUMNS : index,
        fixed_amount: defaultFixedAmount(line),
      });
    });
  }
  return rows;
}

// ---------------- number helpers ----------------

export function num(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const parsed = parseFloat(v);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Money for display, sign in FRONT of the symbol: -125 reads "-£125.00", never
 * "£-125.00". Credit notes and refunds are ordinary entries on these sheets.
 */
export function money(v: number): string {
  const n = round2(v);
  return `${n < 0 ? "-" : ""}£${Math.abs(n).toFixed(2)}`;
}

/** Rates only. A manager's effective hourly rate is a division, and 2dp of it
 *  drifts by pennies a week against the fixed daily wage it came from. */
export function round4(n: number): number {
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}

/**
 * A line's money. `amount` wins when it is set — on a qty x rate section it is
 * the stored product, so a later rate edit cannot restate a line already
 * entered. The product is only the fallback for a row saved without one.
 */
export function lineAmount(line: Pick<WeeklyReportLine, "amount" | "qty" | "unit_rate">): number {
  if (line.amount != null && line.amount !== "") return num(line.amount);
  return round2(num(line.qty) * num(line.unit_rate));
}

/**
 * A line's STANDING figure, or null where it has none.
 *
 * Kept separate from `lineAmount` on purpose: this is what next week opens
 * with, not what this week cost. Overtyping the week's amount is a correction
 * for that week alone — it never moves the standing figure, which is the whole
 * reason the two are different columns.
 */
export function fixedAmount(
  line: Pick<WeeklyReportLine, "fixed_amount">,
): number | null {
  if (line.fixed_amount == null || line.fixed_amount === "") return null;
  return round2(num(line.fixed_amount));
}

/**
 * The Cost of Goods sheet is one ROW PER SUPPLIER with a column per invoice,
 * so the grid groups the stored per-invoice rows back into that shape. Grouping
 * is on the folded label — "MS Foods" and "MS foods" are one supplier, not two
 * rows that each total half the week.
 */
export const MIN_INVOICE_COLUMNS = 3;
export const MAX_INVOICE_COLUMNS = 10;

export type SupplierGroup = {
  key: string;
  label: string;
  invoices: WeeklyReportLine[];
  total: number;
  /** The supplier's standing weekly figure — held on whichever of its rows carries one. */
  fixed: number | null;
};

export function supplierKey(label: string): string {
  return label.trim().toLowerCase();
}

export function groupSupplierLines(lines: WeeklyReportLine[]): SupplierGroup[] {
  const byKey = new Map<string, SupplierGroup>();
  for (const line of lines) {
    const key = supplierKey(line.label);
    let group = byKey.get(key);
    if (!group) {
      group = { key, label: line.label.trim(), invoices: [], total: 0, fixed: null };
      byKey.set(key, group);
    }
    group.invoices.push(line);
    group.total = round2(group.total + lineAmount(line));
    group.fixed = group.fixed ?? fixedAmount(line);
  }
  return Array.from(byKey.values());
}

export function invoiceColumnCount(groups: SupplierGroup[]): number {
  const widest = groups.reduce((n, g) => Math.max(n, g.invoices.length), 0);
  return Math.min(MAX_INVOICE_COLUMNS, Math.max(MIN_INVOICE_COLUMNS, widest));
}

export function sumSection(lines: WeeklyReportLine[], section: ReportSection): number {
  return round2(
    lines.reduce((t, l) => (l.section === section ? t + lineAmount(l) : t), 0),
  );
}

export function sectionTotals(lines: WeeklyReportLine[]): Record<ReportSection, number> {
  const totals = {} as Record<ReportSection, number>;
  for (const s of REPORT_SECTIONS) totals[s] = sumSection(lines, s);
  return totals;
}

/** VAT on an expense line, at the standard rate. Display only — record-only tab. */
export function expenseVat(amount: number): number {
  return round2(amount * VAT_RATE);
}

/**
 * A line's VAT: what was typed, else the standard rate on the amount.
 *
 * Typed wins because not every expense carries 20% — zero-rated food, a
 * non-registered supplier, a receipt that states its own figure. The computed
 * rate is only the starting point.
 */
export function lineVat(
  line: Pick<WeeklyReportLine, "vat_amount" | "amount" | "qty" | "unit_rate">,
): number {
  if (line.vat_amount != null && line.vat_amount !== "") return round2(num(line.vat_amount));
  return expenseVat(lineAmount(line));
}

// ---------------- labour ----------------

export type LabourLineTotals = {
  /** The workbook's "Hours worked" — the two halves of one week, never typed. */
  hours: number;
  ni_total: number;
  cash_total: number;
  delivery_pay: number;
  total_pay: number;
};

/** A typed total wins over the product; null — the ordinary case — computes it. */
export function overridden(v: number | string | null | undefined): boolean {
  return v != null && v !== "";
}

export function labourLineTotals(l: WeeklyReportLabourLine): LabourLineTotals {
  const ni_total = overridden(l.ni_total_override)
    ? round2(num(l.ni_total_override))
    : round2(num(l.ni_hours) * num(l.ni_rate));
  const cash_total = overridden(l.cash_total_override)
    ? round2(num(l.cash_total_override))
    : round2(num(l.cash_hours) * num(l.cash_rate));
  const delivery_pay = round2(num(l.delivery_pay));
  return {
    hours: round2(num(l.ni_hours) + num(l.cash_hours)),
    ni_total,
    cash_total,
    delivery_pay,
    total_pay: round2(ni_total + cash_total + delivery_pay),
  };
}

/**
 * The week's labour cost — the workbook's `Labour Cost`!K20, which is
 * NI total + cash total + delivery pay and nothing else.
 *
 * FULL COST, not the cash the Tuesday payout hands over. The payout excludes
 * NI/bank hours because they go through PAYE; the P&L has to carry them.
 */
export function labourTotal(lines: WeeklyReportLabourLine[]): number {
  return round2(lines.reduce((t, l) => t + labourLineTotals(l).total_pay, 0));
}

// ---------------- aggregator ----------------

/**
 * The three platforms that charge commission. Own Delivery and collection are
 * the store's own orders — there is no aggregator to pay — so the sheet is
 * fixed to these rather than following whatever VM's delivery mix lists.
 */
export const AGGREGATOR_PLATFORMS = ["Just Eat", "Deliveroo", "Uber Eats"] as const;

/** Which of the three a VM platform label or a saved commission line is. */
export function aggregatorPlatform(label: string): string | null {
  const p = (label ?? "").toLowerCase();
  if (p.includes("just eat") || p.includes("justeat")) return "Just Eat";
  if (p.includes("deliveroo")) return "Deliveroo";
  if (p.includes("uber")) return "Uber Eats";
  return null;
}

export type AggregatorRow = {
  platform: string;
  /** From VM's delivery mix — never typed by a manager. */
  sales: number;
  commission: number;
  income: number;
  commission_pct: number;
  line: WeeklyReportLine | null;
};

/**
 * Merge the manager's commission lines with VM's per-platform sales, for the
 * three aggregators and nothing else. All three always appear, so a platform
 * nobody has costed reads as a zero rather than a missing row.
 */
export function aggregatorRows(
  lines: WeeklyReportLine[],
  salesByPlatform: Map<string, number>,
): AggregatorRow[] {
  const keyed = new Map<string, WeeklyReportLine>();
  for (const l of lines) {
    if (l.section !== "aggregator") continue;
    const platform = aggregatorPlatform(l.label);
    if (platform) keyed.set(platform, l);
  }

  const sales = new Map<string, number>();
  for (const [label, amount] of salesByPlatform) {
    const platform = aggregatorPlatform(label);
    if (platform) sales.set(platform, (sales.get(platform) ?? 0) + amount);
  }

  return AGGREGATOR_PLATFORMS.map((platform) => {
    const line = keyed.get(platform) ?? null;
    const commission = line ? lineAmount(line) : 0;
    const platformSales = round2(sales.get(platform) ?? 0);
    return {
      platform,
      sales: platformSales,
      commission,
      income: round2(platformSales - commission),
      commission_pct: platformSales > 0 ? commission / platformSales : 0,
      line,
    };
  });
}

// ---------------- the roll-up ----------------

/**
 * Turn a report's header scalars and line items into the ten inputs
 * generateWeeklySummary() already consumes.
 *
 * `cogs_hitchin` (summary line B11, a CREDIT against COGS for stock that left
 * for the other store) is the transfer sheet's own total. It was a separately
 * typed header scalar until it was pointed out that the two are the same
 * figure and nobody should key it twice. The header column survives only as
 * the fallback below, for a week typed before the sheet existed.
 *
 * cogs_walkern and expense still feed nothing — those are records, not costs
 * this P&L carries.
 *
 * One deliberate correction: "Fillings and Samosas" sums all FOUR sub-tables.
 * The workbook's B12 reads only the rice-bowl block, which leaves the fillings
 * and samosas it is named after out of the margin — the same class of
 * partial-SUM bug as Occupancy's `SUM(B11:B26)` skipping its first row.
 */
export function rollUpInputs(
  report: Pick<
    WeeklyReport,
    | "packaging_costs"
    | "marketing"
    | "finance_costs"
    | "meppershall"
    | "cogs_hitchin"
    | "gross_margin_budget_pct"
    | "labour_budget_pct"
  >,
  lines: WeeklyReportLine[],
  labourLines: WeeklyReportLabourLine[],
): WeeklySummaryInputs {
  const totals = sectionTotals(lines);
  const transfer = lines.some((l) => l.section === "cogs_hitchin")
    ? totals.cogs_hitchin
    : num(report.cogs_hitchin);
  return {
    cogs: totals.cogs_supplier,
    cogs_hitchin: transfer,
    fillings_and_samosas: round2(
      FILLINGS_SECTIONS.reduce((t, s) => t + totals[s], 0),
    ),
    meppershall: num(report.meppershall),
    packaging_costs: num(report.packaging_costs),
    marketing: num(report.marketing),
    finance_costs: num(report.finance_costs),
    labour_cost: labourTotal(labourLines),
    occupancy_cost: totals.occupancy,
    aggregator_costs: totals.aggregator,
    gross_margin_budget_pct: num(report.gross_margin_budget_pct),
    labour_budget_pct: num(report.labour_budget_pct),
  };
}

/** Sum two stores' inputs for the read-only combined view. Budget %s average. */
export function combineInputs(
  a: WeeklySummaryInputs | null,
  b: WeeklySummaryInputs | null,
): WeeklySummaryInputs {
  const add = (k: keyof WeeklySummaryInputs) => num(a?.[k]) + num(b?.[k]);
  const avg = (k: keyof WeeklySummaryInputs) => {
    if (a && b) return (num(a[k]) + num(b[k])) / 2;
    if (a) return num(a[k]) || undefined;
    if (b) return num(b[k]) || undefined;
    return undefined;
  };
  return {
    cogs: add("cogs"),
    cogs_hitchin: add("cogs_hitchin"),
    fillings_and_samosas: add("fillings_and_samosas"),
    meppershall: add("meppershall"),
    packaging_costs: add("packaging_costs"),
    marketing: add("marketing"),
    finance_costs: add("finance_costs"),
    labour_cost: add("labour_cost"),
    occupancy_cost: add("occupancy_cost"),
    aggregator_costs: add("aggregator_costs"),
    gross_margin_budget_pct: avg("gross_margin_budget_pct"),
    labour_budget_pct: avg("labour_budget_pct"),
  };
}

/**
 * Fields where a locked report's frozen figure disagrees with what the same
 * inputs compute today. Mirrors the stale-Vita-Mojo warning on the payout sheet
 * (Update 128): a snapshot that has drifted must read as a snapshot, not as a
 * calculation bug.
 */
export function snapshotDrift(
  snapshot: WeeklyReportSnapshot,
  live: { gross_sales: number; net_sales: number; inputs: WeeklySummaryInputs },
): string[] {
  const drift: string[] = [];
  if (round2(snapshot.gross_sales) !== round2(live.gross_sales)) drift.push("Gross Sales");
  if (round2(snapshot.net_sales) !== round2(live.net_sales)) drift.push("Net Sales");
  const labels: Partial<Record<keyof WeeklySummaryInputs, string>> = {
    cogs: "COGS",
    cogs_hitchin: "COGS transfer",
    fillings_and_samosas: "Fillings and Samosas",
    meppershall: "Meppershall",
    packaging_costs: "Packaging",
    marketing: "Marketing",
    finance_costs: "Finance costs",
    labour_cost: "Labour",
    occupancy_cost: "Occupancy",
    aggregator_costs: "Aggregator",
  };
  for (const [key, label] of Object.entries(labels) as [keyof WeeklySummaryInputs, string][]) {
    if (round2(num(snapshot.inputs[key])) !== round2(num(live.inputs[key]))) drift.push(label);
  }
  return drift;
}

// ---------------- week options ----------------

/**
 * The Monday of the newest week a report may be opened for.
 *
 * Every VM Analytics dashboard reads up to LAST week, and the report reads
 * alongside them, so the in-progress week is not offered — with one exception.
 * On its final day the week is done in every way that matters here: the
 * invoices are in, the manager enters them that Sunday, and Monday's sales sync
 * then lands against a week already costed.
 *
 * Sunday is judged in Europe/London, not the server's clock — a UTC box is an
 * hour behind British Summer Time and would open the week an hour late.
 */
export function latestReportWeekStart(now = new Date()): string {
  const today = parseISODate(londonISODate(now));
  const thisMonday = startOfISOWeek(today);
  return toISODate(today.getDay() === 0 ? thisMonday : addDays(thisMonday, -7));
}

/**
 * The weeks a report may be started for: everything VM has synced, PLUS the
 * most recent Mondays generated locally, and nothing newer than
 * `latestReportWeekStart`.
 *
 * `vm_v_available_weeks` only holds weeks the sales sync has landed, so without
 * the local half the Sunday week — and any week the sync is late on — would be
 * missing. Costs are enterable before sales exist; the summary simply reads its
 * margins against zero until the week syncs, and says so.
 */
export function reportWeekOptions(
  vmWeeks: WeekOption[],
  localCount = 8,
  now = new Date(),
): WeekOption[] {
  const latest = latestReportWeekStart(now);
  const byIso = new Map(
    vmWeeks.filter((w) => w.week_start_iso <= latest).map((w) => [w.week_start_iso, w]),
  );
  let monday = parseISODate(latest);
  for (let i = 0; i < localCount; i++) {
    const iso = toISODate(monday);
    if (!byIso.has(iso)) {
      byIso.set(iso, {
        week_start: iso,
        week_end: toISODate(addDays(parseISODate(iso), 6)),
        week_start_iso: iso,
      });
    }
    monday = addDays(monday, -7);
  }
  return Array.from(byIso.values()).sort((a, b) =>
    b.week_start_iso.localeCompare(a.week_start_iso),
  );
}

/** The requested week, or the newest allowed one when it is out of range. */
export function resolveReportWeek(weeks: WeekOption[], requested?: string): string | null {
  if (requested && weeks.some((w) => w.week_start_iso === requested)) return requested;
  return weeks[0]?.week_start_iso ?? null;
}
