"use client";

import { useState, useTransition } from "react";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { runAnalystToolAction } from "@/app/actions/analyst-data";
import type { AnalystResult, StoreKey } from "@/lib/analyst/data/types";

type ToolInfo = { name: string; description: string; input: "range" | "week" | "store" };

function iso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function lastWeek(): { monday: string; sunday: string } {
  const d = new Date();
  const wd = d.getDay();
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() + (wd === 0 ? -6 : 1 - wd) - 7);
  const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
  return { monday: iso(monday), sunday: iso(sunday) };
}

const field = "w-full rounded-md border border-border bg-surface px-3 py-2 text-sm text-text-primary";

export function AnalystDataTester({ tools }: { tools: ToolInfo[] }) {
  const lw = lastWeek();
  const [name, setName] = useState(tools[0]?.name ?? "");
  const [store, setStore] = useState<StoreKey>("all");
  const [from, setFrom] = useState(lw.monday);
  const [to, setTo] = useState(lw.sunday);
  const [weekStart, setWeekStart] = useState(lw.monday);
  const [result, setResult] = useState<AnalystResult<unknown> | null>(null);
  const [ms, setMs] = useState<number | null>(null);
  const [pending, start] = useTransition();
  const tool = tools.find((t) => t.name === name);

  function run() {
    if (!tool) return;
    const input: Record<string, unknown> = { store };
    if (tool.input === "range") Object.assign(input, { from, to });
    if (tool.input === "week") input.weekStart = weekStart;
    const t0 = performance.now();
    start(async () => {
      const r = await runAnalystToolAction(tool.name, input);
      setMs(Math.round(performance.now() - t0));
      setResult(r);
    });
  }

  const json = result ? JSON.stringify(result, null, 2) : "";

  return (
    <div className="space-y-4">
      <Card className="p-4 space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="space-y-1 text-sm lg:col-span-2">
            <span className="text-text-muted">Function</span>
            <select className={field} value={name} onChange={(e) => setName(e.target.value)}>
              {tools.map((t) => (
                <option key={t.name} value={t.name}>{t.name}</option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-sm">
            <span className="text-text-muted">Store</span>
            <select className={field} value={store} onChange={(e) => setStore(e.target.value as StoreKey)}>
              <option value="all">Both stores</option>
              <option value="hitchin">Hitchin</option>
              <option value="stevenage">Stevenage</option>
            </select>
          </label>
          {tool?.input === "week" && (
            <label className="space-y-1 text-sm">
              <span className="text-text-muted">Week starting (Monday)</span>
              <input type="date" className={field} value={weekStart} onChange={(e) => setWeekStart(e.target.value)} />
            </label>
          )}
        </div>
        {tool?.input === "range" && (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="space-y-1 text-sm">
              <span className="text-text-muted">From</span>
              <input type="date" className={field} value={from} onChange={(e) => setFrom(e.target.value)} />
            </label>
            <label className="space-y-1 text-sm">
              <span className="text-text-muted">To</span>
              <input type="date" className={field} value={to} onChange={(e) => setTo(e.target.value)} />
            </label>
          </div>
        )}
        {tool && <p className="text-sm text-text-muted">{tool.description}</p>}
        {tool?.name === "get_payouts" && (
          <p className="text-xs text-text-muted">
            The range picks PAYOUT weeks (the week the Tuesday falls in), as on /cash-flow/payout. Each row names the work week it pays.
          </p>
        )}
        <div className="flex items-center gap-3">
          <Button onClick={run} disabled={pending || !tool}>{pending ? "Running…" : "Run"}</Button>
          {result && (
            <Button variant="secondary" onClick={() => navigator.clipboard?.writeText(json)}>Copy JSON</Button>
          )}
          {ms != null && !pending && (
            <span className="text-xs text-text-muted">{ms} ms · {(json.length / 1024).toFixed(1)} KB</span>
          )}
        </div>
      </Card>

      {result && (
        <Card className="p-0 overflow-hidden">
          {result.ok && result.missing.length > 0 && (
            <div className="border-b border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              <div className="font-medium">Missing data</div>
              <ul className="mt-1 list-disc pl-5">
                {result.missing.map((m) => <li key={m}>{m}</li>)}
              </ul>
            </div>
          )}
          {!result.ok && (
            <div className="border-b border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{result.error}</div>
          )}
          <pre className="max-h-[70vh] overflow-auto p-4 text-xs leading-relaxed text-text-primary">{json}</pre>
        </Card>
      )}
    </div>
  );
}
