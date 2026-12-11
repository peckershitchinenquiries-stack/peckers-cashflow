// Turns the brief's tool results into OUTCOMES: the money story per store, the
// net margin trend, the warnings that apply and the insights ranked by £. All
// arithmetic and every rule lives here; the model only rewords what this picks.
import type { AnalystResult } from "@/lib/analyst/data/types";
import type { ProfitData, ProfitWeek } from "@/lib/analyst/data/profit";
import type { WeekComparisonData } from "@/lib/analyst/data/comparisons";
import type { LabourData } from "@/lib/analyst/data/labour";
import type { PayoutData } from "@/lib/analyst/data/payouts";
import type { AttendanceIssuesData } from "@/lib/analyst/data/staff";
import type { BriefInsight, BriefWarning, MoneyStory, StoreName, TrendPoint } from "./brief-model";
import { gbp, num, pct, signedGbp, signedPct, trunc2 } from "./numfmt";

/** Every threshold the brief uses, in one place. "Usual" = average of recent earlier weeks. */
export const BRIEF_RULES = {
  usualWeeks: 6,
  usualPayouts: 5,
  minUsualWeeks: 3,
  labourPtsOverUsual: 2,
  profitDropFraction: 0.25,
  profitDropMinGbp: 250,
  drawRiseFraction: 0.25,
  drawRiseMinGbp: 100,
  minInsightGbp: 50,
  maxInsights: 5,
} as const;

export const TREND_WEEKS = 8;

const STORES: StoreName[] = ["Both stores", "Hitchin", "Stevenage"];
const SHOPS: Exclude<StoreName, "Both stores">[] = ["Hitchin", "Stevenage"];

function storeName(s: string | null | undefined): StoreName | null {
  const t = (s ?? "").toLowerCase();
  if (t.includes("both")) return "Both stores";
  if (t.includes("hitchin")) return "Hitchin";
  if (t.includes("stevenage")) return "Stevenage";
  return null;
}

const ok = <T,>(r: AnalystResult<unknown> | undefined): T | null => (r && r.ok ? (r.data as T) : null);
const t2 = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? null : trunc2(v));
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;

export type BriefInputs = {
  week: { start: string; end: string };
  payoutWeek: string;
  payoutLabel: string;
  results: Record<string, AnalystResult<unknown>>;
};

type Usual = { value: number | null; weeks: number };

export type InsightContext = {
  week: string;
  payoutLabel: string;
  pnl: (store: StoreName, week: string) => ProfitWeek["pnl"];
  /** Earlier weeks with a P&L, most recent first, at most `usualWeeks`. */
  usualOf: (store: StoreName, pick: (p: NonNullable<ProfitWeek["pnl"]>) => number) => Usual;
  /** Labour % of net sales over earlier weeks, from the labour costing (reliable even without a locked report). */
  usualLabourPct: (store: StoreName) => Usual;
  story: Record<StoreName, MoneyStory>;
  cmp: Partial<Record<StoreName, WeekComparisonData>>;
};

// ── The money story ─────────────────────────────────────────────────────────

