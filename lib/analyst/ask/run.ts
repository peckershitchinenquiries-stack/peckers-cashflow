import "server-only";
import { getSessionUser } from "@/lib/supabase-server";
import { runAgent, type AgentEvent, type AgentLimits, type AgentOutcome, type ToolUse } from "@/lib/ai/agent";
import { ProviderError, PROVIDER_LABEL } from "@/lib/ai/errors";
import { estimateCostUsd } from "@/lib/ai/pricing";
import type { HistoryMessage, ProviderId, Usage } from "@/lib/ai/types";
import type { Asker } from "./chats";
import { getAskSettings, getProviderCredentials, type AskSettings } from "./config";
import { analystAgentTools, viewCatalogue } from "./tools";
import { systemStable, systemVolatile } from "./prompts";
import { checkLimits, logUsage } from "./usage";
import { unsupportedFigures, unsupportedNote } from "./figure-check";

// About 4k output per call (thinking included) keeps chat answers short and fast.
export const CHAT_LIMITS: AgentLimits = { maxRounds: 8, maxTokensPerCall: 4_096, maxTokensPerAnswer: 16_000 };
/** Stop the model comfortably inside the route's maxDuration (300 s) so the answer is still saved. */
const RUN_DEADLINE_MS = 270_000;

export type AskStreamEvent =
  | { type: "meta"; provider: ProviderId | null; model: string | null; conversationId?: string; messageId?: string; briefId?: string }
  | AgentEvent
  | {
      type: "done";
      status: "complete" | "stopped" | "error";
      error: string | null;
      content: string;
      model: string;
      usage: Usage;
      costUsd: number | null;
      rounds: number;
      toolsUsed: ToolUse[];
    }
  | { type: "error"; message: string };

/** The signed-in admin, or null. Same rule as every admin action: not on a temporary password. */
export async function currentAdmin(): Promise<Asker | null> {
  const me = await getSessionUser();
  if (me?.allowed?.role !== "admin" || me.allowed.must_change_password === true) return null;
  return { email: me.email ?? me.allowed.email ?? "admin", name: me.allowed.name ?? null };
}

export function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

export type Ready = { settings: AskSettings; provider: ProviderId; apiKey: string; model: string };

/** A ready model, or why one can't be used (with the HTTP status a chat would refuse with). */
export async function prepareModel(admin: Asker, kind: "chat" | "brief"): Promise<Ready | { status: number; reason: string }> {
  const settings = await getAskSettings();
  const provider = settings.activeProvider;
  if (!provider) return { status: 400, reason: "No AI provider is active. Choose one in Settings → AI provider." };
  const creds = await getProviderCredentials(provider);
  if (!creds) return { status: 400, reason: `No API key is set for ${PROVIDER_LABEL[provider]}. Add one in Settings → AI provider.` };
  const refusal = await checkLimits(admin.email, settings, kind);
  if (refusal) return { status: 429, reason: refusal };
  return { settings, provider, apiKey: creds.apiKey, model: creds.model };
}

/** Everything that must be true before a model call, as a plain refusal when it isn't. */
export async function prepareRun(admin: Asker, kind: "chat" | "brief"): Promise<Ready | Response> {
  const ready = await prepareModel(admin, kind);
  return "reason" in ready ? jsonError(ready.status, ready.reason) : ready;
}

/** Streams newline-delimited JSON. The browser closing the request aborts the run. */
export function ndjsonResponse(run: (emit: (e: AskStreamEvent) => void, signal: AbortSignal) => Promise<void>): Response {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), RUN_DEADLINE_MS);
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      const emit = (e: AskStreamEvent) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(`${JSON.stringify(e)}\n`));
        } catch {
          closed = true;
        }
      };
      run(emit, ac.signal)
        .catch((err: unknown) => emit({ type: "error", message: err instanceof Error ? err.message : String(err) }))
        .finally(() => {
          clearTimeout(timer);
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // already closed by the client
          }
        });
    },
    cancel() {
      closed = true;
      ac.abort();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
  });
}

