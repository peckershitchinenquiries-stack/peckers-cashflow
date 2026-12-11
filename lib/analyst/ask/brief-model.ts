// The saved shape of an outcome brief (v2), shared by the server that builds
// it and the screen that shows it. Client-safe: no server imports.
//
// A v2 brief is stored in analyst.briefs.content as the marker line followed by
// JSON. Anything without the marker is an older markdown brief, shown as before.

import { gbp, pct, signedPct } from "./numfmt";

export const BRIEF_V2_MARKER = "<!-- peckers-brief:v2 -->";

export type StoreName = "Both stores" | "Hitchin" | "Stevenage";

/** One store's (or both stores') week, every figure computed by code. Null = not available. */
export type MoneyStory = {
  store: StoreName;
  netSales: number | null;
  salesLastWeek: number | null;
  salesWowPct: number | null;
  salesLastYear: number | null;
  salesYoyPct: number | null;
  wages: number | null;
  wagesPct: number | null;
  budgetPct: number | null;
  aggregator: number | null;
  /** Food and stock, occupancy, packaging, marketing: net sales − wages − aggregator − net margin. */
  otherCosts: number | null;
  netProfit: number | null;
  /** Of GROSS sales, as the Weekly Report measures it. */
  netMarginPct: number | null;
  usualNetProfit: number | null;
  usualWeeks: number;
  postOfficeDraw: number | null;
  usualDraw: number | null;
  usualDrawWeeks: number;
  reportStatus: string | null;
  payoutStatus: string | null;
};

/** `draft` = the week's Weekly Report is not locked yet, so the figure can change. */
export type TrendPoint = { week: string; netSales: number | null; netProfit: number | null; netMarginPct: number | null; draft?: boolean };

export type BriefWarning = { id: string; kind: "labour" | "profit" | "draw" | "approval"; store: StoreName; text: string };

export type BriefInsight = {
  id: string;
  /** £ effect used for ranking (absolute value). */
  impact: number;
  effect: "good" | "bad" | "neutral";
  /** The one figure shown beside the line. */
  figure: string;
  /** The line shown: the AI's wording when it passed the number check, else `fallback`. */
  text: string;
  fallback: string;
  byAi: boolean;
  /** Facts the wording may use, already formatted. */
  facts: string[];
  detail: { headers: string[]; rows: string[][]; note?: string };
};

export type BriefV2 = {
  v: 2;
  week: { start: string; end: string };
  payoutLabel: string;
  headline: string;
  headlineByAi: boolean;
  /** Both stores first, then each store. */
  stores: MoneyStory[];
  trend: Partial<Record<StoreName, TrendPoint[]>>;
  warnings: BriefWarning[];
  insights: BriefInsight[];
  /** Data that is missing, a draft, or otherwise not final. */
  notes: string[];
  /** The full markdown tables, shown under "Show details". */
  tables: string;
  ai: { provider: string | null; model: string | null; note: string | null; droppedSentences: number };
};

export function serialiseBrief(b: BriefV2): string {
  // ">" only ever appears inside JSON strings, so escaping it keeps "-->" out of the content.
  return `${BRIEF_V2_MARKER}\n${JSON.stringify(b).replace(/>/g, "\\u003e")}`;
}

export function parseBrief(content: string): BriefV2 | null {
  if (!content.startsWith(BRIEF_V2_MARKER)) return null;
  try {
    const b = JSON.parse(content.slice(BRIEF_V2_MARKER.length)) as BriefV2;
    return b && b.v === 2 ? b : null;
  } catch {
    return null;
  }
}

function dayLabel(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

/** Plain text for the Copy button. */
export function briefToText(b: BriefV2): string {
  const lines: string[] = [`Weekly brief — work week ${dayLabel(b.week.start)}–${dayLabel(b.week.end)}`, "", b.headline, ""];
  for (const s of b.stores) {
    lines.push(
      `${s.store}: net sales ${gbp(s.netSales)} (vs last week ${signedPct(s.salesWowPct)}, vs last year ${signedPct(s.salesYoyPct)}); wages ${gbp(s.wages)}${s.wagesPct != null ? ` (${pct(s.wagesPct)})` : ""}; aggregator commission ${gbp(s.aggregator)}; other costs ${gbp(s.otherCosts)}; net margin ${gbp(s.netProfit)} (${pct(s.netMarginPct)} of gross sales); Post Office draw ${gbp(s.postOfficeDraw)}.`,
    );
  }
  if (b.warnings.length) lines.push("", "Warnings:", ...b.warnings.map((w) => `- ${w.text}`));
  if (b.insights.length) lines.push("", "Insights:", ...b.insights.map((i) => `- ${i.text}`));
  if (b.notes.length) lines.push("", "Not final:", ...b.notes.map((n) => `- ${n}`));
  lines.push("", `Post Office draw: ${b.payoutLabel}.`);
  return lines.join("\n");
}
