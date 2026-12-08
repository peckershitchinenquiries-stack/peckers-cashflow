import "server-only";
import { estimateCostUsd } from "@/lib/ai/pricing";
import type { ToolUse } from "@/lib/ai/agent";
import type { ProviderId, Usage } from "@/lib/ai/types";
import { londonISODate } from "@/lib/utils";
import { questionsSince } from "./chats";
import type { AskSettings } from "./config";
import { dbFail, getAnalystDb } from "./db";

export type UsageEntry = {
  adminEmail: string;
  kind: "chat" | "brief" | "test";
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

type UsageRow = {
  created_at: string;
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  est_cost_usd: number | string | null;
};

/** Spend so far on the current London calendar day, across every admin. */
export async function todaysSpend(): Promise<{ costUsd: number; tokens: number; unpricedAnswers: number }> {
  const since = new Date(Date.now() - 26 * 3600 * 1000).toISOString();
  const { data, error } = await getAnalystDb()
    .from("usage_log")
    .select("created_at, input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, est_cost_usd")
    .gte("created_at", since)
    .limit(5000);
  if (error) dbFail("Checking today's spend", error);
  const today = londonISODate(new Date());
  let costUsd = 0;
  let tokens = 0;
  let unpricedAnswers = 0;
  for (const r of (data ?? []) as UsageRow[]) {
    if (londonISODate(new Date(r.created_at)) !== today) continue;
    tokens += r.input_tokens + r.cached_input_tokens + r.cache_write_tokens + r.output_tokens;
    if (r.est_cost_usd == null) unpricedAnswers += 1;
    else costUsd += Number(r.est_cost_usd);
  }
  return { costUsd, tokens, unpricedAnswers };
}

/** A plain-English refusal when a cap is reached, else null. */
export async function checkLimits(email: string, settings: AskSettings, kind: "chat" | "brief"): Promise<string | null> {
  if (kind === "chat") {
    const asked = await questionsSince(email, new Date(Date.now() - 3600 * 1000).toISOString());
    if (asked >= settings.perAdminHourlyCap) {
      return `You've asked ${asked} questions in the last hour; the limit is ${settings.perAdminHourlyCap}. It can be changed in Settings → AI provider.`;
    }
  }
  const spend = await todaysSpend();
  if (settings.dailyCostCapUsd != null && spend.costUsd >= settings.dailyCostCapUsd) {
    return `Today's AI spend cap is reached (about $${spend.costUsd.toFixed(2)} of $${settings.dailyCostCapUsd.toFixed(2)}). It resets at midnight, or can be raised in Settings → AI provider.`;
  }
  if (settings.dailyTokenCap != null && spend.tokens >= settings.dailyTokenCap) {
    return `Today's AI token cap is reached (${spend.tokens.toLocaleString("en-GB")} of ${settings.dailyTokenCap.toLocaleString("en-GB")}). It resets at midnight, or can be raised in Settings → AI provider.`;
  }
  return null;
}