function buildContext(inp: BriefInputs) {
  const r = inp.results;
  const profit = ok<ProfitData>(r.profit);
  const labour = ok<LabourData>(r.labour);
  const payouts = ok<PayoutData>(r.payouts);
  const payoutsHist = ok<PayoutData>(r.payouts_hist);
  const cmp: InsightContext["cmp"] = {
    "Both stores": ok<WeekComparisonData>(r.cmp_all) ?? undefined,
    Hitchin: ok<WeekComparisonData>(r.cmp_hitchin) ?? undefined,
    Stevenage: ok<WeekComparisonData>(r.cmp_stevenage) ?? undefined,
  };

  const pnlRows = new Map<string, ProfitWeek>();
  for (const pw of profit?.weeks ?? []) {
    const s = storeName(pw.store);
    if (s) pnlRows.set(`${s}|${pw.week}`, pw);
  }
  // A P&L counts only when its net margin is a real number; a half-filled report can carry gaps.
  const pnl = (s: StoreName, wk: string) => {
    const p = pnlRows.get(`${s}|${wk}`)?.pnl ?? null;
    return p && [p.net_sales, p.labour, p.aggregator_costs, p.net_margin].every((v) => typeof v === "number" && Number.isFinite(v)) ? p : null;
  };
  // "Usual" uses only reports that were locked or sent: drafts can be half-filled.
  const isFinal = (s: StoreName, wk: string): boolean =>
    s === "Both stores" ? SHOPS.every((x) => isFinal(x, wk)) : Boolean(pnlRows.get(`${s}|${wk}`)?.status) && pnlRows.get(`${s}|${wk}`)?.status !== "draft";
  const earlierWeeks = Array.from(new Set((profit?.weeks ?? []).map((p) => p.week)))
    .filter((wk) => wk < inp.week.start)
    .sort()
    .reverse();
  const usualOf: InsightContext["usualOf"] = (s, pick) => {
    const vals = earlierWeeks
      .filter((wk) => isFinal(s, wk))
      .map((wk) => pnl(s, wk))
      .filter((p): p is NonNullable<typeof p> => p != null)
      .slice(0, BRIEF_RULES.usualWeeks)
      .map(pick);
    return vals.length >= BRIEF_RULES.minUsualWeeks ? { value: t2(mean(vals)), weeks: vals.length } : { value: null, weeks: vals.length };
  };

  const usualLabourPct = (s: StoreName): Usual => {
    const rows =
      s === "Both stores"
        ? (labour?.combined_by_week ?? []).map((c) => ({ week: c.week, pct: c.labour_pct }))
        : (labour?.weeks ?? []).filter((w) => storeName(w.store) === s).map((w) => ({ week: w.week, pct: w.labour_pct }));
    const vals = rows
      .filter((x) => x.week < inp.week.start && x.pct != null)
      .sort((a, b) => b.week.localeCompare(a.week))
      .slice(0, BRIEF_RULES.usualWeeks)
      .map((x) => x.pct!);
    return vals.length >= BRIEF_RULES.minUsualWeeks ? { value: t2(mean(vals)), weeks: vals.length } : { value: null, weeks: vals.length };
  };

  const drawUsual = (s: StoreName): Usual => {
    const rows = (payoutsHist?.payouts ?? []).filter((p) => p.payout_week < inp.payoutWeek);
    const byWeek = new Map<string, Map<StoreName, number>>();
    for (const p of rows) {
      const n = storeName(p.store);
      if (!n) continue;
      const m = byWeek.get(p.payout_week) ?? new Map<StoreName, number>();
      m.set(n, p.post_office_draw);
      byWeek.set(p.payout_week, m);
    }
    const weeks = Array.from(byWeek.keys()).sort().reverse();
    const vals: number[] = [];
    for (const wk of weeks) {
      const m = byWeek.get(wk)!;
      if (s === "Both stores") {
        if (SHOPS.every((x) => m.has(x))) vals.push(SHOPS.reduce((t, x) => t + (m.get(x) ?? 0), 0));
      } else if (m.has(s)) vals.push(m.get(s)!);
      if (vals.length >= BRIEF_RULES.usualPayouts) break;
    }
    return vals.length >= BRIEF_RULES.minUsualWeeks ? { value: t2(mean(vals)), weeks: vals.length } : { value: null, weeks: vals.length };
  };

  const story = {} as Record<StoreName, MoneyStory>;
  for (const s of STORES) {
    const p = pnl(s, inp.week.start);
    const row = pnlRows.get(`${s}|${inp.week.start}`);
    const sales = cmp[s]?.metrics.find((m) => m.metric === "Net sales");
    const lab =
      s === "Both stores"
        ? labour?.combined_by_week?.find((c) => c.week === inp.week.start)
        : labour?.weeks.find((w) => w.week === inp.week.start && storeName(w.store) === s);
    const labBudget = s === "Both stores" ? null : labour?.weeks.find((w) => w.week === inp.week.start && storeName(w.store) === s)?.budget_pct ?? null;
    const payoutRows = (payouts?.payouts ?? []).filter((x) => x.payout_week === inp.payoutWeek && (s === "Both stores" || storeName(x.store) === s));
    const draw = payoutRows.length ? (s === "Both stores" ? (payoutRows.length === SHOPS.length ? payoutRows.reduce((t, x) => t + x.post_office_draw, 0) : null) : payoutRows[0].post_office_draw) : null;
    const du = drawUsual(s);
    const up = usualOf(s, (x) => x.net_margin);
    // A missing report has no budget, so fall back to the store's latest known one.
    const lastBudget = earlierWeeks.map((wk) => pnlRows.get(`${s}|${wk}`)?.pnl?.labour_budget_pct).find((b) => typeof b === "number" && b > 0) ?? null;
    const budget = s === "Both stores" ? null : p?.labour_budget_pct || labBudget || lastBudget;
    const statuses = (list: Array<string | null | undefined>) => {
      const xs = list.filter((x): x is string => Boolean(x));
      if (!xs.length) return null;
      return xs.find((x) => x === "draft") ?? xs[0];
    };
    story[s] = {
      store: s,
      netSales: t2(p?.net_sales ?? sales?.this_week ?? null),
      salesLastWeek: t2(sales?.last_week ?? null),
      salesWowPct: t2(sales?.wow_pct ?? null),
      salesLastYear: sales?.yoy_basis ? null : t2(sales?.last_year ?? null),
      salesYoyPct: sales?.yoy_basis ? null : t2(sales?.yoy_pct ?? null),
      wages: t2(p?.labour ?? lab?.labour_cost ?? null),
      wagesPct: t2(p?.labour_pct ?? lab?.labour_pct ?? null),
      budgetPct: t2(budget),
      aggregator: t2(p?.aggregator_costs ?? null),
      otherCosts: p ? t2(p.net_sales - p.labour - p.aggregator_costs - p.net_margin) : null,
      netProfit: t2(p?.net_margin ?? null),
      netMarginPct: t2(p?.net_margin_pct_of_gross ?? null),
      usualNetProfit: up.value,
      usualWeeks: up.weeks,
      postOfficeDraw: t2(draw),
      usualDraw: du.value,
      usualDrawWeeks: du.weeks,
      reportStatus:
        s === "Both stores"
          ? statuses(SHOPS.map((x) => pnlRows.get(`${x}|${inp.week.start}`)?.status))
          : row?.status ?? null,
      payoutStatus: statuses(payoutRows.map((x) => x.status)),
    };
  }

  const trend: Partial<Record<StoreName, TrendPoint[]>> = {};
  const allWeeks = Array.from(new Set((profit?.weeks ?? []).map((p) => p.week))).filter((wk) => wk <= inp.week.start).sort().slice(-TREND_WEEKS);
  for (const s of STORES) {
    const pts = allWeeks.map((wk) => {
      const p = pnl(s, wk);
      return { week: wk, netSales: t2(p?.net_sales ?? null), netProfit: t2(p?.net_margin ?? null), netMarginPct: t2(p?.net_margin_pct_of_gross ?? null), draft: p != null && !isFinal(s, wk) };
    });
    if (pts.some((x) => x.netProfit != null)) trend[s] = pts;
  }

  const ctx: InsightContext = { week: inp.week.start, payoutLabel: inp.payoutLabel, pnl, usualOf, usualLabourPct, story, cmp };
  return { ctx, trend, labour };
}

