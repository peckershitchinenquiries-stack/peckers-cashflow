import type { ProviderId } from "./types";

// Model ids checked against each provider's docs on 2026-12-03. The model field
// in Settings is free text, so a newer id can be typed in without a deploy.
export const PROVIDER_MODELS: Record<ProviderId, { default: string; options: string[] }> = {
  anthropic: {
    default: "claude-sonnet-5-5",
    options: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
  },
  openai: {
    default: "gpt-6.2-sol",
    options: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6-luna"],
  },
  // Gemini list checked 2026-12-08: gemini-2.5-flash is retired (it routes to
  // 3.5 Flash-Lite) and gemini-4-argon routes to 4 Carbon from 2026-12-15.
  gemini: {
    default: "gemini-4-hydrogen",
    options: ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-4-neon", "gemini-4-carbon"],
  },
};

export const PROVIDER_IDS: ProviderId[] = ["anthropic", "openai", "gemini"];

export function isProviderId(v: unknown): v is ProviderId {
  return v === "anthropic" || v === "openai" || v === "gemini";
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:\-/]{0,99}$/;

export function cleanModelId(v: unknown): string | null {
  const s = String(v ?? "").trim();
  return MODEL_ID.test(s) ? s : null;
}
