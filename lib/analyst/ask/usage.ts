import "server-only";
import { estimateCostUsd } from "@/lib/ai/pricing";
import type { ToolUse } from "@/lib/ai/agent";
import type { ProviderId, Usage } from "@/lib/ai/types";
import { questionsSince } from "./chats";
import type { AskSettings } from "./config";
import { dbFail, getAnalystDb } from "./db";

export type UsageEntry = {
  adminEmail: string;
  kind: "chat" | "brief";
  conversationId?: string | null;
  messageId?: string | null;
  briefId?: string | null;
  provider: ProviderId;
  model: string;
  usage: Usage;
  toolsUsed: ToolUse[];
  rounds: number;
  latencyMs: number;
  status: string;
  error?: string | null;
};

export async function logUsage(e: UsageEntry): Promise<void> {
  const { error } = await getAnalystDb()
    .from("usage_log")
    .insert({
      admin_email: e.adminEmail,
      kind: e.kind,
      conversation_id: e.conversationId ?? null,
      message_id: e.messageId ?? null,
      brief_id: e.briefId ?? null,
      provider: e.provider,
      model: e.model,
      input_tokens: e.usage.inputTokens,
      cached_input_tokens: e.usage.cachedInputTokens,
      cache_write_tokens: e.usage.cacheWriteTokens,
      output_tokens: e.usage.outputTokens,
      tool_calls: e.toolsUsed.length,
      tool_names: e.toolsUsed.map((t) => t.name),
      rounds: e.rounds,
      latency_ms: e.latencyMs,
      est_cost_usd: estimateCostUsd(e.model, e.usage),
      status: e.status,
      error: e.error?.slice(0, 500) ?? null,
    });
  if (error) dbFail("Logging usage", error);
}

/** A plain-English refusal when the admin's hourly question limit is reached, else null. */
export async function checkLimits(email: string, settings: AskSettings, kind: "chat" | "brief"): Promise<string | null> {
  // The brief is one per week and locked per week, so only chat questions are counted.
  if (kind !== "chat") return null;
  const asked = await questionsSince(email, new Date(Date.now() - 3600 * 1000).toISOString());
  if (asked >= settings.perAdminHourlyCap) {
    return `You've asked ${asked} questions in the last hour; the limit is ${settings.perAdminHourlyCap}. It can be changed in Settings → Ask.`;
  }
  return null;
}