// ── Warnings ────────────────────────────────────────────────────────────────

type Driver = { key: string; effect: number; text: string };

/** Which line moved net margin most against its usual. The four effects add up to the net margin change. */
function profitDrivers(ctx: InsightContext, s: StoreName): Driver[] {
  const st = ctx.story[s];
  const u = (pick: (p: NonNullable<ProfitWeek["pnl"]>) => number) => ctx.usualOf(s, pick).value;
  const usualSales = u((p) => p.net_sales);
  const usualWages = u((p) => p.labour);
  const usualAgg = u((p) => p.aggregator_costs);
  const usualOther = u((p) => p.net_sales - p.labour - p.aggregator_costs - p.net_margin);
  const out: Driver[] = [];
  const add = (key: string, now: number | null, usual: number | null, costLine: boolean, label: string) => {
    if (now == null || usual == null) return;
    const diff = trunc2(now - usual);
    const effect = costLine ? -diff : diff;
    const dir = costLine ? (diff > 0 ? "above" : "below") : diff < 0 ? "below" : "above";
    out.push({ key, effect, text: `${label} ${gbp(Math.abs(diff))} ${dir} usual (${gbp(now)} against ${gbp(usual)})` });
  };
  add("sales", st.netSales, usualSales, false, "net sales were");
  add("wages", st.wages, usualWages, true, "wages were");
  add("aggregator", st.aggregator, usualAgg, true, "aggregator commission was");
  add("other", st.otherCosts, usualOther, true, "other costs (food, packaging, occupancy, marketing) were");
  return out.sort((a, b) => a.effect - b.effect);
}

