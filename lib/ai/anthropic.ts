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
  type StopKind,
  type ToolCall,
  type ToolResult,
  ZERO_USAGE,
} from "./types";

const URL_MESSAGES = "https://api.anthropic.com/v1/messages";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

type Block = Record<string, unknown> & { type: string };
type Message = { role: "user" | "assistant"; content: string | Block[] };

// Effort exists on 4.6+ models only; sending it to an older id is a 400.
function supportsEffort(model: string): boolean {
  return /^claude-(fable|mythos|opus|sonnet|haiku)-5/.test(model) || /^claude-opus-4-[5-8]/.test(model) || /^claude-sonnet-4-6/.test(model);
}

// Server-side refusal fallback: Opus / Sonnet 5.5 and Fable only. Haiku 5.5 has none.
function supportsFallback(model: string): boolean {
  return /^claude-(opus|sonnet)-5-5/.test(model) || /^claude-fable-/.test(model);
}

function stopKind(reason: string | null): StopKind {
  if (reason === "end_turn" || reason === "stop_sequence") return "end";
  if (reason === "tool_use") return "tool_use";
  if (reason === "max_tokens") return "max_tokens";
  if (reason === "refusal") return "refusal";
  return "other";
}

class AnthropicSession implements ProviderSession {
  private messages: Message[];
  private useFallback: boolean;

  constructor(private readonly input: SessionInput) {
    this.messages = normaliseHistory(input.history).map((m) => ({ role: m.role, content: m.text }));
    this.useFallback = supportsFallback(input.model);
  }

