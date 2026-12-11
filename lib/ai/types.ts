// Shapes for the AI Analyst's model calls. The Claude adapter turns these into
// its wire format and keeps its native transcript privately.

// Only Claude is wired; the id is still stored on usage, message and brief rows.
export type ProviderId = "anthropic";

export type JsonSchema = {
  type: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: string[];
  pattern?: string;
  additionalProperties?: boolean;
  items?: JsonSchema;
};

export type ToolSpec = { name: string; description: string; parameters: JsonSchema };

/** One finished turn of a stored conversation. Only text crosses turns. */
export type HistoryMessage = { role: "user" | "assistant"; text: string };

export type ToolCall = { id: string; name: string; input: Record<string, unknown>; inputError?: string };
export type ToolResult = { id: string; name: string; content: string; isError: boolean };

export type Usage = {
  /** Input tokens billed at the full rate (cached ones excluded). */
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  /** Includes reasoning / thinking tokens, which every provider bills as output. */
  outputTokens: number;
};

export const ZERO_USAGE: Usage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

export type StopKind = "end" | "tool_use" | "max_tokens" | "refusal" | "other";

export type StepResult = {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage;
  stop: StopKind;
  /** The model that actually answered, when the provider says (e.g. after a fallback). */
  servedModel?: string;
};

export type StepOptions = {
  allowTools: boolean;
  maxTokens: number;
  signal: AbortSignal;
  onText: (delta: string) => void;
};

export type Effort = "low" | "medium";

export type SessionInput = {
  apiKey: string;
  model: string;
  /** Identical on every call: rules, business brief. Goes first so it caches. */
  systemStable: string;
  /** Changes daily (today's date and the week it falls in). Goes after the stable part. */
  systemVolatile: string;
  history: HistoryMessage[];
  tools: ToolSpec[];
  effort: Effort;
};

/** One answer's worth of calls. Holds the native transcript so it is replayed verbatim. */
export interface ProviderSession {
  step(opts: StepOptions): Promise<StepResult>;
  addToolResults(results: ToolResult[]): void;
}

export interface ProviderAdapter {
  id: ProviderId;
  start(input: SessionInput): ProviderSession;
}

/** Merges same-role neighbours and drops a leading assistant turn: the API wants user first. */
export function normaliseHistory(history: HistoryMessage[]): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  for (const m of history) {
    const text = m.text.trim();
    if (!text) continue;
    if (!out.length && m.role === "assistant") continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.text = `${last.text}\n\n${text}`;
    else out.push({ role: m.role, text });
  }
  return out;
}
