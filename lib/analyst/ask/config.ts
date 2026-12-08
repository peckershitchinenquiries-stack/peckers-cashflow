import "server-only";
import { decryptSecret, encryptSecret } from "@/lib/integrations/crypto";
import { PROVIDER_IDS, PROVIDER_MODELS } from "@/lib/ai/models";
import type { ProviderId } from "@/lib/ai/types";
import { dbFail, getAnalystDb } from "./db";

const KEY_ENV = "ANALYST_KEY_ENCRYPTION_KEY" as const;

export type AskSettings = {
  activeProvider: ProviderId | null;
  businessBrief: string;
  dailyCostCapUsd: number | null;
  dailyTokenCap: number | null;
  perAdminHourlyCap: number;
  updatedAt: string | null;
  updatedBy: string | null;
};

/** What the browser may see about a provider: never the key itself. */
export type ProviderView = {
  provider: ProviderId;
  hasKey: boolean;
  keyMask: string | null;
  model: string;
  lastTestedAt: string | null;
  lastTestOk: boolean | null;
  lastTestError: string | null;
};

type SettingsRow = {
  active_provider: ProviderId | null;
  business_brief: string;
  daily_cost_cap_usd: number | string | null;
  daily_token_cap: number | null;
  per_admin_hourly_cap: number;
  updated_at: string | null;
  updated_by: string | null;
};

type ProviderRow = {
  provider: ProviderId;
  api_key_enc: string | null;
  api_key_last4: string | null;
  model: string;
  last_tested_at: string | null;
  last_test_ok: boolean | null;
  last_test_error: string | null;
};

export async function getAskSettings(): Promise<AskSettings> {
  const { data, error } = await getAnalystDb().from("settings").select("*").eq("id", 1).maybeSingle();
  if (error) dbFail("Loading analyst settings", error);
  const r = data as SettingsRow | null;
  return {
    activeProvider: r?.active_provider ?? null,
    businessBrief: r?.business_brief ?? "",
    dailyCostCapUsd: r?.daily_cost_cap_usd == null ? null : Number(r.daily_cost_cap_usd),
    dailyTokenCap: r?.daily_token_cap ?? null,
    perAdminHourlyCap: r?.per_admin_hourly_cap ?? 30,
    updatedAt: r?.updated_at ?? null,
    updatedBy: r?.updated_by ?? null,
  };
}

export async function saveAskSettings(
  patch: Partial<Pick<AskSettings, "activeProvider" | "businessBrief" | "dailyCostCapUsd" | "dailyTokenCap" | "perAdminHourlyCap">>,
  by: string,
): Promise<void> {
  const row: Record<string, unknown> = { id: 1, updated_at: new Date().toISOString(), updated_by: by };
  if ("activeProvider" in patch) row.active_provider = patch.activeProvider;
  if ("businessBrief" in patch) row.business_brief = patch.businessBrief;
  if ("dailyCostCapUsd" in patch) row.daily_cost_cap_usd = patch.dailyCostCapUsd;
  if ("dailyTokenCap" in patch) row.daily_token_cap = patch.dailyTokenCap;
  if ("perAdminHourlyCap" in patch) row.per_admin_hourly_cap = patch.perAdminHourlyCap;
  const { error } = await getAnalystDb().from("settings").upsert(row, { onConflict: "id" });
  if (error) dbFail("Saving analyst settings", error);
}

async function providerRows(): Promise<ProviderRow[]> {
  const { data, error } = await getAnalystDb().from("providers").select("*");
  if (error) dbFail("Loading AI providers", error);
  return (data ?? []) as ProviderRow[];
}

export async function listProviderViews(): Promise<ProviderView[]> {
  const rows = await providerRows();
  return PROVIDER_IDS.map((provider) => {
    const r = rows.find((x) => x.provider === provider);
    return {
      provider,
      hasKey: !!r?.api_key_enc,
      keyMask: r?.api_key_enc ? `••••${r.api_key_last4 ?? ""}` : null,
      model: r?.model ?? PROVIDER_MODELS[provider].default,
      lastTestedAt: r?.last_tested_at ?? null,
      lastTestOk: r?.last_test_ok ?? null,
      lastTestError: r?.last_test_error ?? null,
    };
  });
}

/** The model a provider is set to, without touching its key. */
export async function getProviderModel(provider: ProviderId): Promise<string> {
  const { data, error } = await getAnalystDb().from("providers").select("model").eq("provider", provider).maybeSingle();
  if (error) dbFail("Loading the AI model", error);
  return (data as { model: string } | null)?.model || PROVIDER_MODELS[provider].default;
}

/** The decrypted key and model for one provider, for server-side use only. */
export async function getProviderCredentials(provider: ProviderId): Promise<{ apiKey: string; model: string } | null> {
  const { data, error } = await getAnalystDb().from("providers").select("api_key_enc, model").eq("provider", provider).maybeSingle();
  if (error) dbFail("Loading the AI provider key", error);
  const r = data as Pick<ProviderRow, "api_key_enc" | "model"> | null;
  if (!r?.api_key_enc) return null;
  return { apiKey: decryptSecret(r.api_key_enc, KEY_ENV), model: r.model || PROVIDER_MODELS[provider].default };
}

export async function saveProviderKey(provider: ProviderId, apiKey: string, model: string, by: string): Promise<void> {
  const { error } = await getAnalystDb()
    .from("providers")
    .upsert(
      {
        provider,
        api_key_enc: encryptSecret(apiKey, KEY_ENV),
        api_key_last4: apiKey.slice(-4),
        model,
        updated_at: new Date().toISOString(),
        updated_by: by,
        last_tested_at: null,
        last_test_ok: null,
        last_test_error: null,
      },
      { onConflict: "provider" },
    );
  if (error) dbFail("Saving the AI provider key", error);
}

export async function saveProviderModel(provider: ProviderId, model: string, by: string): Promise<void> {
  const { error } = await getAnalystDb()
    .from("providers")
    .upsert({ provider, model, updated_at: new Date().toISOString(), updated_by: by }, { onConflict: "provider" });
  if (error) dbFail("Saving the AI model", error);
}

export async function removeProviderKey(provider: ProviderId, by: string): Promise<void> {
  const { error } = await getAnalystDb()
    .from("providers")
    .update({
      api_key_enc: null,
      api_key_last4: null,
      updated_at: new Date().toISOString(),
      updated_by: by,
      last_tested_at: null,
      last_test_ok: null,
      last_test_error: null,
    })
    .eq("provider", provider);
  if (error) dbFail("Removing the AI provider key", error);
}

export async function recordProviderTest(provider: ProviderId, ok: boolean, message: string | null): Promise<void> {
  const { error } = await getAnalystDb()
    .from("providers")
    .update({ last_tested_at: new Date().toISOString(), last_test_ok: ok, last_test_error: ok ? null : message?.slice(0, 500) ?? null })
    .eq("provider", provider);
  if (error) dbFail("Recording the key test", error);
}
