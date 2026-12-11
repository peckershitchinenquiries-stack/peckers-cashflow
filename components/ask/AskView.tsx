"use client";

import * as React from "react";
import Link from "next/link";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { ChatIcon, CloseIcon, CopyIcon, RefreshIcon, StopIcon } from "@/components/ui/icons";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/utils";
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

/** What one week shows: its latest usable brief, plus whether a newer run is in flight or failed. */
type WeekCard = { week: string; brief: BriefSummary; refreshing: boolean; lastFailed: BriefSummary | null };

/**
 * One brief per week. A refresh saves a new row rather than overwriting, so
 * older rows for the same week stay in the database but are never shown.
 */
function weekCards(briefs: BriefSummary[]): WeekCard[] {
  const byWeek = new Map<string, BriefSummary[]>();
  for (const b of briefs) byWeek.set(b.weekStart, [...(byWeek.get(b.weekStart) ?? []), b]);
  const out: WeekCard[] = [];
  for (const [week, rows] of byWeek) {
    const newest = [...rows].sort((x, y) => y.createdAt.localeCompare(x.createdAt));
    const brief =
      newest.find((r) => r.status === "complete") ?? newest.find((r) => r.status === "stopped" && r.content) ?? newest[0];
    const newer = newest.filter((r) => r.createdAt > brief.createdAt);
    out.push({
      week,
      brief,
      refreshing: newer.some((r) => r.status === "generating"),
      lastFailed: newer.find((r) => r.status === "error") ?? null,
    });
  }
  return out.sort((x, y) => y.week.localeCompare(x.week));
}

const OPEN_KEY = "ask.briefs.open";

/** Open / closed per week, remembered in this browser only; closing never deletes anything. */
function useOpenWeeks(): [Record<string, boolean>, (week: string, open: boolean) => void] {
  const [open, setOpenState] = React.useState<Record<string, boolean>>({});
  React.useEffect(() => {
    try {
      const raw = window.localStorage.getItem(OPEN_KEY);
      if (raw) setOpenState(JSON.parse(raw) as Record<string, boolean>);
    } catch {
      // Private window or blocked storage: fall back to the defaults.
    }
  }, []);
  const set = React.useCallback((week: string, value: boolean) => {
    setOpenState((prev) => {
      const next = { ...prev, [week]: value };
      try {
        window.localStorage.setItem(OPEN_KEY, JSON.stringify(next));
      } catch {
        // Not remembered, but the card still opens and closes.
      }
      return next;
    });
  }, []);
  return [open, set];
}