function buildWarnings(ctx: InsightContext, attendance: AttendanceIssuesData | null, labour: LabourData | null): BriefWarning[] {
  const out: BriefWarning[] = [];

  for (const s of SHOPS) {
    const st = ctx.story[s];
    if (st.wagesPct == null) continue;
    const usual = ctx.usualLabourPct(s);
    const thisWeek = labour?.weeks.find((w) => w.week === ctx.week && storeName(w.store) === s)?.labour_pct ?? st.wagesPct;
    const aboveUsual = usual.value != null && thisWeek - usual.value >= BRIEF_RULES.labourPtsOverUsual;
    const usualText = usual.value != null ? ` Usually ${pct(usual.value)} (average of ${plural(usual.weeks, "week")}).` : "";
    if (st.budgetPct && st.wagesPct > st.budgetPct) {
      out.push({ id: `labour_budget_${s}`, kind: "labour", store: s, text: `${s} wages were ${pct(st.wagesPct)} of net sales (${gbp(st.wages)}), over the ${pct(st.budgetPct)} labour budget.${aboveUsual ? usualText : ""}` });
    } else if (aboveUsual) {
      out.push({ id: `labour_usual_${s}`, kind: "labour", store: s, text: `${s} wages were ${pct(st.wagesPct)} of net sales (${gbp(st.wages)}), above the usual ${pct(usual.value)} (average of ${plural(usual.weeks, "week")}).` });
    }
  }

  for (const s of STORES) {
    const st = ctx.story[s];
    if (st.netProfit == null || st.usualNetProfit == null) continue;
    const drop = st.usualNetProfit - st.netProfit;
    const fell =
      (st.netProfit < 0 && st.usualNetProfit > 0) ||
      (drop >= BRIEF_RULES.profitDropMinGbp && drop >= Math.abs(st.usualNetProfit) * BRIEF_RULES.profitDropFraction);
    if (!fell) continue;
    const worst = profitDrivers(ctx, s)[0];
    const cause = worst && worst.effect < 0 ? `, mainly because ${worst.text}` : "";
    out.push({
      id: `margin_${s}`,
      kind: "profit",
      store: s,
      text: `${s === "Both stores" ? "Net margin across both stores" : `${s} net margin`} was ${gbp(st.netProfit)} (${pct(st.netMarginPct)} of gross sales), against a usual ${gbp(st.usualNetProfit)} (average of ${plural(st.usualWeeks, "week")})${cause}.`,
    });
  }

  for (const s of SHOPS) {
    const st = ctx.story[s];
    if (st.postOfficeDraw == null || st.usualDraw == null) continue;
    const rise = st.postOfficeDraw - st.usualDraw;
    if (rise >= BRIEF_RULES.drawRiseMinGbp && st.postOfficeDraw > st.usualDraw * (1 + BRIEF_RULES.drawRiseFraction)) {
      out.push({
        id: `draw_${s}`,
        kind: "draw",
        store: s,
        text: `${s} Post Office draw was ${gbp(st.postOfficeDraw)}, ${st.usualDraw === 0 ? `when the last ${plural(st.usualDrawWeeks, "payout")} needed none` : `against a usual ${gbp(st.usualDraw)} (average of ${plural(st.usualDrawWeeks, "payout")})`} — ${ctx.payoutLabel}.`,
      });
    }
  }

  // The labour costing and Daily Approval can count differently; take the larger per store.
  const perStore = new Map<StoreName, number>();
  const bump = (n: StoreName | null, v: number) => {
    if (n && n !== "Both stores") perStore.set(n, Math.max(perStore.get(n) ?? 0, v));
  };
  for (const c of attendance?.counts ?? []) if (!c.all_stores) bump(storeName(c.store), c.unapproved_days);
  for (const w of labour?.weeks ?? []) if (w.week === ctx.week) bump(storeName(w.store), w.unapproved_days);
  const total = Array.from(perStore.values()).reduce((x, y) => x + y, 0);
  if (total > 0) {
    const split = SHOPS.filter((s) => perStore.get(s)).map((s) => `${s} ${num(perStore.get(s)!)}`).join(", ");
    out.push({
      id: "approval",
      kind: "approval",
      store: "Both stores",
      text: `${plural(total, "day")} still unapproved for the week${split ? ` (${split})` : ""}, so wages and net margin can still change.`,
    });
  }
  return out;
}

