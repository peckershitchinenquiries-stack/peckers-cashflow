import type { Usage } from "./types";

// USD per 1M tokens, list prices checked 2026-12-03. Only used for the
// ESTIMATED cost in the usage log; the provider's invoice is the real figure.
type Price = { input: number; cachedInput: number; cacheWrite: number; output: number };

const PRICES: Record<string, Price> = {
  // Anthropic: cache writes (5-minute TTL) bill at 1.25× input.
  "claude-sonnet-5-5": { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
  "claude-opus-5-5": { input: 4, cachedInput: 0.2, cacheWrite: 5, output: 20 },
  "claude-haiku-5-5": { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
  // OpenAI: automatic caching, no write charge.
  "gpt-6.2-sol": { input: 2, cachedInput: 0.1, cacheWrite: 0, output: 10 },
  "gpt-6.2-astra": { input: 8, cachedInput: 0.4, cacheWrite: 0, output: 40 },
  "gpt-6.1-terra": { input: 1, cachedInput: 0.05, cacheWrite: 0, output: 5 },
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, cacheWrite: 0, output: 0.5 },
  // Gemini paid tier: implicit caching, no write charge.
  "gemini-4-hydrogen": { input: 1.5, cachedInput: 0.075, cacheWrite: 0, output: 7.5 },
  "gemini-4-neon": { input: 3, cachedInput: 0.15, cacheWrite: 0, output: 15 },
  "gemini-4-carbon": { input: 4, cachedInput: 0.2, cacheWrite: 0, output: 20 },
  // 3.8 / 3.6 Flash: the promotional rate ends 2026-12-31; the 2027 rate is used so the cap errs high.
  "gemini-3.8-flash": { input: 1.5, cachedInput: 0.15, cacheWrite: 0, output: 7.5 },
  "gemini-3.6-flash": { input: 1.5, cachedInput: 0.15, cacheWrite: 0, output: 7.5 },
  // Google's pricing page, read 2026-12-08.
  "gemini-3.5-flash-lite": { input: 0.3, cachedInput: 0.03, cacheWrite: 0, output: 2.5 },
  "gemini-3.1-flash-lite": { input: 0.25, cachedInput: 0.025, cacheWrite: 0, output: 1.5 },
  // NOT on Google's pricing page (2026-12-08), though the id answers. Priced at
  // the dearer current Flash rate so the daily cap still counts it and errs high.
  "gemini-3.5-flash": { input: 1.5, cachedInput: 0.15, cacheWrite: 0, output: 7.5 },
};

/** Estimated USD, or null for a model with no listed price. */
export function estimateCostUsd(model: string, u: Usage): number | null {
  const p = PRICES[model];
  if (!p) return null;
  const usd =
    (u.inputTokens * p.input + u.cachedInputTokens * p.cachedInput + u.cacheWriteTokens * p.cacheWrite + u.outputTokens * p.output) /
    1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}
