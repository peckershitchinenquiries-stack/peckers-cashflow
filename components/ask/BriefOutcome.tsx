"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import type { BriefInsight, BriefV2, MoneyStory, StoreName, TrendPoint } from "@/lib/analyst/ask/brief-model";
import { gbp, pct, signedPct } from "@/lib/analyst/ask/numfmt";
import { Markdown } from "./Markdown";

function shortDay(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

// ── The money story ─────────────────────────────────────────────────────────

type Tile = {
  label: string;
  value: (s: MoneyStory) => string;
  sub?: (s: MoneyStory) => React.ReactNode;
  strong?: boolean;
};

function tone(v: number | null, goodWhenUp = true): string {
  if (v == null || v === 0) return "text-text-muted";
  return (v > 0) === goodWhenUp ? "text-success" : "text-danger";
}

const TILES: Tile[] = [
  {
    label: "Took (net sales)",
    value: (s) => gbp(s.netSales),
    sub: (s) => (
      <>
        <span className={tone(s.salesWowPct)}>{signedPct(s.salesWowPct)}</span> vs last week
        {s.salesYoyPct != null && (
          <>
            {" · "}
            <span className={tone(s.salesYoyPct)}>{signedPct(s.salesYoyPct)}</span> vs last year
          </>
        )}
      </>
    ),
  },
  {
    label: "Wages",
    value: (s) => gbp(s.wages),
    sub: (s) =>
      s.wagesPct == null ? null : (
        <>
          <span className={s.budgetPct && s.wagesPct > s.budgetPct ? "text-danger" : undefined}>{pct(s.wagesPct)}</span> of sales
          {s.budgetPct ? ` · budget ${pct(s.budgetPct)}` : ""}
        </>
      ),
  },
  { label: "Aggregator commission", value: (s) => gbp(s.aggregator) },
  { label: "Other costs", value: (s) => gbp(s.otherCosts), sub: () => "food, packaging, occupancy, marketing" },
  {
    label: "What's left (net margin)",
    value: (s) => gbp(s.netProfit),
    strong: true,
    sub: (s) =>
      s.netProfit == null ? null : (
        <>
          {pct(s.netMarginPct)} of gross sales
          {s.usualNetProfit != null && (
            <>
              {" · usual "}
              <span className={tone(s.netProfit - s.usualNetProfit)}>{gbp(s.usualNetProfit)}</span>
            </>
          )}
        </>
      ),
  },
  {
    label: "Post Office draw",
    value: (s) => gbp(s.postOfficeDraw),
    sub: (s) => (s.usualDraw == null ? null : <>usual {gbp(s.usualDraw)}</>),
  },
];

function MoneyStoryGrid({ stores }: { stores: MoneyStory[] }) {
  const [both, ...shops] = stores;
  return (
    <div className="grid grid-cols-2 lg:grid-cols-3 gap-2 sm:gap-3">
      {TILES.map((t) => (
        <div key={t.label} className={cn("rounded-lg border p-3 min-w-0", t.strong ? "border-gold/50 bg-gold/5" : "border-border bg-surface")}>
          <p className="text-[11px] uppercase tracking-wide text-text-muted">{t.label}</p>
          <p className={cn("mt-1 font-semibold tabular-nums break-words", t.strong ? "text-lg sm:text-xl text-gold" : "text-base sm:text-lg text-text-primary")}>{t.value(both)}</p>
          {t.sub && <p className="text-[11px] text-text-subtle mt-0.5 leading-snug">{t.sub(both)}</p>}
          <p className="text-[11px] text-text-muted mt-1.5 leading-snug tabular-nums">
            {shops.map((s) => (
              <span key={s.store} className="inline-block mr-2">
                {s.store} {t.value(s)}
              </span>
            ))}
          </p>
        </div>
      ))}
    </div>
  );
}

// ── Net margin trend ────────────────────────────────────────────────────────

type Metric = "profit" | "margin";

function TrendChart({ trend, stores }: { trend: BriefV2["trend"]; stores: MoneyStory[] }) {
  const options = (["Both stores", "Hitchin", "Stevenage"] as StoreName[]).filter((s) => trend[s]?.length);
  // Start on the series with the most weeks of net margin, both stores on a tie.
  const filled = (s: StoreName) => (trend[s] ?? []).filter((p) => p.netProfit != null).length;
  const [store, setStore] = React.useState<StoreName | undefined>(() => [...options].sort((a, b) => filled(b) - filled(a))[0]);
  const [metric, setMetric] = React.useState<Metric>("profit");
  if (!store) return <p className="text-sm text-text-muted">No Weekly Report net margin in the last weeks, so there is no trend to show.</p>;

  const points: TrendPoint[] = trend[store] ?? [];
  const valueOf = (p: TrendPoint) => (metric === "profit" ? p.netProfit : p.netMarginPct);
  const fmt = (v: number | null) => (metric === "profit" ? gbp(v) : pct(v));
  const usual = metric === "profit" ? stores.find((s) => s.store === store)?.usualNetProfit ?? null : null;
  const vals = points.map(valueOf).filter((v): v is number => v != null);
  const max = Math.max(0, ...vals, usual ?? 0);
  const min = Math.min(0, ...vals);
  const span = max - min || 1;
  const H = 128;
  const y = (v: number) => ((max - v) / span) * H;
  const zero = y(0);

  const chip = (active: boolean) =>
    cn("px-2.5 py-1 rounded-full text-xs border transition-colors", active ? "border-gold/60 bg-gold/10 text-gold" : "border-border text-text-muted hover:text-text-primary");

  return (
    <div>
      <div className="flex flex-wrap items-center gap-1.5 mb-3">
        {options.map((s) => (
          <button key={s} type="button" className={chip(s === store)} onClick={() => setStore(s)} aria-pressed={s === store}>
            {s}
          </button>
        ))}
        <span className="mx-1 h-4 w-px bg-border" aria-hidden />
        <button type="button" className={chip(metric === "profit")} onClick={() => setMetric("profit")} aria-pressed={metric === "profit"}>
          Net margin £
        </button>
        <button type="button" className={chip(metric === "margin")} onClick={() => setMetric("margin")} aria-pressed={metric === "margin"}>
          Net margin %
        </button>
      </div>
      <div className="relative" role="img" aria-label={`${store} net margin ${metric === "profit" ? "£" : "%"} by week: ${points.map((p) => `${shortDay(p.week)} ${fmt(valueOf(p))}`).join(", ")}`}>
        <div className="relative flex items-stretch gap-1 sm:gap-2" style={{ height: H + 36 }}>
          {usual != null && (
            <div className="absolute left-0 right-0 border-t border-dashed border-text-muted/60 z-10 pointer-events-none" style={{ top: 18 + y(usual) }}>
              <span className="absolute right-0 -top-4 text-[10px] text-text-muted bg-surface px-1">usual {gbp(usual)}</span>
            </div>
          )}
          {points.map((p, i) => {
            const v = valueOf(p);
            const last = i === points.length - 1;
            const top = v == null ? zero : Math.min(y(v), zero);
            const height = v == null ? 0 : Math.max(2, Math.abs(y(v) - zero));
            return (
              <div key={p.week} className="flex-1 min-w-0 flex flex-col items-center" title={`${shortDay(p.week)}: ${fmt(v)}${p.draft ? " (draft report)" : ""}`}>
                <div className="relative w-full" style={{ height: H + 18 }}>
                  <span
                    className={cn("absolute left-1/2 -translate-x-1/2 text-[10px] tabular-nums whitespace-nowrap", last ? "text-text-primary font-semibold" : "text-text-muted")}
                    style={{ top: Math.max(0, (v != null && v < 0 ? zero : top) + 18 - 15) }}
                  >
                    {v == null ? "—" : metric === "margin" ? pct(v) : last ? gbp(v) : ""}
                  </span>
                  <div
                    className={cn(
                      "absolute left-[12%] right-[12%] rounded-sm",
                      v != null && v < 0 ? "bg-danger/70" : last ? "bg-gold" : "bg-text-muted/35",
                      p.draft && "opacity-40 outline outline-1 outline-dashed outline-text-muted",
                    )}
                    style={{ top: top + 18, height }}
                  />
                </div>
                <span className={cn("mt-auto text-[10px] whitespace-nowrap", last ? "text-text-primary font-medium" : "text-text-muted")}>{shortDay(p.week)}</span>
              </div>
            );
          })}
        </div>
        <div className="absolute left-0 right-0 border-t border-border pointer-events-none" style={{ top: 18 + zero }} />
      </div>
      <p className="text-[11px] text-text-muted mt-2">
        Weeks starting on the date shown; faded bars are draft reports that can still change, — is a week with no report. Net margin is of gross sales, as the Weekly Report measures it. Hover a bar for its figure.
      </p>
    </div>
  );
}

// ── Insights ────────────────────────────────────────────────────────────────

function DetailTable({ headers, rows }: { headers: string[]; rows: string[][] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs tabular-nums">
        <thead>
          <tr className="text-text-muted">
            {headers.map((h, i) => (
              <th key={h} className={cn("px-1.5 py-1 font-medium whitespace-nowrap", i === 0 ? "text-left" : "text-right")}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, k) => (
            <tr key={k} className="border-t border-border">
              {r.map((c, i) => (
                <td key={i} className={cn("px-1.5 py-1", i === 0 ? "text-left text-text-primary" : "text-right whitespace-nowrap text-text-subtle")}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const DOT: Record<BriefInsight["effect"], string> = { good: "bg-success", bad: "bg-danger", neutral: "bg-text-muted" };
const FIG: Record<BriefInsight["effect"], string> = { good: "text-success", bad: "text-danger", neutral: "text-text-subtle" };

function InsightRow({ i }: { i: BriefInsight }) {
  const [open, setOpen] = React.useState(false);
  return (
    <li className="border-t border-border first:border-t-0">
      <button type="button" className="w-full flex items-start gap-2.5 py-2.5 text-left group" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className={cn("mt-1.5 h-2 w-2 rounded-full shrink-0", DOT[i.effect])} aria-hidden />
        <span className="flex-1 min-w-0 text-sm text-text-primary leading-snug">{i.text}</span>
        <span className={cn("shrink-0 text-sm font-semibold tabular-nums", FIG[i.effect])}>{i.figure}</span>
        <span className="shrink-0 text-text-muted text-xs mt-0.5 w-3 group-hover:text-text-primary" aria-hidden>
          {open ? "▾" : "▸"}
        </span>
      </button>
      {open && (
        <div className="pb-3 pl-[18px]">
          <DetailTable headers={i.detail.headers} rows={i.detail.rows} />
          {i.detail.note && <p className="text-[11px] text-text-muted mt-1.5">{i.detail.note}</p>}
        </div>
      )}
    </li>
  );
}

// ── The whole brief ─────────────────────────────────────────────────────────

const PER_STORE_ROWS: Array<[string, (s: MoneyStory) => string]> = [
  ["Net sales", (s) => gbp(s.netSales)],
  ["vs last week", (s) => signedPct(s.salesWowPct)],
  ["vs last year", (s) => signedPct(s.salesYoyPct)],
  ["Wages", (s) => gbp(s.wages)],
  ["Wages % of sales", (s) => pct(s.wagesPct)],
  ["Labour budget %", (s) => pct(s.budgetPct)],
  ["Aggregator commission", (s) => gbp(s.aggregator)],
  ["Other costs", (s) => gbp(s.otherCosts)],
  ["Net margin £", (s) => gbp(s.netProfit)],
  ["Net margin % (of gross sales)", (s) => pct(s.netMarginPct)],
  ["Usual net margin £", (s) => gbp(s.usualNetProfit)],
  ["Post Office draw", (s) => gbp(s.postOfficeDraw)],
  ["Usual Post Office draw", (s) => gbp(s.usualDraw)],
  ["Weekly Report", (s) => s.reportStatus ?? "—"],
  ["Payout", (s) => s.payoutStatus ?? "—"],
];

function Heading({ children }: { children: React.ReactNode }) {
  return <h3 className="text-xs font-semibold uppercase tracking-wide text-text-muted mb-2">{children}</h3>;
}

export function BriefOutcome({ brief }: { brief: BriefV2 }) {
  const [details, setDetails] = React.useState(false);
  return (
    <div className="flex flex-col gap-5">
      <p className="text-base sm:text-lg font-semibold text-text-primary leading-snug">{brief.headline}</p>

      <section>
        <Heading>The money story</Heading>
        <MoneyStoryGrid stores={brief.stores} />
        <p className="text-[11px] text-text-muted mt-1.5">Both stores in large; each store underneath. Post Office draw: {brief.payoutLabel}.</p>
      </section>

      <section>
        <Heading>Net margin trend</Heading>
        <TrendChart trend={brief.trend} stores={brief.stores} />
      </section>

      <section>
        <Heading>Warnings</Heading>
        {brief.warnings.length ? (
          <ul className="flex flex-col gap-1.5">
            {brief.warnings.map((w) => (
              <li
                key={w.id}
                className={cn(
                  "text-sm rounded-md border-l-2 px-3 py-2 leading-snug",
                  w.kind === "profit" || w.kind === "labour" ? "border-danger bg-danger/5 text-text-primary" : "border-warning bg-warning/5 text-text-primary",
                )}
              >
                {w.text}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-success">Nothing to warn about: labour, net margin and the Post Office draw are within their usual range, and every day is approved.</p>
        )}
      </section>

      {brief.insights.length > 0 && (
        <section>
          <Heading>What moved the week</Heading>
          <ul className="rounded-lg border border-border px-3">
            {brief.insights.map((i) => (
              <InsightRow key={i.id} i={i} />
            ))}
          </ul>
          <p className="text-[11px] text-text-muted mt-1.5">Ranked by £ effect. Tap a line for its figures.</p>
        </section>
      )}

      {brief.notes.length > 0 && (
        <ul className="text-xs text-warning flex flex-col gap-0.5">
          {brief.notes.map((n) => (
            <li key={n}>• {n}</li>
          ))}
        </ul>
      )}

      <div>
        <button type="button" className="text-sm text-gold hover:underline" onClick={() => setDetails((d) => !d)} aria-expanded={details}>
          {details ? "Hide details" : "Show details"}
        </button>
        {details && (
          <div className="mt-3 flex flex-col gap-4">
            <section>
              <Heading>Per store</Heading>
              <DetailTable headers={["", ...brief.stores.map((s) => s.store)]} rows={PER_STORE_ROWS.map(([label, f]) => [label, ...brief.stores.map(f)])} />
              <p className="text-[11px] text-text-muted mt-1.5">
                Other costs = net sales − wages − aggregator commission − net margin (food and stock, packaging, occupancy, marketing). Usual = average of the earlier weeks with a Weekly Report, or of earlier payouts.
              </p>
            </section>
            <Markdown text={brief.tables} />
            <p className="text-[11px] text-text-muted">
              Every figure and every warning is computed by code from the data tools.{" "}
              {brief.ai.model
                ? `The headline and insight wording are by ${brief.ai.model}, checked so that every number in them appears in the data.`
                : "The wording is code's own."}
              {brief.ai.note ? ` ${brief.ai.note}` : ""}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
