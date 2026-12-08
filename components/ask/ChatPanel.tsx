"use client";

import * as React from "react";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { ChatIcon, CloseIcon, CopyIcon, GridIcon, InfoIcon, ListIcon, PlusIcon, RefreshIcon, SendIcon, StopIcon } from "@/components/ui/icons";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/utils";
import { getConversationAction, listConversationsAction, runQuickAnswerAction } from "@/app/actions/analyst-ask";
import type { ChatMessage, ConversationSummary } from "@/lib/analyst/ask/chats";
import type { ToolUse } from "@/lib/ai/agent";
import { Markdown } from "./Markdown";
import { isAbortError, postAskStream, toolSummary } from "./stream";

type LiveTool = { name: string; status: "running" | "done" | "error"; cached?: boolean; label?: string };

export type QuickQuestion = { id: string; label: string };

const HISTORY_KEY = "ask.historyOpen";

function QuickButtons({ items, onPick, disabled, busyId }: { items: QuickQuestion[]; onPick: (q: QuickQuestion) => void; disabled: boolean; busyId: string | null }) {
  return (
    <div className="flex flex-wrap gap-2">
      {items.map((q) => (
        <button
          key={q.id}
          type="button"
          disabled={disabled}
          onClick={() => onPick(q)}
          className={cn(
            "rounded-full border border-border bg-surface px-3 py-1.5 text-xs sm:text-sm text-text-primary hover:border-gold/60 hover:bg-gold/10 disabled:opacity-50",
            busyId === q.id && "border-gold/60 bg-gold/10 animate-pulse",
          )}
        >
          {q.label}
        </button>
      ))}
    </div>
  );
}

/** "Fetching sales…", or "Fetching sales…, Checking attendance…" while several run at once. */
function LiveProgress({ tools }: { tools: LiveTool[] }) {
  if (!tools.length) return null;
  const running = tools.filter((t) => t.status === "running");
  const finished = tools.filter((t) => t.status !== "running");
  return (
    <div className="flex flex-col gap-1.5">
      {running.length > 0 && (
        <p className="text-sm text-gold animate-pulse">{running.map((t) => `${t.label ?? `Running ${t.name}`}…`).join(" · ")}</p>
      )}
      {finished.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {finished.map((t, i) => (
            <Badge key={i} variant={t.status === "error" ? "danger" : "neutral"}>
              {t.label ?? toolSummary([t.name])}
              {t.status === "error" ? " — failed" : t.cached ? " (cached)" : " ✓"}
            </Badge>
          ))}
        </div>
      )}
    </div>
  );
}

type Live = {
  question: string | null;
  text: string;
  tools: LiveTool[];
  error: string | null;
};

function when(iso: string): string {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return d.toLocaleString("en-GB", {
    timeZone: "Europe/London",
    ...(sameDay ? {} : { day: "numeric", month: "short" }),
    hour: "2-digit",
    minute: "2-digit",
  });
}

function ToolDisclosure({ tools }: { tools: ToolUse[] }) {
  if (!tools.length) return null;
  return (
    <details className="text-xs text-text-muted group">
      <summary className="cursor-pointer select-none list-none inline-flex items-center gap-1 hover:text-text-subtle">
        <span className="group-open:rotate-90 transition-transform">›</span>
        used: {toolSummary(tools.map((t) => t.name))}
      </summary>
      <ul className="mt-2 space-y-1.5 pl-3 border-l border-border">
        {tools.map((t, i) => (
          <li key={i} className="break-words">
            <span className={cn("font-mono", t.ok ? "text-text-subtle" : "text-danger")}>{t.name}</span>{" "}
            <span>
              {t.ok ? "" : "failed · "}
              {t.cached ? "cached" : `${(t.ms / 1000).toFixed(1)}s`}
            </span>
            {typeof t.input?.sql === "string" ? (
              <pre className="mt-1 whitespace-pre-wrap font-mono text-[11px] bg-surface-hover rounded p-2">{t.input.sql}</pre>
            ) : Object.keys(t.input ?? {}).length ? (
              <span className="font-mono"> {JSON.stringify(t.input)}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  );
}

function AnswerActions({ text, onRetry, retrying }: { text: string; onRetry?: () => void; retrying?: boolean }) {
  const toast = useToast();
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Answer copied");
    } catch {
      toast.error("Couldn't copy — select the text and copy it manually");
    }
  }
  return (
    <div className="flex items-center gap-1">
      {text && (
        <button type="button" onClick={copy} className="p-1.5 rounded-md text-text-muted hover:text-text-primary hover:bg-surface-hover" title="Copy answer" aria-label="Copy answer">
          <CopyIcon size={15} />
        </button>
      )}
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          className="p-1.5 rounded-md text-text-muted hover:text-text-primary hover:bg-surface-hover disabled:opacity-50"
          title="Retry this answer"
          aria-label="Retry this answer"
        >
          <RefreshIcon size={15} />
        </button>
      )}
    </div>
  );
}

function UserBubble({ text, author, at }: { text: string; author?: string; at?: string }) {
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="max-w-[85%] rounded-2xl rounded-br-md bg-gold/15 border border-gold/25 px-4 py-2.5 text-sm text-text-primary whitespace-pre-wrap break-words">
        {text}
      </div>
      {(author || at) && (
        <span className="text-[11px] text-text-muted">
          {author}
          {author && at ? " · " : ""}
          {at ? when(at) : ""}
        </span>
      )}
    </div>
  );
}