// ── Insights ────────────────────────────────────────────────────────────────

export type InsightSource = (ctx: InsightContext) => BriefInsight[];

function insight(p: Omit<BriefInsight, "text" | "byAi" | "impact" | "effect"> & { delta: number; goodWhenUp: boolean }): BriefInsight {
  const { delta, goodWhenUp, ...rest } = p;
  const effect = delta === 0 ? "neutral" : (delta > 0) === goodWhenUp ? "good" : "bad";
  return { ...rest, impact: trunc2(Math.abs(delta)), effect, text: rest.fallback, byAi: false };
}

const salesVsLastWeek: InsightSource = (ctx) => {
  const both = ctx.story["Both stores"];
  if (both.netSales == null || both.salesLastWeek == null) return [];
  const delta = trunc2(both.netSales - both.salesLastWeek);
  return [
    insight({
      id: "sales_wow",
      delta,
      goodWhenUp: true,
      figure: signedGbp(delta),
      fallback: `Net sales were ${gbp(both.netSales)}, ${signedGbp(delta)} on last week (${signedPct(both.salesWowPct)}).`,
      facts: [`net sales this week ${gbp(both.netSales)}`, `last week ${gbp(both.salesLastWeek)}`, `change ${signedGbp(delta)} (${signedPct(both.salesWowPct)})`],
      detail: {
        headers: ["Store", "This week", "Last week", "Change", "Change %"],
        rows: STORES.map((s) => {
          const st = ctx.story[s];
          const d = st.netSales != null && st.salesLastWeek != null ? trunc2(st.netSales - st.salesLastWeek) : null;
          return [s, gbp(st.netSales), gbp(st.salesLastWeek), signedGbp(d), signedPct(st.salesWowPct)];
        }),
      },
    }),
  ];
};

const salesVsLastYear: InsightSource = (ctx) => {
  const both = ctx.story["Both stores"];
  if (both.netSales == null || both.salesLastYear == null) return [];
  const delta = trunc2(both.netSales - both.salesLastYear);
  return [
    insight({
      id: "sales_yoy",
      delta,
      goodWhenUp: true,
      figure: signedGbp(delta),
      fallback: `Net sales were ${signedGbp(delta)} against the same week last year (${signedPct(both.salesYoyPct)}).`,
      facts: [`net sales this week ${gbp(both.netSales)}`, `same week last year ${gbp(both.salesLastYear)}`, `change ${signedGbp(delta)} (${signedPct(both.salesYoyPct)})`],
      detail: {
        headers: ["Store", "This week", "Last year", "Change", "Change %"],
        rows: STORES.map((s) => {
          const st = ctx.story[s];
          const d = st.netSales != null && st.salesLastYear != null ? trunc2(st.netSales - st.salesLastYear) : null;
          return [s, gbp(st.netSales), gbp(st.salesLastYear), signedGbp(d), signedPct(st.salesYoyPct)];
        }),
      },
    }),
  ];
};

