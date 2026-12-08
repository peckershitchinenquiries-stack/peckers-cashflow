"use client";

import * as React from "react";
import Link from "next/link";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { ChatIcon, CopyIcon, StopIcon } from "@/components/ui/icons";
import { useToast } from "@/components/ui/Toast";
import { listBriefsAction } from "@/app/actions/analyst-ask";
import type { BriefSummary } from "@/lib/analyst/ask/chats";
import type { ToolUse } from "@/lib/ai/agent";
import { ChatPanel, type QuickQuestion } from "./ChatPanel";
import { Markdown } from "./Markdown";
import { BriefOutcome } from "./BriefOutcome";
import { briefToText, parseBrief } from "@/lib/analyst/ask/brief-model";
import { isAbortError, postAskStream, toolSummary } from "./stream";

function dayLabel(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function stamp(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

function UsedLine({ tools }: { tools: ToolUse[] }) {
  if (!tools.length) return null;
  return <span className="text-[11px] text-text-muted">used: {toolSummary(tools.map((t) => t.name))}</span>;
}

function BriefCard({ brief, defaultOpen }: { brief: BriefSummary; defaultOpen: boolean }) {
  const toast = useToast();
  const [open, setOpen] = React.useState(defaultOpen);
  const end = addDays(brief.weekStart, 6);
  // v2 briefs are structured outcomes; anything older is the original markdown.
  const outcome = React.useMemo(() => parseBrief(brief.content), [brief.content]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(outcome ? `${briefToText(outcome)}\n\n${outcome.tables}` : brief.content);
      toast.success("Brief copied");
    } catch {
      toast.error("Couldn't copy — select the text and copy it manually");
    }
  }
  return (
    <Card className="p-4 sm:p-5">
      <button type="button" className="w-full text-left flex flex-wrap items-start justify-between gap-2" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <div className="min-w-0">
          <p className="font-semibold text-text-primary">
            Work week {dayLabel(brief.weekStart)} – {dayLabel(end)}
          </p>
          <p className="text-xs text-text-muted mt-0.5">
            {stamp(brief.createdAt)} · by {brief.createdByName}
            {brief.model ? ` · ${brief.model}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {brief.status === "generating" && <Badge variant="gold">Generating…</Badge>}
          {brief.status === "error" && <Badge variant="danger">Failed</Badge>}
          {brief.status === "stopped" && <Badge variant="warning">Stopped</Badge>}
          <span className="text-text-muted text-sm">{open ? "Hide" : "Show"}</span>
        </div>
      </button>
      {open && (
        <div className="mt-4 flex flex-col gap-3">
          {outcome ? <BriefOutcome brief={outcome} /> : brief.content ? <Markdown text={brief.content} /> : null}
          {brief.error && <p className="text-sm text-danger break-words">{brief.error}</p>}
          {brief.status === "generating" && !brief.content && <p className="text-sm text-text-muted">Another admin is generating this brief. Refresh in a minute.</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <UsedLine tools={brief.toolsUsed} />
            {brief.content && (
              <Button size="sm" variant="ghost" iconLeft={<CopyIcon size={14} />} onClick={copy}>
                Copy
              </Button>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

type LiveBrief = { text: string; tools: string[]; running: Record<string, string>; error: string | null };

export function AskView({
  initialBriefs,
  loadError,
  providerLabel,
  quickQuestions,
}: {
  initialBriefs: BriefSummary[];
  loadError: string | null;
  providerLabel: string | null;
  quickQuestions: QuickQuestion[];
}) {
  const toast = useToast();
  const [briefs, setBriefs] = React.useState(initialBriefs);
  const [chatOpen, setChatOpen] = React.useState(false);
  const [live, setLive] = React.useState<LiveBrief | null>(null);
  const abortRef = React.useRef<AbortController | null>(null);

  async function refreshBriefs() {
    const res = await listBriefsAction();
    if (res.ok) setBriefs(res.briefs);
    else toast.error(res.error);
  }

  async function generate() {
    const ac = new AbortController();
    abortRef.current = ac;
    setLive({ text: "", tools: [], running: {}, error: null });
    try {
      await postAskStream("/api/ask/brief", {}, ac.signal, (e) => {
        if (e.type === "meta") void refreshBriefs();
        else if (e.type === "text") setLive((l) => (l ? { ...l, text: l.text + e.delta } : l));
        else if (e.type === "tool") {
          const key = e.label ?? e.name;
          setLive((l) => {
            if (!l) return l;
            const running = { ...l.running };
            if (e.status === "running") running[key] = key;
            else delete running[key];
            return { ...l, running, tools: e.status === "running" ? [...l.tools, e.name] : l.tools };
          });
        }
        else if (e.type === "error") setLive((l) => (l ? { ...l, error: e.message } : l));
        else if (e.type === "done" && e.status === "error") toast.error(e.error ?? "The brief failed.");
      });
    } catch (err) {
      if (!isAbortError(err)) toast.error(err instanceof Error ? err.message : String(err));
      else await new Promise((r) => window.setTimeout(r, 1500));
    } finally {
      abortRef.current = null;
      setLive(null);
      await refreshBriefs();
    }
  }

  const generatingElsewhere = !live && briefs.some((b) => b.status === "generating");

  return (
    <div className="flex flex-col gap-5">
      <Card className="flex flex-col sm:flex-row sm:items-center gap-4 justify-between">
        <div className="min-w-0">
          <p className="font-semibold text-text-primary">Ask the AI Analyst</p>
          <p className="text-sm text-text-muted mt-1">
            Questions about sales, labour, cash, payouts, attendance and alerts, answered from the PMS data. Every admin sees every chat.
          </p>
          <p className="text-xs mt-2">
            {providerLabel ? (
              <span className="text-text-subtle">Using {providerLabel}</span>
            ) : (
              <span className="text-warning">
                No AI provider is active. Add a key and choose one in{" "}
                <Link href="/settings" className="underline">
                  Settings → AI provider
                </Link>
                .
              </span>
            )}
          </p>
        </div>
        <div className="flex flex-wrap gap-2 shrink-0">
          <Button iconLeft={<ChatIcon size={16} />} onClick={() => setChatOpen(true)}>
            Open chat
          </Button>
        </div>
      </Card>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-text-primary">Weekly briefs</h2>
          <p className="text-xs text-text-muted">The outcome of the last completed work week: what came in, what went out, what&apos;s left, and what to watch. Every figure is computed by code; the AI only words the headline and insights. Saved for every admin.</p>
        </div>
        {live ? (
          <Button variant="danger" iconLeft={<StopIcon size={16} />} onClick={() => abortRef.current?.abort()}>
            Stop
          </Button>
        ) : (
          <Button variant="secondary" onClick={generate} disabled={generatingElsewhere} title={providerLabel ? undefined : "No AI provider is active, so the brief will use code's own wording"}>
            Generate this week&apos;s brief
          </Button>
        )}
      </div>

      {loadError && <p className="text-sm text-danger bg-danger/10 border border-danger/30 rounded-lg px-3 py-2 break-words">{loadError}</p>}

      {live && (
        <Card className="p-4 sm:p-5 border-gold/40">
          <div className="flex flex-wrap items-center gap-2 mb-3">
            <Badge variant="gold">Generating…</Badge>
            {live.tools.length > 0 && <span className="text-[11px] text-text-muted">used: {toolSummary(live.tools)}</span>}
          </div>
          {live.text ? (
            <Markdown text={live.text} />
          ) : Object.keys(live.running).length ? (
            <p className="text-sm text-gold animate-pulse">{Object.keys(live.running).map((k) => `${k}…`).join(" · ")}</p>
          ) : (
            <p className="text-sm text-text-muted animate-pulse">{live.tools.length ? (providerLabel ? "Figures collected. Writing the headline…" : "Figures collected. Saving the brief…") : "Gathering the week's figures…"}</p>
          )}
          {live.error && <p className="text-sm text-danger mt-2 break-words">{live.error}</p>}
        </Card>
      )}

      {!briefs.length && !live && !loadError && <p className="text-sm text-text-muted">No briefs yet.</p>}
      {briefs
        .filter((b) => !(live && b.status === "generating"))
        .map((b, i) => (
          <BriefCard key={b.id} brief={b} defaultOpen={i === 0} />
        ))}

      <ChatPanel open={chatOpen} onClose={() => setChatOpen(false)} providerLabel={providerLabel} quickQuestions={quickQuestions} />
    </div>
  );
}