function AssistantBlock({
  message,
  canRetry,
  onRetry,
  onExplain,
  busy,
}: {
  message: ChatMessage;
  canRetry: boolean;
  onRetry: () => void;
  onExplain?: () => void;
  busy: boolean;
}) {
  const abandoned = message.status === "streaming";
  if (message.quick) {
    return (
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-3 sm:p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="neutral">Quick answer</Badge>
          <span className="text-[11px] text-text-muted">straight from the data, no AI</span>
        </div>
        <Markdown text={message.content} />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToolDisclosure tools={message.toolsUsed} />
          <div className="flex items-center gap-2">
            {onExplain && (
              <Button size="sm" variant="secondary" iconLeft={<InfoIcon size={14} />} onClick={onExplain} disabled={busy}>
                Explain this
              </Button>
            )}
            <AnswerActions text={message.content} />
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      {message.content && <Markdown text={message.content} />}
      {(message.status === "error" || abandoned) && (
        <p className="text-sm text-danger bg-danger/10 border border-danger/30 rounded-lg px-3 py-2 break-words">
          {abandoned ? "This answer is still being written by another admin, or was interrupted." : message.error ?? "The answer failed."}
        </p>
      )}
      {message.status === "stopped" && (
        <p className="text-xs text-text-muted">{message.error ?? "Stopped before the answer finished."}</p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ToolDisclosure tools={message.toolsUsed} />
        <div className="flex items-center gap-2">
          {message.model && <span className="text-[11px] text-text-muted">{message.model}</span>}
          <AnswerActions text={message.content} onRetry={canRetry ? onRetry : undefined} retrying={busy} />
        </div>
      </div>
    </div>
  );
}

export function ChatPanel({
  open,
  onClose,
  providerLabel,
  quickQuestions,
  compact = false,
}: {
  open: boolean;
  onClose: () => void;
  providerLabel: string | null;
  quickQuestions: QuickQuestion[];
  /** A floating window over the current page (desktop), full screen on phones; history is always a drawer. */
  compact?: boolean;
}) {
  const toast = useToast();
  const [conversations, setConversations] = React.useState<ConversationSummary[]>([]);
  const [listError, setListError] = React.useState<string | null>(null);
  const [activeId, setActiveId] = React.useState<string | null>(null);
  const [messages, setMessages] = React.useState<ChatMessage[]>([]);
  const [loadingConv, setLoadingConv] = React.useState(false);
  const [live, setLive] = React.useState<Live | null>(null);
  const [failure, setFailure] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState("");
  // Phones: the history is a drawer over the chat. Desktop: a column, collapsed unless the admin opened it.
  const [showList, setShowList] = React.useState(false);
  const [desktopList, setDesktopList] = React.useState(false);
  const [showQuick, setShowQuick] = React.useState(false);
  const [quickBusy, setQuickBusy] = React.useState<QuickQuestion | null>(null);
  const abortRef = React.useRef<AbortController | null>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLTextAreaElement>(null);
  const streaming = live !== null || quickBusy !== null;

  const refreshList = React.useCallback(async () => {
    const res = await listConversationsAction();
    if (!res.ok) return setListError(res.error);
    setListError(null);
    setConversations(res.conversations);
  }, []);

  const fetchMessages = React.useCallback(async (id: string): Promise<ChatMessage[] | null> => {
    const res = await getConversationAction(id);
    if (!res.ok) {
      toast.error(res.error);
      return null;
    }
    return res.messages;
  }, [toast]);

  const loadConversation = React.useCallback(async (id: string) => {
    const m = await fetchMessages(id);
    if (m) setMessages(m);
  }, [fetchMessages]);

  React.useEffect(() => {
    if (open) void refreshList();
  }, [open, refreshList]);

  React.useEffect(() => {
    try {
      setDesktopList(window.localStorage.getItem(HISTORY_KEY) === "1");
    } catch {}
  }, []);

  function toggleDesktopList() {
    setDesktopList((v) => {
      try {
        window.localStorage.setItem(HISTORY_KEY, v ? "0" : "1");
      } catch {}
      return !v;
    });
  }

  // Another admin's answer in this shared conversation: follow it until it lands.
  const activeBusy = conversations.find((c) => c.id === activeId)?.busy ?? false;
  React.useEffect(() => {
    if (!open || !activeId || streaming || !activeBusy) return;
    const t = window.setInterval(() => {
      void loadConversation(activeId);
      void refreshList();
    }, 4000);
    return () => window.clearInterval(t);
  }, [open, activeId, streaming, activeBusy, loadConversation, refreshList]);

  React.useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, live?.text, live?.tools.length]);

  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (showList) setShowList(false);
      else if (!streaming) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, streaming, onClose, showList]);

  async function openConversation(id: string) {
    if (streaming) return;
    setShowList(false);
    setActiveId(id);
    setMessages([]);
    setFailure(null);
    setLoadingConv(true);
    await loadConversation(id);
    setLoadingConv(false);
  }

  function newChat() {
    if (streaming) return;
    setActiveId(null);
    setMessages([]);
    setFailure(null);
    setShowList(false);
    setDraft("");
    inputRef.current?.focus();
  }

  async function run(body: { conversationId: string | null; message?: string; retryMessageId?: string; explainMessageId?: string }, question: string | null) {
    const ac = new AbortController();
    abortRef.current = ac;
    let convId = body.conversationId;
    setFailure(null);
    setLive({ question, text: "", tools: [], error: null });
    // Swap the live answer for the saved one in a single render.
    const settleFromServer = async (failed: string | null) => {
      const saved = convId ? await fetchMessages(convId) : null;
      if (saved) setMessages(saved);
      // A refused question (no key, cap, busy) goes back in the box to resend.
      if (failed && question && !body.explainMessageId) setDraft(question);
      setLive(null);
      setFailure(failed);
    };
    try {
      await postAskStream("/api/ask/chat", body, ac.signal, (e) => {
        if (e.type === "meta" && e.conversationId) {
          convId = e.conversationId;
          setActiveId(e.conversationId);
          void refreshList();
        } else if (e.type === "text") {
          setLive((l) => (l ? { ...l, text: l.text + e.delta } : l));
        } else if (e.type === "tool") {
          setLive((l) => {
            if (!l) return l;
            const tools = [...l.tools];
            const i = tools.findIndex((t) => t.name === e.name && t.status === "running");
            if (e.status === "running" || i < 0) tools.push({ name: e.name, status: e.status, cached: e.cached, label: e.label });
            else tools[i] = { name: e.name, status: e.status, cached: e.cached, label: e.label ?? tools[i].label };
            return { ...l, tools };
          });
        } else if (e.type === "error") {
          setLive((l) => (l ? { ...l, error: e.message } : l));
        }
      });
      await settleFromServer(null);
    } catch (err) {
      if (isAbortError(err)) {
        // The server saves the partial answer as "stopped" once it sees the abort.
        await new Promise((r) => window.setTimeout(r, 1500));
        await settleFromServer(null);
      } else {
        await settleFromServer(err instanceof Error ? err.message : String(err));
      }
    } finally {
      abortRef.current = null;
      void refreshList();
    }
  }

  async function send() {
    const q = draft.trim();
    if (!q || streaming) return;
    setDraft("");
    await run({ conversationId: activeId, message: q }, q);
  }

  async function retry(messageId: string) {
    if (streaming || !activeId) return;
    setMessages((m) => m.filter((x) => x.id !== messageId));
    await run({ conversationId: activeId, retryMessageId: messageId }, null);
  }

  async function quick(q: QuickQuestion) {
    if (streaming) return;
    setShowQuick(false);
    setFailure(null);
    setQuickBusy(q);
    try {
      const res = await runQuickAnswerAction(q.id, activeId);
      if (!res.ok) {
        setFailure(res.error);
        return;
      }
      setActiveId(res.conversationId);
      setMessages(res.messages);
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setQuickBusy(null);
      void refreshList();
    }
  }

  async function explain(m: ChatMessage) {
    if (streaming || !activeId) return;
    const label = quickQuestions.find((q) => q.id === m.quick)?.label ?? "quick answer";
    await run({ conversationId: activeId, explainMessageId: m.id }, `Explain: ${label}`);
  }

  function stop() {
    abortRef.current?.abort();
  }

  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  const active = conversations.find((c) => c.id === activeId);

  if (!open) return null;

  return (
    <div className={cn("fixed z-50 flex justify-end", compact ? "inset-0 md:inset-auto md:bottom-6 md:right-6" : "inset-0")}>
      {!compact && <button type="button" aria-label="Close chat" className="absolute inset-0 bg-black/50 hidden md:block" onClick={() => !streaming && onClose()} />}
      <div
        role="dialog"
        aria-modal={!compact}
        aria-label="Ask the AI Analyst"
        className={cn(
          "relative flex w-full h-[100dvh] bg-bg border-border shadow-2xl overflow-hidden",
          compact
            ? "md:w-[min(480px,calc(100vw-3rem))] md:h-[min(720px,calc(100dvh-3rem))] md:rounded-2xl md:border"
            : "md:max-w-[1040px] md:border-l",
        )}
      >
        {showList && (
          <button type="button" aria-label="Close conversations" className={cn("absolute inset-0 z-10 bg-black/50", !compact && "md:hidden")} onClick={() => setShowList(false)} />
        )}
        <aside
          id="ask-history"
          className={cn(
            "shrink-0 border-r border-border bg-surface flex-col",
            showList ? "flex absolute inset-y-0 left-0 z-20 w-[85%] max-w-sm shadow-2xl" : "hidden",
            !compact && (desktopList ? "md:flex md:static md:z-auto md:w-72 md:max-w-none md:shadow-none" : "md:hidden"),
          )}
        >
          <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-border pt-[max(0.75rem,env(safe-area-inset-top))]">
            <span className="text-sm font-semibold text-text-primary">Conversations</span>
            <div className="flex items-center gap-1">
              <Button size="sm" variant="secondary" iconLeft={<PlusIcon size={14} />} onClick={newChat} disabled={streaming}>
                New
              </Button>
              <button type="button" className={cn("p-2 rounded-lg hover:bg-surface-hover", !compact && "md:hidden")} onClick={() => setShowList(false)} aria-label="Close list">
                <CloseIcon size={18} />
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto">
            {listError && <p className="text-xs text-danger p-4 break-words">{listError}</p>}
            {!listError && !conversations.length && <p className="text-xs text-text-muted p-4">No conversations yet.</p>}
            {conversations.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => openConversation(c.id)}
                disabled={streaming}
                className={cn(
                  "w-full text-left px-4 py-3 border-b border-border/60 hover:bg-surface-hover disabled:opacity-60",
                  c.id === activeId && "bg-gold/10",
                )}
              >
                <span className="block text-sm text-text-primary truncate">{c.title}</span>
                <span className="block text-[11px] text-text-muted mt-0.5">
                  {c.createdByName} · {when(c.lastMessageAt)}
                  {c.busy ? " · answering…" : ""}
                </span>
              </button>
            ))}
          </div>
        </aside>

        <section className="flex-1 min-w-0 flex flex-col">
          <header className="flex items-center gap-2 px-3 sm:px-4 py-3 border-b border-border pt-[max(0.75rem,env(safe-area-inset-top))]">
            <button
              type="button"
              className={cn("p-2 rounded-lg hover:bg-surface-hover", !compact && "md:hidden")}
              onClick={() => setShowList(true)}
              aria-label="Show conversations"
              aria-controls="ask-history"
              aria-expanded={showList}
              title="Conversations"
            >
              <ListIcon size={18} />
            </button>
            <button
              type="button"
              className={cn("hidden p-2 rounded-lg hover:bg-surface-hover", !compact && "md:inline-flex", desktopList && "bg-gold/10 text-gold")}
              onClick={toggleDesktopList}
              aria-label={desktopList ? "Hide conversations" : "Show conversations"}
              aria-controls="ask-history"
              aria-expanded={desktopList}
              title={desktopList ? "Hide conversations" : "Show conversations"}
            >
              <ListIcon size={18} />
            </button>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-text-primary truncate">{active?.title ?? (activeId ? "Conversation" : "New chat")}</p>
              {active && <p className="text-[11px] text-text-muted truncate">Started by {active.createdByName} · visible to every admin</p>}
            </div>
            {providerLabel && <Badge variant="neutral" className={cn("hidden", !compact && "sm:inline-flex")}>{providerLabel}</Badge>}
            <Button size="sm" variant="ghost" iconLeft={<PlusIcon size={14} />} onClick={newChat} disabled={streaming} className={cn(desktopList && !compact && "md:hidden")}>
              New
            </Button>
            <button type="button" className="p-2 rounded-lg hover:bg-surface-hover disabled:opacity-50" onClick={onClose} disabled={streaming} aria-label="Close chat">
              <CloseIcon size={18} />
            </button>
          </header>

          <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 sm:px-6 py-5 space-y-6">
            {!messages.length && !live && !quickBusy && !failure && !loadingConv && (
              <div className="h-full flex flex-col items-center justify-center text-center gap-4 text-text-muted px-4">
                <ChatIcon size={32} />
                <p className="text-sm max-w-sm">
                  Ask about sales, labour, cash and the Post Office draw, payouts, attendance or alerts. Every figure comes from the PMS data tools, and every admin can see this chat.
                </p>
                {quickQuestions.length > 0 && (
                  <div className="flex flex-col items-center gap-2 max-w-xl">
                    <p className="text-xs">Quick questions — instant, straight from the data, no AI cost:</p>
                    <div className="flex justify-center">
                      <QuickButtons items={quickQuestions} onPick={quick} disabled={streaming} busyId={null} />
                    </div>
                  </div>
                )}
              </div>
            )}
            {loadingConv && <p className="text-sm text-text-muted">Loading…</p>}

            {messages.map((m) =>
              m.role === "user" ? (
                <UserBubble key={m.id} text={m.content} author={m.authorName} at={m.createdAt} />
              ) : (
                <AssistantBlock
                  key={m.id}
                  message={m}
                  canRetry={!streaming && !m.quick && m.id === lastAssistant?.id && m.status !== "streaming"}
                  onRetry={() => retry(m.id)}
                  onExplain={providerLabel && m.quick ? () => explain(m) : undefined}
                  busy={streaming}
                />
              ),
            )}

            {quickBusy && (
              <>
                <UserBubble text={quickBusy.label} />
                <p className="text-sm text-gold animate-pulse">Looking it up…</p>
              </>
            )}
            {live?.question && <UserBubble text={live.question} />}
            {live && (
              <div className="flex flex-col gap-2">
                <LiveProgress tools={live.tools} />
                {live.text ? (
                  <Markdown text={live.text} />
                ) : !live.tools.some((t) => t.status === "running") ? (
                  <p className="text-sm text-text-muted animate-pulse">{live.tools.length ? "Writing the answer…" : "Thinking…"}</p>
                ) : null}
                {live.error && <p className="text-sm text-danger break-words">{live.error}</p>}
              </div>
            )}
            {failure && (
              <p className="text-sm text-danger bg-danger/10 border border-danger/30 rounded-lg px-3 py-2 break-words">{failure}</p>
            )}
          </div>

          <form
            className="border-t border-border p-3 sm:p-4 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            {showQuick && quickQuestions.length > 0 && (
              <div className="mb-3">
                <QuickButtons items={quickQuestions} onPick={quick} disabled={streaming} busyId={quickBusy?.id ?? null} />
              </div>
            )}
            <div className="flex items-end gap-2">
              {quickQuestions.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => setShowQuick((v) => !v)}
                  aria-label="Quick questions"
                  aria-expanded={showQuick}
                  title="Quick questions"
                  className={cn(showQuick && "bg-gold/10 text-gold")}
                >
                  <GridIcon size={18} />
                </Button>
              )}
              <textarea
                ref={inputRef}
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  e.target.style.height = "auto";
                  e.target.style.height = `${Math.min(e.target.scrollHeight, 180)}px`;
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void send();
                  }
                }}
                rows={1}
                maxLength={4000}
                placeholder={providerLabel ? "Ask a question…" : "Choose an AI provider in Settings first"}
                className="flex-1 min-w-0 resize-none rounded-xl bg-surface border border-border px-3 py-2.5 text-sm max-sm:text-base outline-none focus:border-gold/60 focus:ring-2 focus:ring-gold/30"
              />
              {streaming ? (
                <Button type="button" variant="danger" size="icon" onClick={stop} aria-label="Stop" title="Stop">
                  <StopIcon size={18} />
                </Button>
              ) : (
                <Button type="submit" size="icon" disabled={!draft.trim()} aria-label="Send" title="Send">
                  <SendIcon size={18} />
                </Button>
              )}
            </div>
            <p className={cn("text-[11px] text-text-muted mt-1.5 hidden", !compact && "sm:block")}>Enter to send · Shift+Enter for a new line · the grid button opens quick questions · answers can be wrong; check figures that matter on the source screen</p>
          </form>
        </section>
      </div>
    </div>
  );
}