/** A cost line against its usual level, both stores, with each store in the detail. */
function costVsUsual(id: string, label: string, now: (st: MoneyStory) => number | null, pick: (p: NonNullable<ProfitWeek["pnl"]>) => number, note?: string): InsightSource {
  return (ctx) => {
    const both = ctx.story["Both stores"];
    const usual = ctx.usualOf("Both stores", pick);
    const n = now(both);
    if (n == null || usual.value == null) return [];
    const delta = trunc2(n - usual.value);
    const word = delta > 0 ? "above" : "below";
    return [
      insight({
        id,
        delta,
        goodWhenUp: false,
        figure: signedGbp(delta),
        fallback: `${label} ${gbp(n)}, ${gbp(Math.abs(delta))} ${word} the usual ${gbp(usual.value)}.`,
        facts: [`${label.toLowerCase()} ${gbp(n)}`, `usual ${gbp(usual.value)} (average of ${plural(usual.weeks, "week")})`, `change ${signedGbp(delta)}`],
        detail: {
          headers: ["Store", "This week", "Usual", "Change"],
          rows: STORES.map((s) => {
            const u = ctx.usualOf(s, pick).value;
            const v = now(ctx.story[s]);
            return [s, gbp(v), gbp(u), signedGbp(v != null && u != null ? trunc2(v - u) : null)];
          }),
          note: `Usual = average of the previous ${plural(usual.weeks, "week")} with a Weekly Report.${note ? ` ${note}` : ""}`,
        },
      }),
    ];
  };
}

const wagesVsUsual: InsightSource = (ctx) =>
  costVsUsual("wages_usual", "Wages were", (st) => st.wages, (p) => p.labour)(ctx).map((i) => ({
    ...i,
    detail: {
      ...i.detail,
      headers: [...i.detail.headers, "% of sales", "Budget %"],
      rows: i.detail.rows.map((r, k) => [...r, pct(ctx.story[STORES[k]].wagesPct), pct(ctx.story[STORES[k]].budgetPct)]),
    },
  }));

const aggregatorVsUsual = costVsUsual("aggregator_usual", "Aggregator commission was", (st) => st.aggregator, (p) => p.aggregator_costs);
const otherVsUsual = costVsUsual(
  "other_usual",
  "Other costs were",
  (st) => st.otherCosts,
  (p) => p.net_sales - p.labour - p.aggregator_costs - p.net_margin,
  "Other costs = food and stock, packaging, occupancy and marketing, from the Weekly Report.",
);

const storeProfitGap: InsightSource = (ctx) => {
  const moves = SHOPS.map((s) => ({ s, st: ctx.story[s] }))
    .filter(({ st }) => st.netProfit != null && st.usualNetProfit != null)
    .map(({ s, st }) => ({ s, st, delta: trunc2(st.netProfit! - st.usualNetProfit!) }));
  if (!moves.length) return [];
  const top = moves.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
  const drivers = profitDrivers(ctx, top.s);
  const main = top.delta < 0 ? drivers[0] : drivers[drivers.length - 1];
  return [
    insight({
      id: "store_margin",
      delta: top.delta,
      goodWhenUp: true,
      figure: signedGbp(top.delta),
      fallback: `${top.s} net margin was ${gbp(Math.abs(top.delta))} ${top.delta < 0 ? "below" : "above"} usual (${gbp(top.st.netProfit)} against ${gbp(top.st.usualNetProfit)}).`,
      facts: [
        `${top.s} net margin ${gbp(top.st.netProfit)} (${pct(top.st.netMarginPct)} of gross sales)`,
        `usual ${gbp(top.st.usualNetProfit)} (average of ${plural(top.st.usualWeeks, "week")})`,
        `change ${signedGbp(top.delta)}`,
        ...(main ? [`biggest reason: ${main.text}`] : []),
      ],
      detail: {
        headers: ["Line", "Effect on net margin vs usual"],
        rows: drivers.map((d) => [d.text.replace(/^\w/, (c) => c.toUpperCase()), signedGbp(d.effect)]),
        note: `${top.s}. The four effects add up to the change in net margin against its usual.`,
      },
    }),
  ];
};

