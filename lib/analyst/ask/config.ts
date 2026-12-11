import "server-only";
import { PROVIDER_LABEL } from "@/lib/ai/errors";
import { dbFail, getAnalystDb } from "./db";

// Deliberately not ANTHROPIC_API_KEY / ANTHROPIC_MODEL: those belong to the
// older VM insights feature, so each can be rotated or billed apart.
const DEFAULT_MODEL = "claude-haiku-5-5";

export const NOT_CONFIGURED = "AI Analyst is not configured: the Claude API key has not been added on the server.";

/** The Claude key and model from the server environment, or null when no key is set. Server-side only. */
export function analystModelConfig(): { apiKey: string; model: string } | null {
  const apiKey = process.env.ANALYST_ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return null;
  return { apiKey, model: process.env.ANALYST_ANTHROPIC_MODEL?.trim() || DEFAULT_MODEL };
}

/** "Claude (Anthropic) · model" for the Ask screens, or null when Ask is not configured. Never carries the key. */
export function analystModelLabel(): string | null {
  const cfg = analystModelConfig();
  return cfg ? `${PROVIDER_LABEL.anthropic} · ${cfg.model}` : null;
}

export type AskSettings = {
  businessBrief: string;
  perAdminHourlyCap: number;
  updatedAt: string | null;
  updatedBy: string | null;
};

type SettingsRow = {
  business_brief: string;
  per_admin_hourly_cap: number;
  updated_at: string | null;
  updated_by: string | null;
};

export async function getAskSettings(): Promise<AskSettings> {
  const { data, error } = await getAnalystDb()
    .from("settings")
    .select("business_brief, per_admin_hourly_cap, updated_at, updated_by")
    .eq("id", 1)
    .maybeSingle();
  if (error) dbFail("Loading analyst settings", error);
  const r = data as SettingsRow | null;
  return {
    businessBrief: r?.business_brief ?? "",
    perAdminHourlyCap: r?.per_admin_hourly_cap ?? 30,
    updatedAt: r?.updated_at ?? null,
    updatedBy: r?.updated_by ?? null,
  };
}

export async function saveAskSettings(
  patch: Partial<Pick<AskSettings, "businessBrief" | "perAdminHourlyCap">>,
  by: string,
): Promise<void> {
  const row: Record<string, unknown> = { id: 1, updated_at: new Date().toISOString(), updated_by: by };
  if ("businessBrief" in patch) row.business_brief = patch.businessBrief;
  if ("perAdminHourlyCap" in patch) row.per_admin_hourly_cap = patch.perAdminHourlyCap;
  const { error } = await getAnalystDb().from("settings").upsert(row, { onConflict: "id" });
  if (error) dbFail("Saving analyst settings", error);
}
