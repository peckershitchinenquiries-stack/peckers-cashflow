import "server-only";
import { errorFromResponse, networkError, ProviderError, isAbort, withRetry } from "./errors";
import { parseJson, readSse } from "./sse";
import {
  normaliseHistory,
  type JsonSchema,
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

const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

type Part = Record<string, unknown> & {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
};
type Content = { role: "user" | "model"; parts: Part[] };

// thinkingLevel is a Gemini 3+ setting; older models take a token budget instead.
function supportsThinkingLevel(model: string): boolean {
  return /^gemini-(3|4)/.test(model);
}

// Gemini's `parameters` is an OpenAPI subset: no additionalProperties or pattern.
function toGeminiSchema(s: JsonSchema): JsonSchema {
  const out: JsonSchema = { type: s.type };
  if (s.description) out.description = s.description;
  if (s.enum) out.enum = s.enum;
  if (s.required) out.required = s.required;
  if (s.items) out.items = toGeminiSchema(s.items);
  if (s.properties) {
    out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, toGeminiSchema(v)]));
  }
  return out;
}

function stopKind(reason: string | null, hasCalls: boolean): StopKind {
  if (hasCalls) return "tool_use";
  if (!reason || reason === "STOP") return "end";
  if (reason === "MAX_TOKENS") return "max_tokens";
  if (["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"].includes(reason)) return "refusal";
  return "other";
}

// Consecutive plain text chunks are merged so the replayed turn isn't one part
// per streamed chunk. Parts carrying a signature, a thought flag or a call stay
// whole, because their signature must come back on the same part.
function pushPart(parts: Part[], p: Part): void {
  const last = parts[parts.length - 1];
  const plain = (x: Part) => typeof x.text === "string" && !x.thought && !x.thoughtSignature && Object.keys(x).length === 1;
  if (last && plain(last) && plain(p)) last.text = `${last.text}${p.text}`;
  else parts.push({ ...p });
}

class GeminiSession implements ProviderSession {
  private contents: Content[];

  constructor(private readonly input: SessionInput) {
    this.contents = normaliseHistory(input.history).map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.text }],
    }));
  }

  private body(opts: StepOptions): Record<string, unknown> {
    const { input } = this;
    const decls = input.tools.map((t) => ({ name: t.name, description: t.description, parameters: toGeminiSchema(t.parameters) }));
    return {
      systemInstruction: { parts: [input.systemStable, input.systemVolatile].filter(Boolean).map((text) => ({ text })) },
      contents: this.contents,
      ...(decls.length
        ? { tools: [{ functionDeclarations: decls }], toolConfig: { functionCallingConfig: { mode: opts.allowTools ? "AUTO" : "NONE" } } }
        : {}),
      generationConfig: {
        maxOutputTokens: opts.maxTokens,
        ...(supportsThinkingLevel(input.model) ? { thinkingConfig: { thinkingLevel: input.effort === "low" ? "LOW" : "MEDIUM" } } : {}),
      },
    };
  }

  async step(opts: StepOptions): Promise<StepResult> {
    const url = `${BASE}/${encodeURIComponent(this.input.model)}:streamGenerateContent?alt=sse`;
    let res: Response;
    try {
      const body = JSON.stringify(this.body(opts));
      res = await withRetry(
        () => fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": this.input.apiKey },
          body,
          signal: opts.signal,
          cache: "no-store",
        }),
        opts.signal,
      );
    } catch (err) {
      if (isAbort(err)) throw err;
      throw networkError("gemini", err);
    }
    if (!res.ok) throw await errorFromResponse("gemini", res);

    const parts: Part[] = [];
    const usage = { ...ZERO_USAGE };
    let finish: string | null = null;
    let blocked: string | null = null;
    let servedModel: string | undefined;
    let text = "";

    for await (const ev of readSse(res)) {
      const d = parseJson<Record<string, any>>(ev.data);
      if (!d) continue;
      if (d.error) throw new ProviderError("gemini", "other", `Gemini stopped with an error: ${d.error.message ?? "unknown"}`);
      if (d.promptFeedback?.blockReason) blocked = String(d.promptFeedback.blockReason);
      if (typeof d.modelVersion === "string") servedModel = d.modelVersion;
      const cand = d.candidates?.[0];
      for (const p of (cand?.content?.parts ?? []) as Part[]) {
        if (typeof p.text === "string" && !p.thought && p.text) {
          text += p.text;
          opts.onText(p.text);
        }
        pushPart(parts, p);
      }
      if (cand?.finishReason) finish = String(cand.finishReason);
      const u = d.usageMetadata;
      if (u) {
        const cached = u.cachedContentTokenCount ?? 0;
        usage.inputTokens = Math.max(0, (u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0) - cached);
        usage.cachedInputTokens = cached;
        usage.outputTokens = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
      }
    }

    if (blocked) return { text, toolCalls: [], usage, stop: "refusal", servedModel };

    const toolCalls: ToolCall[] = [];
    parts.forEach((p, i) => {
      if (!p.functionCall) return;
      toolCalls.push({ id: p.functionCall.id ?? `call_${i}`, name: p.functionCall.name, input: p.functionCall.args ?? {} });
    });
    if (parts.length) this.contents.push({ role: "model", parts });

    return { text, toolCalls, usage, stop: stopKind(finish, toolCalls.length > 0), servedModel };
  }

  addToolResults(results: ToolResult[]): void {
    const lastModel = [...this.contents].reverse().find((c) => c.role === "model");
    const ids = new Set((lastModel?.parts ?? []).map((p) => p.functionCall?.id).filter(Boolean));
    this.contents.push({
      role: "user",
      parts: results.map((r) => {
        const parsed = parseJson<unknown>(r.content);
        const response = r.isError ? { error: r.content } : { result: parsed ?? r.content };
        return { functionResponse: { name: r.name, ...(ids.has(r.id) ? { id: r.id } : {}), response } };
      }),
    });
  }
}

export const geminiAdapter: ProviderAdapter = {
  id: "gemini",
  start: (input) => new GeminiSession(input),
};
