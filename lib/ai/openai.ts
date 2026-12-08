import "server-only";
import { errorFromResponse, networkError, ProviderError, isAbort, withRetry } from "./errors";
import { parseJson, readSse } from "./sse";
import {
  normaliseHistory,
  type ProviderAdapter,
  type ProviderSession,
  type SessionInput,
  type StepOptions,
  type StepResult,
  type ToolCall,
  type ToolResult,
  type Usage,
  ZERO_USAGE,
} from "./types";

const URL_RESPONSES = "https://api.openai.com/v1/responses";

type Item = Record<string, unknown> & { type?: string };

// Reasoning settings exist on reasoning models only; a plain chat model 400s on them.
function isReasoningModel(model: string): boolean {
  return /^(gpt-[5-9]|o\d)/.test(model);
}

type OpenAiResponse = {
  model?: string;
  status?: string;
  output?: Item[];
  usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } };
  incomplete_details?: { reason?: string } | null;
  error?: { message?: string; code?: string } | null;
};

function usageOf(r: OpenAiResponse): Usage {
  const u = r.usage;
  if (!u) return { ...ZERO_USAGE };
  const cached = u.input_tokens_details?.cached_tokens ?? 0;
  return {
    inputTokens: Math.max(0, (u.input_tokens ?? 0) - cached),
    cachedInputTokens: cached,
    cacheWriteTokens: 0,
    outputTokens: u.output_tokens ?? 0,
  };
}

class OpenAiSession implements ProviderSession {
  private items: Item[];

  constructor(private readonly input: SessionInput) {
    this.items = normaliseHistory(input.history).map((m) => ({ role: m.role, content: m.text }));
  }

  private body(opts: StepOptions): Record<string, unknown> {
    const { input } = this;
    const tools = input.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters, strict: false }));
    return {
      model: input.model,
      // Stable rules first, the dated line last: OpenAI caches the longest
      // matching prefix automatically.
      instructions: [input.systemStable, input.systemVolatile].filter(Boolean).join("\n\n"),
      input: this.items,
      // Independent look-ups come back in one round instead of one per round.
      ...(tools.length ? { tools, tool_choice: opts.allowTools ? "auto" : "none", parallel_tool_calls: true } : {}),
      stream: true,
      // Nothing is kept on OpenAI's side; reasoning travels back encrypted.
      store: false,
      include: ["reasoning.encrypted_content"],
      max_output_tokens: opts.maxTokens,
      prompt_cache_key: "peckers-analyst",
      ...(isReasoningModel(input.model) ? { reasoning: { effort: input.effort } } : {}),
    };
  }

  async step(opts: StepOptions): Promise<StepResult> {
    let res: Response;
    try {
      const body = JSON.stringify(this.body(opts));
      res = await withRetry(
        () => fetch(URL_RESPONSES, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${this.input.apiKey}` },
          body,
          signal: opts.signal,
          cache: "no-store",
        }),
        opts.signal,
      );
    } catch (err) {
      if (isAbort(err)) throw err;
      throw networkError("openai", err);
    }
    if (!res.ok) throw await errorFromResponse("openai", res);

    let final: OpenAiResponse | null = null;
    let text = "";
    for await (const ev of readSse(res)) {
      const d = parseJson<Record<string, unknown> & { type?: string }>(ev.data);
      if (!d) continue;
      const type = d.type ?? ev.event;
      if (type === "response.output_text.delta" && typeof d.delta === "string") {
        text += d.delta;
        opts.onText(d.delta);
      } else if (type === "response.completed" || type === "response.incomplete") {
        final = (d.response as OpenAiResponse) ?? null;
      } else if (type === "response.failed") {
        const r = d.response as OpenAiResponse | undefined;
        throw new ProviderError("openai", "other", `OpenAI stopped with an error: ${r?.error?.message ?? "unknown"}`);
      } else if (type === "error") {
        const e = (d.error as { message?: string; code?: string } | undefined) ?? (d as { message?: string; code?: string });
        const kind = e.code === "rate_limit_exceeded" ? "rate_limit" : "other";
        throw new ProviderError("openai", kind, `OpenAI stopped with an error: ${e.message ?? e.code ?? "unknown"}`);
      }
    }
    if (!final) throw new ProviderError("openai", "other", "OpenAI's stream ended without a final response.");

    const output = final.output ?? [];
    const toolCalls: ToolCall[] = [];
    for (const item of output) {
      if (item.type !== "function_call") continue;
      const parsed = parseJson<Record<string, unknown>>(String(item.arguments ?? "{}"));
      toolCalls.push({
        id: String(item.call_id),
        name: String(item.name),
        input: parsed ?? {},
        inputError: parsed ? undefined : "The tool input was not valid JSON.",
      });
    }
    // Reasoning items must precede their function calls when replayed, so the
    // whole output goes back in its original order.
    this.items.push(...output);

    const incomplete = final.status === "incomplete";
    const reason = final.incomplete_details?.reason;
    const stop = toolCalls.length
      ? "tool_use"
      : incomplete
        ? reason === "max_output_tokens"
          ? "max_tokens"
          : reason === "content_filter"
            ? "refusal"
            : "other"
        : "end";
    return { text, toolCalls, usage: usageOf(final), stop, servedModel: final.model };
  }

  addToolResults(results: ToolResult[]): void {
    for (const r of results) this.items.push({ type: "function_call_output", call_id: r.id, output: r.content });
  }
}

export const openAiAdapter: ProviderAdapter = {
  id: "openai",
  start: (input) => new OpenAiSession(input),
};