const drawVsUsual: InsightSource = (ctx) => {
  const both = ctx.story["Both stores"];
  if (both.postOfficeDraw == null || both.usualDraw == null) return [];
  const delta = trunc2(both.postOfficeDraw - both.usualDraw);
  return [
    insight({
      id: "draw_usual",
      delta,
      goodWhenUp: false,
      figure: signedGbp(delta),
      fallback: `The Post Office draw was ${gbp(both.postOfficeDraw)}, ${signedGbp(delta)} against the usual ${gbp(both.usualDraw)}.`,
      facts: [`Post Office draw ${gbp(both.postOfficeDraw)}`, `usual ${gbp(both.usualDraw)} (average of ${plural(both.usualDrawWeeks, "payout")})`, `change ${signedGbp(delta)}`],
      detail: {
        headers: ["Store", "This payout", "Usual", "Change"],
        rows: STORES.map((s) => {
          const st = ctx.story[s];
          return [s, gbp(st.postOfficeDraw), gbp(st.usualDraw), signedGbp(st.postOfficeDraw != null && st.usualDraw != null ? trunc2(st.postOfficeDraw - st.usualDraw) : null)];
        }),
        note: `${ctx.payoutLabel[0].toUpperCase()}${ctx.payoutLabel.slice(1)}. Usual = average of earlier payouts.`,
      },
    }),
  ];
};

const CHANNEL_ROWS = ["Delivery net sales", "Own delivery net sales", "Aggregator net sales", "In-store net sales"];

const channelMix: InsightSource = (ctx) => {
  const c = ctx.cmp["Both stores"];
  if (!c) return [];
  const rows = c.metrics.filter((m) => CHANNEL_ROWS.includes(m.metric));
  const moves = rows
    .filter((m) => (m.metric === "Delivery net sales" || m.metric === "In-store net sales") && m.this_week != null && m.last_week != null)
    .map((m) => ({ m, delta: trunc2(m.this_week! - m.last_week!) }))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  if (!moves.length) return [];
  const { m, delta } = moves[0];
  const name = m.metric === "Delivery net sales" ? "Delivery" : "In-store";
  return [
    insight({
      id: "channel_mix",
      delta,
      goodWhenUp: true,
      figure: signedGbp(delta),
      fallback: `${name} net sales moved most: ${gbp(m.this_week)}, ${signedGbp(delta)} on last week (${signedPct(m.wow_pct)}).`,
      facts: [`${name.toLowerCase()} net sales ${gbp(m.this_week)}`, `last week ${gbp(m.last_week)}`, `change ${signedGbp(delta)} (${signedPct(m.wow_pct)})`],
      detail: {
        headers: ["Channel", "This week", "Last week", "Change", "Change %"],
        rows: rows.map((x) => [x.metric.replace(/ net sales$/, ""), gbp(x.this_week), gbp(x.last_week), signedGbp(x.this_week != null && x.last_week != null ? trunc2(x.this_week - x.last_week) : null), signedPct(x.wow_pct)]),
        note: "Both stores.",
      },
    }),
  ];
};

/**
 * Every insight the brief can offer, ranked by £ afterwards. Product and
 * daypart insights plug in here as further sources once their data tools exist.
 */
export const INSIGHT_SOURCES: InsightSource[] = [salesVsLastWeek, salesVsLastYear, wagesVsUsual, aggregatorVsUsual, otherVsUsual, storeProfitGap, drawVsUsual, channelMix];

function rankInsights(ctx: InsightContext): BriefInsight[] {
  return INSIGHT_SOURCES.flatMap((src) => src(ctx))
    .filter((i) => i.impact >= BRIEF_RULES.minInsightGbp)
    .sort((a, b) => b.impact - a.impact)
    .slice(0, BRIEF_RULES.maxInsights);
}

// ── Headline, notes and the whole outcome ──────────────────────────────────

function defaultHeadline(story: Record<StoreName, MoneyStory>): string {
  const both = story["Both stores"];
  const sales = `Both stores took ${gbp(both.netSales)} in net sales${both.salesWowPct != null ? ` (${signedPct(both.salesWowPct)} on last week)` : ""}`;
  const vsUsual = (s: MoneyStory) =>
    s.usualNetProfit != null && s.netProfit != null ? `, ${s.netProfit >= s.usualNetProfit ? "above" : "below"} the usual ${gbp(s.usualNetProfit)}` : "";
  if (both.netProfit != null) return `${sales}, with a net margin of ${gbp(both.netProfit)} (${pct(both.netMarginPct)} of gross sales)${vsUsual(both)}.`;
  const withProfit = SHOPS.filter((s) => story[s].netProfit != null);
  const without = SHOPS.filter((s) => story[s].netProfit == null);
  if (!withProfit.length) return `${sales}; there is no Weekly Report net margin for the week yet.`;
  const kept = withProfit.map((s) => `${s} net margin was ${gbp(story[s].netProfit)} (${pct(story[s].netMarginPct)} of gross sales)${vsUsual(story[s])}`).join(" and ");
  return `${sales}; ${kept}, while ${without.join(" and ")} has no Weekly Report net margin yet.`;
}

