import "server-only";
import { ADAPTERS } from "./index";
import { isAbort } from "./errors";
import {
  addUsage,
  type Effort,
  type HistoryMessage,
  type ProviderId,
  type StopKind,
  type ToolCall,
  type ToolResult,
  type ToolSpec,
  type Usage,
  ZERO_USAGE,
} from "./types";

export type AgentTool = {
  spec: ToolSpec;
  run: (input: Record<string, unknown>, signal: AbortSignal) => Promise<{ content: string; isError: boolean; cached: boolean }>;
  /** Plain progress line shown while it runs. */
  label?: (input: Record<string, unknown>) => string;
};

export type AgentLimits = { maxRounds: number; maxTokensPerCall: number; maxTokensPerAnswer: number };

export type ToolUse = {
  name: string;
  ok: boolean;
  ms: number;
  cached: boolean;
  input: Record<string, unknown>;
  /** Set on both turns of a quick answer: the id of the quick question (no model was used). */
  quick?: string;
};

export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; status: "running" | "done" | "error"; cached?: boolean; label?: string };

export type AgentOutcome = {
  text: string;
  usage: Usage;
  rounds: number;
  toolsUsed: ToolUse[];
  stop: StopKind | "stopped" | "round_cap" | "token_cap";
  servedModel?: string;
  error?: unknown;
};

export type AgentInput = {
  provider: ProviderId;
  apiKey: string;
  model: string;
  systemStable: string;
  systemVolatile: string;
  history: HistoryMessage[];
  tools: AgentTool[];
  limits: AgentLimits;
  effort: Effort;
  signal: AbortSignal;
  onEvent: (e: AgentEvent) => void;
};

/** Model ⇄ tools until the model answers, or a round / token cap forces an answer. */
export async function runAgent(input: AgentInput): Promise<AgentOutcome> {
  const session = ADAPTERS[input.provider].start({
    apiKey: input.apiKey,
    model: input.model,
    systemStable: input.systemStable,
    systemVolatile: input.systemVolatile,
    history: input.history,
    tools: input.tools.map((t) => t.spec),
    effort: input.effort,
  });
  const byName = new Map(input.tools.map((t) => [t.spec.name, t]));
  const { maxRounds, maxTokensPerCall, maxTokensPerAnswer } = input.limits;

  let text = "";
  let usage: Usage = { ...ZERO_USAGE };
  const toolsUsed: ToolUse[] = [];
  let rounds = 0;
  let servedModel: string | undefined;
  let stop: AgentOutcome["stop"] = "end";

  const emitText = (delta: string) => {
    text += delta;
    input.onEvent({ type: "text", delta });
  };

  try {
    while (rounds < maxRounds) {
      rounds += 1;
      const remaining = maxTokensPerAnswer - usage.outputTokens;
      // The last permitted round, or a nearly spent token budget, is sent with
      // tools off so the model has to answer from what it already has.
      const allowTools = rounds < maxRounds && remaining > maxTokensPerCall / 2;
      if (text && !/\n\n$/.test(text)) emitText("\n\n");
      const step = await session.step({
        allowTools,
        maxTokens: Math.max(1024, Math.min(maxTokensPerCall, remaining)),
        signal: input.signal,
        onText: emitText,
      });
      usage = addUsage(usage, step.usage);
      servedModel = step.servedModel ?? servedModel;
      stop = step.stop;

      if (!allowTools || !step.toolCalls.length) {
        if (step.toolCalls.length) stop = rounds >= maxRounds ? "round_cap" : "token_cap";
        break;
      }

      const results = await Promise.all(step.toolCalls.map((call) => runOne(call, byName, input, toolsUsed)));
      session.addToolResults(results);
    }
    text = text.replace(/\n\n$/, "");
    return { text, usage, rounds, toolsUsed, stop, servedModel };
  } catch (err) {
    text = text.replace(/\n\n$/, "");
    if (isAbort(err) || input.signal.aborted) return { text, usage, rounds, toolsUsed, stop: "stopped", servedModel };
    return { text, usage, rounds, toolsUsed, stop: "other", servedModel, error: err };
  }
}

async function runOne(
  call: ToolCall,
  byName: Map<string, AgentTool>,
  input: AgentInput,
  log: ToolUse[],
): Promise<ToolResult> {
  const started = Date.now();
  const tool = byName.get(call.name);
  if (!tool || call.inputError) {
    const msg = !tool ? `There is no tool called "${call.name}".` : call.inputError!;
    log.push({ name: call.name, ok: false, ms: 0, cached: false, input: call.input });
    input.onEvent({ type: "tool", name: call.name, status: "error" });
    return { id: call.id, name: call.name, content: JSON.stringify({ ok: false, error: msg }), isError: true };
  }
  const label = tool.label?.(call.input);
  input.onEvent({ type: "tool", name: call.name, status: "running", label });
  const out = await tool.run(call.input, input.signal);
  log.push({ name: call.name, ok: !out.isError, ms: Date.now() - started, cached: out.cached, input: call.input });
  input.onEvent({ type: "tool", name: call.name, status: out.isError ? "error" : "done", cached: out.cached, label });
  return { id: call.id, name: call.name, content: out.content, isError: out.isError };
}