export type Finished = {
  status: "complete" | "stopped" | "error";
  content: string;
  error: string | null;
};

/** Turns an agent outcome into what is saved and shown: status, text and a plain error. */
export function settle(outcome: AgentOutcome, deadlineHit: boolean): Finished {
  let content = outcome.text.trim();
  let status: Finished["status"] = "complete";
  let error: string | null = null;
  if (outcome.stop === "stopped") {
    status = "stopped";
    if (deadlineHit) error = "The answer took longer than 4½ minutes and was stopped. Try a narrower question.";
  } else if (outcome.error) {
    status = "error";
    error = outcome.error instanceof ProviderError ? outcome.error.message : `Something went wrong: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`;
  } else if (outcome.stop === "refusal") {
    status = "error";
    error = "The model declined to answer this. Try rephrasing the question.";
  } else if (outcome.stop === "max_tokens" || outcome.stop === "token_cap") {
    content += "\n\n_(The answer was cut short at the token limit.)_";
  } else if (outcome.stop === "round_cap") {
    content += "\n\n_(Stopped after the maximum number of data look-ups; some figures may be missing.)_";
  } else if (!content) {
    status = "error";
    error = "The model returned no answer.";
  }
  return { status, content, error };
}

export type RunParams = {
  ready: Ready;
  admin: Asker;
  history: HistoryMessage[];
  limits: AgentLimits;
  signal: AbortSignal;
  emit: (e: AskStreamEvent) => void;
};

/** Runs the agent with the analyst tools and the standard system prompt. */
export async function runAnalyst(p: RunParams): Promise<{ outcome: AgentOutcome; finished: Finished; latencyMs: number }> {
  const started = Date.now();
  const volatile = systemVolatile();
  // What the model was shown this turn: the only place an answer's figures may come from.
  const seen: string[] = [];
  const tools = analystAgentTools().map((t) => ({
    ...t,
    run: async (input: Record<string, unknown>, signal: AbortSignal) => {
      const out = await t.run(input, signal);
      if (!out.isError) seen.push(out.content);
      return out;
    },
  }));
  const outcome = await runAgent({
    provider: p.ready.provider,
    apiKey: p.ready.apiKey,
    model: p.ready.model,
    systemStable: systemStable(p.ready.settings.businessBrief, await viewCatalogue()),
    systemVolatile: volatile,
    history: p.history,
    tools,
    limits: p.limits,
    effort: "low",
    signal: p.signal,
    onEvent: p.emit,
  });
  const latencyMs = Date.now() - started;
  const deadlineHit = p.signal.aborted && latencyMs >= RUN_DEADLINE_MS - 1000;
  const finished = settle(outcome, deadlineHit);
  if (finished.status === "complete") {
    const sources = [...seen, ...p.history.map((m) => m.text), volatile, p.ready.settings.businessBrief ?? ""];
    const bad = unsupportedFigures(outcome.text, sources);
    if (bad.length) finished.content += `\n\n${unsupportedNote(bad)}`;
  }
  return { outcome, finished, latencyMs };
}

export async function recordRun(
  kind: "chat" | "brief",
  p: { ready: Ready; admin: Asker; outcome: AgentOutcome; finished: Finished; latencyMs: number; conversationId?: string; messageId?: string; briefId?: string },
): Promise<number | null> {
  // Priced and logged by the configured id: providers report dated snapshot
  // names (gpt-…-2026-…, gemini-…-001) that the price table doesn't list.
  const model = p.ready.model;
  await logUsage({
    adminEmail: p.admin.email,
    kind,
    conversationId: p.conversationId,
    messageId: p.messageId,
    briefId: p.briefId,
    provider: p.ready.provider,
    model,
    usage: p.outcome.usage,
    toolsUsed: p.outcome.toolsUsed,
    rounds: p.outcome.rounds,
    latencyMs: p.latencyMs,
    status: p.finished.status,
    error: p.finished.error,
  }).catch(() => undefined);
  return estimateCostUsd(model, p.outcome.usage);
}
