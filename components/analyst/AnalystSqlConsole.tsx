"use client";

import { useState, useTransition } from "react";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { runAnalystToolAction } from "@/app/actions/analyst-data";
import type { AnalystResult } from "@/lib/analyst/data/types";

type QueryData = { columns: { name: string; type: string }[]; rows: unknown[][]; row_count: number; truncated: boolean; row_cap: number };
type ViewInfo = { view: string; description: string | null; columns: { name: string; type: string; description: string | null }[] };

const UK_TODAY = "(now() at time zone 'Europe/London')::date";

const EXAMPLES: { label: string; sql: string }[] = [
  {
    label: "Who worked yesterday",
    sql: `select store, person_type, name, first_clock_in_london, last_clock_out_london, worked_hours, approval_state
from attendance_days
where work_date = ${UK_TODAY} - 1
order by store, first_clock_in_london`,
  },
  {
    label: "Pending approvals",
    sql: `select work_date, store, person_type, name, waiting_for, clocked_hours, deliveries, auto_clocked_out, manual_entry
from pending_approvals
order by work_date, store, name`,
  },
  {
    label: "Manual entries this month",
    sql: `select work_date, store, person_type, name, shift_no, clock_in_london, clock_out_london
from shifts
where manual_entry and work_date >= date_trunc('month', ${UK_TODAY})::date
order by work_date, name`,
  },
  {
    label: "Post Office draws last 5 weeks",
    sql: `select payout_week, work_week_start, store, status, cash_collected, actual_cash_available,
       grand_total_wages, adjustment_amount, post_office_draw, surplus_carry_forward
from payouts
where payout_week >= date_trunc('week', ${UK_TODAY})::date - 28
order by payout_week desc, store`,
  },
  {
    label: "Cash pay per person last payout",
    sql: `select store, payee_type, name, cash_hours, cash_wage, delivery_wages, total_payment, status
from payout_lines
where payout_week = (select max(payout_week) from payouts)
order by store, total_payment desc`,
  },
];

function cell(v: unknown): string {
  if (v == null) return "—";
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

export function AnalystSqlConsole() {
  const [sql, setSql] = useState(EXAMPLES[0].sql);
  const [result, setResult] = useState<AnalystResult<unknown> | null>(null);
  const [views, setViews] = useState<AnalystResult<unknown> | null>(null);
  const [ms, setMs] = useState<number | null>(null);
  const [pending, start] = useTransition();
  const [loadingViews, startViews] = useTransition();

  function run() {
    const t0 = performance.now();
    start(async () => {
      const r = await runAnalystToolAction("run_readonly_query", { sql });
      setMs(Math.round(performance.now() - t0));
      setResult(r);
    });
  }

  function loadViews() {
    startViews(async () => setViews(await runAnalystToolAction("describe_analyst_views", {})));
  }

  const data = result?.ok ? (result.data as QueryData) : null;
  const viewList = views?.ok ? (views.data as { views: ViewInfo[] }).views : null;

  return (
    <div className="space-y-4">
      <Card className="p-4 space-y-3">
        <div>
          <h2 className="text-base font-semibold text-text-primary">Read-only SQL (run_readonly_query)</h2>
          <p className="text-sm text-text-muted">
            One SELECT over the analyst_ro views, as the read-only analyst_reader role. Max 200 rows, 5 seconds. Times ending _london are UK local time. Money is GBP as stored.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {EXAMPLES.map((ex) => (
            <Button key={ex.label} variant="secondary" onClick={() => setSql(ex.sql)}>{ex.label}</Button>
          ))}
        </div>
        <textarea
          className="h-48 w-full rounded-md border border-border bg-surface px-3 py-2 font-mono text-xs text-text-primary"
          value={sql}
          spellCheck={false}
          onChange={(e) => setSql(e.target.value)}
        />
        <div className="flex items-center gap-3">
          <Button onClick={run} disabled={pending || !sql.trim()}>{pending ? "Running…" : "Run query"}</Button>
          {ms != null && !pending && data && (
            <span className="text-xs text-text-muted">
              {data.row_count} row{data.row_count === 1 ? "" : "s"}{data.truncated ? ` (capped at ${data.row_cap})` : ""} · {ms} ms
            </span>
          )}
        </div>
      </Card>

      {result && !result.ok && (
        <Card className="border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{result.error}</Card>
      )}

      {data && (
        <Card className="p-0 overflow-hidden">
          {data.truncated && (
            <div className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-800">
              Only the first {data.row_cap} rows are shown.
            </div>
          )}
          <div className="max-h-[60vh] overflow-auto">
            <table className="min-w-full text-xs">
              <thead className="sticky top-0 bg-surface">
                <tr>
                  {data.columns.map((c, i) => (
                    <th key={`${c.name}-${i}`} className="whitespace-nowrap border-b border-border px-3 py-2 text-left font-medium text-text-muted" title={c.type}>
                      {c.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row, r) => (
                  <tr key={r} className="odd:bg-black/[0.02]">
                    {row.map((v, i) => (
                      <td key={i} className="whitespace-nowrap border-b border-border px-3 py-1.5 text-text-primary">{cell(v)}</td>
                    ))}
                  </tr>
                ))}
                {data.rows.length === 0 && (
                  <tr><td className="px-3 py-3 text-text-muted" colSpan={Math.max(1, data.columns.length)}>No rows.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Card className="p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-text-primary">Views (describe_analyst_views)</h2>
            <p className="text-sm text-text-muted">What the model will be told about each view, read live from the database comments.</p>
          </div>
          <Button variant="secondary" onClick={loadViews} disabled={loadingViews}>
            {loadingViews ? "Loading…" : viewList ? "Reload" : "Show views"}
          </Button>
        </div>
        {views && !views.ok && <p className="text-sm text-red-700">{views.error}</p>}
        {viewList?.length === 0 && <p className="text-sm text-amber-800">No views found. Has migration 077 been run?</p>}
        {viewList?.map((v) => (
          <details key={v.view} className="rounded-md border border-border">
            <summary className="cursor-pointer px-3 py-2 text-sm">
              <span className="font-mono font-medium text-text-primary">{v.view}</span>
              {v.description && <span className="block text-xs text-text-muted">{v.description}</span>}
            </summary>
            <table className="w-full text-xs">
              <tbody>
                {v.columns.map((c) => (
                  <tr key={c.name} className="border-t border-border align-top">
                    <td className="whitespace-nowrap px-3 py-1.5 font-mono text-text-primary">{c.name}</td>
                    <td className="whitespace-nowrap px-3 py-1.5 text-text-muted">{c.type}</td>
                    <td className="px-3 py-1.5 text-text-muted">{c.description ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        ))}
      </Card>
    </div>
  );
}
