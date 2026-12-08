import "server-only";
import { anthropicAdapter } from "./anthropic";
import { geminiAdapter } from "./gemini";
import { openAiAdapter } from "./openai";
import type { ProviderAdapter, ProviderId, Usage } from "./types";

export const ADAPTERS: Record<ProviderId, ProviderAdapter> = {
  anthropic: anthropicAdapter,
  openai: openAiAdapter,
  gemini: geminiAdapter,
};

/** A one-line call proving the key and model are accepted. Returns the model that answered. */
export async function testProviderKey(provider: ProviderId, apiKey: string, model: string): Promise<{ servedModel: string; reply: string; usage: Usage }> {
  const session = ADAPTERS[provider].start({
    apiKey,
    model,
    systemStable: "You are a connection test. Reply with the single word OK.",
    systemVolatile: "",
    history: [{ role: "user", text: "Reply with OK." }],
    tools: [],
    effort: "low",
  });
  const res = await session.step({
    allowTools: false,
    maxTokens: 512,
    signal: AbortSignal.timeout(30_000),
    onText: () => undefined,
  });
  return { servedModel: res.servedModel ?? model, reply: res.text.trim().slice(0, 40), usage: res.usage };
}