function buildNotes(inp: BriefInputs, story: Record<StoreName, MoneyStory>, labour: LabourData | null): string[] {
  const notes: string[] = [];
  for (const [key, res] of Object.entries(inp.results)) {
    if (!res.ok) notes.push(`${res.tool} could not load (${res.error}); figures that depend on it are left blank.`);
  }
  if (inp.results.profit?.ok) {
    for (const s of SHOPS) if (story[s].netProfit == null) notes.push(`${s}: no complete Weekly Report for this week yet, so its net margin is blank.`);
  }
  for (const s of SHOPS) {
    if (story[s].reportStatus === "draft") notes.push(`${s} Weekly Report is still a draft, so its figures can change.`);
    if (story[s].payoutStatus && story[s].payoutStatus !== "confirmed") notes.push(`${s} payout is still ${story[s].payoutStatus}, so its Post Office draw can change.`);
    if (story[s].postOfficeDraw == null && inp.results.payouts?.ok) notes.push(`${s}: no payout generated for this week yet.`);
  }
  for (const w of labour?.weeks ?? []) {
    if (w.week === inp.week.start && w.cost_source === "approved_hours") notes.push(`${storeName(w.store) ?? w.store}: no locked Weekly Report labour yet; wages are costed from approved hours.`);
  }
  return Array.from(new Set(notes));
}

export type Outcome = {
  stores: MoneyStory[];
  trend: Partial<Record<StoreName, TrendPoint[]>>;
  warnings: BriefWarning[];
  insights: BriefInsight[];
  notes: string[];
  headline: string;
};

export function buildOutcome(inp: BriefInputs): Outcome {
  const { ctx, trend, labour } = buildContext(inp);
  const attendance = ok<AttendanceIssuesData>(inp.results.attendance);
  return {
    stores: STORES.map((s) => ctx.story[s]),
    trend,
    warnings: buildWarnings(ctx, attendance, labour),
    insights: rankInsights(ctx),
    notes: buildNotes(inp, ctx.story, labour),
    headline: defaultHeadline(ctx.story),
  };
}

/**
 * The compact data block the model words from. Every number it may write is
 * in here, formatted exactly as the brief shows it.
 */
export function wordingBlock(o: Outcome, weekLabel: string): string {
  const line = (s: MoneyStory) =>
    `${s.store}: net sales ${gbp(s.netSales)} (vs last week ${signedPct(s.salesWowPct)}; vs last year ${signedPct(s.salesYoyPct)}); wages ${gbp(s.wages)} (${pct(s.wagesPct)} of net sales${s.budgetPct ? `; budget ${pct(s.budgetPct)}` : ""}); aggregator commission ${gbp(s.aggregator)}; other costs ${gbp(s.otherCosts)}; net margin ${gbp(s.netProfit)} (${pct(s.netMarginPct)} of gross sales; usual ${gbp(s.usualNetProfit)}); Post Office draw ${gbp(s.postOfficeDraw)} (usual ${gbp(s.usualDraw)}).`;
  return [
    `Week: ${weekLabel}.`,
    "",
    "Money story:",
    ...o.stores.map(line),
    "",
    "Warnings (already shown to the reader):",
    ...(o.warnings.length ? o.warnings.map((w) => `- ${w.text}`) : ["- none"]),
    "",
    "Insights to word (id: facts):",
    ...o.insights.map((i) => `- ${i.id}: line "${i.fallback}" | facts: ${i.facts.join("; ")}`),
    "",
    `Default headline: ${o.headline}`,
  ].join("\n");
}