  private body(opts: StepOptions): Record<string, unknown> {
    const { input } = this;
    const tools = input.tools.map((t, i) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      ...(i === input.tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
    }));
    return {
      model: input.model,
      max_tokens: opts.maxTokens,
      stream: true,
      // Tools + the stable system block are cached explicitly; the top-level
      // marker caches the growing message tail between tool rounds and turns.
      cache_control: { type: "ephemeral" },
      system: [
        { type: "text", text: input.systemStable, cache_control: { type: "ephemeral" } },
        ...(input.systemVolatile ? [{ type: "text", text: input.systemVolatile }] : []),
      ],
      // Parallel tool use is Claude's default; stated so it can't be lost by accident.
      ...(tools.length ? { tools, tool_choice: opts.allowTools ? { type: "auto", disable_parallel_tool_use: false } : { type: "none" } } : {}),
      ...(supportsEffort(input.model) ? { output_config: { effort: input.effort } } : {}),
      ...(this.useFallback ? { fallbacks: "default" } : {}),
      messages: this.messages,
    };
  }

  private async send(opts: StepOptions): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-api-key": this.input.apiKey,
      "anthropic-version": "2023-06-01",
    };
    if (this.useFallback) headers["anthropic-beta"] = FALLBACK_BETA;
    try {
      const body = JSON.stringify(this.body(opts));
      return await withRetry(() => fetch(URL_MESSAGES, { method: "POST", headers, body, signal: opts.signal, cache: "no-store" }), opts.signal);
    } catch (err) {
      if (isAbort(err)) throw err;
      throw networkError("anthropic", err);
    }
  }

  async step(opts: StepOptions): Promise<StepResult> {
    let res = await this.send(opts);
    // The refusal fallback is a beta: an account or model that rejects it
    // still gets an answer, just without the fallback.
    if (res.status === 400 && this.useFallback) {
      const err = await errorFromResponse("anthropic", res);
      if (!/fallback/i.test(err.message)) throw err;
      this.useFallback = false;
      res = await this.send(opts);
    }
    if (!res.ok) throw await errorFromResponse("anthropic", res);

    const blocks: Block[] = [];
    const jsonBuf: Record<number, string> = {};
    const usage = { ...ZERO_USAGE };
    let stopReason: string | null = null;
    let servedModel: string | undefined;
    let text = "";

    for await (const ev of readSse(res)) {
      const d = parseJson<Record<string, any>>(ev.data);
      if (!d) continue;
      switch (d.type) {
        case "message_start": {
          const u = d.message?.usage ?? {};
          usage.inputTokens = u.input_tokens ?? 0;
          usage.cachedInputTokens = u.cache_read_input_tokens ?? 0;
          usage.cacheWriteTokens = u.cache_creation_input_tokens ?? 0;
          usage.outputTokens = u.output_tokens ?? 0;
          servedModel = d.message?.model;
          break;
        }
        case "content_block_start": {
          const b = { ...(d.content_block as Block) };
          if (b.type === "tool_use") jsonBuf[d.index] = "";
          blocks[d.index] = b;
          if (b.type === "text" && typeof b.text === "string" && b.text) {
            text += b.text;
            opts.onText(b.text);
          }
          break;
        }
        case "content_block_delta": {
          const b = blocks[d.index];
          const delta = d.delta ?? {};
          if (!b) break;
          if (delta.type === "text_delta") {
            b.text = String(b.text ?? "") + delta.text;
            text += delta.text;
            opts.onText(delta.text);
          } else if (delta.type === "input_json_delta") {
            jsonBuf[d.index] = (jsonBuf[d.index] ?? "") + delta.partial_json;
          } else if (delta.type === "thinking_delta") {
            b.thinking = String(b.thinking ?? "") + delta.thinking;
          } else if (delta.type === "signature_delta") {
            b.signature = String(b.signature ?? "") + delta.signature;
          }
          break;
        }
        case "content_block_stop": {
          const b = blocks[d.index];
          if (b?.type === "tool_use") {
            const raw = jsonBuf[d.index] || "{}";
            const parsed = parseJson<Record<string, unknown>>(raw);
            b.input = parsed ?? {};
            if (!parsed) b._inputError = "The tool input was not valid JSON.";
          }
          break;
        }
        case "message_delta": {
          stopReason = d.delta?.stop_reason ?? stopReason;
          const u = d.usage ?? {};
          if (typeof u.output_tokens === "number") usage.outputTokens = u.output_tokens;
          if (typeof u.input_tokens === "number") usage.inputTokens = u.input_tokens;
          if (typeof u.cache_read_input_tokens === "number") usage.cachedInputTokens = u.cache_read_input_tokens;
          if (typeof u.cache_creation_input_tokens === "number") usage.cacheWriteTokens = u.cache_creation_input_tokens;
          if (typeof d.message?.model === "string") servedModel = d.message.model;
          break;
        }
        case "error": {
          const e = d.error ?? {};
          const kind = e.type === "overloaded_error" ? "overloaded" : e.type === "rate_limit_error" ? "rate_limit" : "other";
          throw new ProviderError("anthropic", kind, `Claude stopped with an error: ${e.message ?? e.type ?? "unknown"}`);
        }
      }
    }

    const toolCalls: ToolCall[] = [];
    const content: Block[] = [];
    for (const b of blocks) {
      if (!b) continue;
      // An empty text block is rejected on replay.
      if (b.type === "text" && !String(b.text ?? "")) continue;
      if (b.type === "tool_use") {
        toolCalls.push({
          id: String(b.id),
          name: String(b.name),
          input: (b.input as Record<string, unknown>) ?? {},
          inputError: b._inputError as string | undefined,
        });
        delete b._inputError;
      }
      content.push(b);
    }
    // Thinking and fallback blocks go back exactly as received: the next
    // round's request must carry this turn unchanged.
    if (content.length) this.messages.push({ role: "assistant", content });

    return { text, toolCalls, usage, stop: stopKind(stopReason), servedModel };
  }

  addToolResults(results: ToolResult[]): void {
    this.messages.push({
      role: "user",
      content: results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: r.content, is_error: r.isError })),
    });
  }
}

export const anthropicAdapter: ProviderAdapter = {
  id: "anthropic",
  start: (input) => new AnthropicSession(input),
};