function BriefCard({
  card,
  open,
  onOpenChange,
  progress,
}: {
  card: WeekCard;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Set while this browser is refreshing the week: the live progress line. */
  progress: React.ReactNode | null;
}) {
  const toast = useToast();
  const { brief } = card;
  const end = addDays(brief.weekStart, 6);
  const refreshing = Boolean(progress) || card.refreshing;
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
    <Card className={cn("p-4 sm:p-5", refreshing && "border-gold/40")}>
      <div className="flex items-start gap-2">
        <button type="button" className="flex-1 min-w-0 text-left" onClick={() => onOpenChange(!open)} aria-expanded={open}>
          <p className="font-semibold text-text-primary">
            Work week {dayLabel(brief.weekStart)} – {dayLabel(end)}
          </p>
          <p className="text-xs text-text-muted mt-0.5">
            {stamp(brief.createdAt)} · by {brief.createdByName}
            {brief.model ? ` · ${brief.model}` : ""}
          </p>
        </button>
        <div className="flex items-center gap-1.5 shrink-0">
          {refreshing && brief.status !== "generating" && <Badge variant="gold">Refreshing…</Badge>}
          {brief.status === "generating" && <Badge variant="gold">Generating…</Badge>}
          {brief.status === "error" && <Badge variant="danger">Failed</Badge>}
          {brief.status === "stopped" && <Badge variant="warning">Stopped</Badge>}
          {open ? (
            <button
              type="button"
              className="p-1.5 rounded-md text-text-muted hover:text-text-primary hover:bg-surface-hover"
              onClick={() => onOpenChange(false)}
              aria-label={`Close the brief for work week ${dayLabel(brief.weekStart)}`}
              title="Close (it stays saved)"
            >
              <CloseIcon size={16} />
            </button>
          ) : (
            <button type="button" className="px-2 py-1 rounded-md text-sm text-text-muted hover:text-text-primary hover:bg-surface-hover" onClick={() => onOpenChange(true)}>
              Show
            </button>
          )}
        </div>
      </div>
      {open && (
        <div className="mt-4 flex flex-col gap-3">
          {progress && <div className="rounded-md bg-gold/5 border border-gold/30 px-3 py-2">{progress}</div>}
          {!progress && card.refreshing && <p className="text-xs text-gold">Another admin is refreshing this brief. It will replace this one when it&apos;s done.</p>}
          {card.lastFailed && !refreshing && (
            <p className="text-xs text-warning break-words">
              The last refresh ({stamp(card.lastFailed.createdAt)}) failed{card.lastFailed.error ? `: ${card.lastFailed.error}` : ""}. This is the previous brief.
            </p>
          )}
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
  briefWeek,
  loadError,
  providerLabel,
  quickQuestions,
}: {
  initialBriefs: BriefSummary[];
  /** Monday of the last completed work week: the week "this week's brief" covers. */
  briefWeek: string;
  loadError: string | null;
  providerLabel: string | null;
  quickQuestions: QuickQuestion[];
}) {
  const toast = useToast();
  const [briefs, setBriefs] = React.useState(initialBriefs);
  const [chatOpen, setChatOpen] = React.useState(false);
  const [live, setLive] = React.useState<LiveBrief | null>(null);
  const abortRef = React.useRef<AbortController | null>(null);
  const [openWeeks, setOpenWeek] = useOpenWeeks();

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

  const cards = weekCards(briefs);
  const current = cards.find((c) => c.week === briefWeek);
  // A week whose only row is still generating or failed has nothing to refresh yet.
  const hasBrief = Boolean(current && current.brief.status !== "generating" && current.brief.status !== "error");
  const busyElsewhere = !live && briefs.some((b) => b.weekStart === briefWeek && b.status === "generating");
  // While this browser refreshes a week that already has a brief, that card shows the progress in place.
  const refreshInPlace = Boolean(live && hasBrief);
  const visible = cards.filter((c) => !(live && c.week === briefWeek && !hasBrief));

  const liveLine = live ? (
    <>
      {live.text ? (
        <Markdown text={live.text} />
      ) : Object.keys(live.running).length ? (
        <p className="text-sm text-gold animate-pulse">{Object.keys(live.running).map((k) => `${k}…`).join(" · ")}</p>
      ) : (
        <p className="text-sm text-text-muted animate-pulse">{live.tools.length ? (providerLabel ? "Figures collected. Writing the headline…" : "Figures collected. Saving the brief…") : "Gathering the week's figures…"}</p>
      )}
      {live.error && <p className="text-sm text-danger mt-2 break-words">{live.error}</p>}
    </>
  ) : null;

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
          <p className="text-xs text-text-muted">One brief per work week, for the last completed week: what came in, what went out, what&apos;s left, and what to watch. Every figure is computed by code; the AI only words the headline and insights. Shared by every admin; closing a brief only hides it in this browser.</p>
        </div>
        {live ? (
          <Button variant="danger" iconLeft={<StopIcon size={16} />} onClick={() => abortRef.current?.abort()}>
            Stop
          </Button>
        ) : (
          <Button
            variant="secondary"
            iconLeft={hasBrief ? <RefreshIcon size={16} /> : undefined}
            onClick={generate}
            disabled={busyElsewhere}
            title={busyElsewhere ? "Another admin is building this week's brief" : providerLabel ? undefined : "No AI provider is active, so the brief will use code's own wording"}
          >
            {hasBrief ? "Refresh this week's brief" : "Generate this week's brief"}
          </Button>
        )}
      </div>

      {loadError && <p className="text-sm text-danger bg-danger/10 border border-danger/30 rounded-lg px-3 py-2 break-words">{loadError}</p>}

      {live && !refreshInPlace && (
        <Card className="p-4 sm:p-5 border-gold/40">
          <div className="flex flex-wrap items-center gap-2 mb-3">
            <Badge variant="gold">Generating…</Badge>
            {live.tools.length > 0 && <span className="text-[11px] text-text-muted">used: {toolSummary(live.tools)}</span>}
          </div>
          {liveLine}
        </Card>
      )}

      {!visible.length && !live && !loadError && <p className="text-sm text-text-muted">No briefs yet.</p>}
      {visible.map((c, i) => {
        const inPlace = refreshInPlace && c.week === briefWeek;
        return (
          <BriefCard
            key={c.week}
            card={c}
            // The newest week starts open, older weeks closed; a refresh in progress always shows.
            open={inPlace || (openWeeks[c.week] ?? i === 0)}
            onOpenChange={(o) => setOpenWeek(c.week, o)}
            progress={inPlace ? liveLine : null}
          />
        );
      })}

      <ChatPanel open={chatOpen} onClose={() => setChatOpen(false)} providerLabel={providerLabel} quickQuestions={quickQuestions} />
    </div>
  );
}
