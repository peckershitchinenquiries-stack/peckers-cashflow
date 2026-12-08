// Browser side of the Ask routes: a JSON error response, or a stream of
// newline-delimited JSON events. Mirrors AskStreamEvent in lib/analyst/ask/run.ts.
import type { ToolUse } from "@/lib/ai/agent";

export type StreamEvent =
  | { type: "meta"; provider: string | null; model: string | null; conversationId?: string; messageId?: string; briefId?: string }
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; status: "running" | "done" | "error"; cached?: boolean; label?: string }
  | {
      type: "done";
      status: "complete" | "stopped" | "error";
      error: string | null;
      content: string;
      model: string;
      costUsd: number | null;
      rounds: number;
      toolsUsed: ToolUse[];
    }
  | { type: "error"; message: string };

export class AskHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** POSTs and calls onEvent per streamed event. Throws AskHttpError for a refused request. */
export async function postAskStream(url: string, body: unknown, signal: AbortSignal, onEvent: (e: StreamEvent) => void): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
    signal,
  });
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok || !type.includes("ndjson")) {
    let message = `Request failed (${res.status}).`;
    if (type.includes("json")) {
      const j = (await res.json().catch(() => null)) as { error?: string } | null;
      if (j?.error) message = j.error;
    } else if (res.status === 401 || res.redirected) {
      message = "Your session has expired. Reload the page and sign in again.";
    }
    throw new AskHttpError(message, res.status);
  }
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        onEvent(JSON.parse(line) as StreamEvent);
      } catch {
        // a malformed line is skipped rather than ending the answer
      }
    }
  }
}

const SHORT: Record<string, string> = { run_readonly_query: "SQL", describe_analyst_views: "views" };

/** "get_sales, SQL ×2" — the per-answer disclosure line. */
export function toolSummary(names: string[]): string {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(SHORT[n] ?? n, (counts.get(SHORT[n] ?? n) ?? 0) + 1);
  return [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(", ");
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException ? err.name === "AbortError" : err instanceof Error && err.name === "AbortError";
}
