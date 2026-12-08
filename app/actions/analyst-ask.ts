"use server";

import { revalidatePath } from "next/cache";
import { testProviderKey } from "@/lib/ai";
import { PROVIDER_LABEL, ProviderError } from "@/lib/ai/errors";
import { cleanModelId, isProviderId } from "@/lib/ai/models";
import {
  getMessages,
  listBriefs,
  listConversations,
  type BriefSummary,
  type ChatMessage,
  type ConversationSummary,
} from "@/lib/analyst/ask/chats";
import {
  getAskSettings,
  getProviderCredentials,
  getProviderModel,
  recordProviderTest,
  removeProviderKey,
  saveAskSettings,
  saveProviderKey,
  saveProviderModel,
} from "@/lib/analyst/ask/config";
import { currentAdmin } from "@/lib/analyst/ask/run";
import { runQuickAnswer } from "@/lib/analyst/ask/quick-run";
import { quickMenu } from "@/lib/analyst/ask/quick-answers";
import { logUsage } from "@/lib/analyst/ask/usage";

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const DENIED = { ok: false as const, error: "Only an admin can do this." };
const MAX_BRIEF_CHARS = 20_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(err: unknown): { ok: false; error: string } {
  return { ok: false, error: err instanceof Error ? err.message : String(err) };
}

function done(): { ok: true } {
  revalidatePath("/settings");
  return { ok: true };
}

export async function saveProviderKeyAction(provider: string, apiKey: string, model: string): Promise<Result> {
  const admin = await currentAdmin();
  if (!admin) return DENIED;
  if (!isProviderId(provider)) return { ok: false, error: "Unknown provider." };
  const key = String(apiKey ?? "").trim();
  if (key.length < 16 || key.length > 512 || /\s/.test(key)) return { ok: false, error: "That doesn't look like an API key." };
  const cleanModel = cleanModelId(model);
  if (!cleanModel) return { ok: false, error: "Enter a model id." };
  try {
    await saveProviderKey(provider, key, cleanModel, admin.email);
    return done();
  } catch (err) {
    return fail(err);
  }
}

export async function saveProviderModelAction(provider: string, model: string): Promise<Result> {
  const admin = await currentAdmin();
  if (!admin) return DENIED;
  if (!isProviderId(provider)) return { ok: false, error: "Unknown provider." };
  const cleanModel = cleanModelId(model);
  if (!cleanModel) return { ok: false, error: "Enter a valid model id (letters, digits, dots and dashes)." };
  try {
    await saveProviderModel(provider, cleanModel, admin.email);
    return done();
  } catch (err) {
    return fail(err);
  }
}

export async function removeProviderKeyAction(provider: string): Promise<Result> {
  const admin = await currentAdmin();
  if (!admin) return DENIED;
  if (!isProviderId(provider)) return { ok: false, error: "Unknown provider." };
  try {
    await removeProviderKey(provider, admin.email);
    return done();
  } catch (err) {
    return fail(err);
  }
}

export async function setActiveProviderAction(provider: string | null): Promise<Result> {
  const admin = await currentAdmin();
  if (!admin) return DENIED;
  if (provider !== null && !isProviderId(provider)) return { ok: false, error: "Unknown provider." };
  try {
    await saveAskSettings({ activeProvider: provider }, admin.email);
    revalidatePath("/ask");
    return done();
  } catch (err) {
    return fail(err);
  }
}

export async function testProviderAction(provider: string): Promise<Result<{ model: string; reply: string }>> {
  const admin = await currentAdmin();
  if (!admin) return DENIED;
  if (!isProviderId(provider)) return { ok: false, error: "Unknown provider." };
  const started = Date.now();
  try {
    const creds = await getProviderCredentials(provider);
    if (!creds) return { ok: false, error: "Save a key first." };
    try {
      const res = await testProviderKey(provider, creds.apiKey, creds.model);
      await recordProviderTest(provider, true, null);
      await logUsage({
        adminEmail: admin.email, kind: "test", provider, model: creds.model, usage: res.usage,
        toolsUsed: [], rounds: 1, latencyMs: Date.now() - started, status: "complete",
      }).catch(() => undefined);
      revalidatePath("/settings");
      return { ok: true, model: res.servedModel, reply: res.reply };
    } catch (err) {
      const message = err instanceof ProviderError ? err.message : err instanceof Error ? err.message : String(err);
      await recordProviderTest(provider, false, message);
      revalidatePath("/settings");
      return { ok: false, error: message };
    }
  } catch (err) {
    return fail(err);
  }
}

function capNumber(v: unknown, max: number): number | null | undefined {
  if (v === null || v === "" || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > max) return undefined;
  return n;
}

export async function saveAskSettingsAction(input: {
  businessBrief: string;
  dailyCostCapUsd: number | string | null;
  dailyTokenCap: number | string | null;
  perAdminHourlyCap: number | string;
}): Promise<Result> {
  const admin = await currentAdmin();
  if (!admin) return DENIED;
  const brief = String(input.businessBrief ?? "");
  if (brief.length > MAX_BRIEF_CHARS) return { ok: false, error: `The business brief is limited to ${MAX_BRIEF_CHARS.toLocaleString("en-GB")} characters.` };
  const cost = capNumber(input.dailyCostCapUsd, 10_000);
  const tokens = capNumber(input.dailyTokenCap, 1_000_000_000);
  const hourly = Number(input.perAdminHourlyCap);
  if (cost === undefined) return { ok: false, error: "Daily spend cap must be a number of dollars, or blank for none." };
  if (tokens === undefined) return { ok: false, error: "Daily token cap must be a whole number, or blank for none." };
  if (!Number.isInteger(hourly) || hourly < 1 || hourly > 1000) return { ok: false, error: "Questions per admin per hour must be between 1 and 1000." };
  try {
    await saveAskSettings(
      {
        businessBrief: brief,
        dailyCostCapUsd: cost === null ? null : Math.round(cost * 100) / 100,
        dailyTokenCap: tokens === null ? null : Math.round(tokens),
        perAdminHourlyCap: hourly,
      },
      admin.email,
    );
    return done();
  } catch (err) {
    return fail(err);
  }
}

export async function listConversationsAction(): Promise<Result<{ conversations: ConversationSummary[] }>> {
  if (!(await currentAdmin())) return DENIED;
  try {
    return { ok: true, conversations: await listConversations() };
  } catch (err) {
    return fail(err);
  }
}

export async function getConversationAction(id: string): Promise<Result<{ messages: ChatMessage[] }>> {
  if (!(await currentAdmin())) return DENIED;
  if (!UUID.test(String(id))) return { ok: false, error: "Unknown conversation." };
  try {
    return { ok: true, messages: await getMessages(id) };
  } catch (err) {
    return fail(err);
  }
}

export async function listBriefsAction(): Promise<Result<{ briefs: BriefSummary[] }>> {
  if (!(await currentAdmin())) return DENIED;
  try {
    return { ok: true, briefs: await listBriefs() };
  } catch (err) {
    return fail(err);
  }
}

/** What the floating chat window needs, loaded when it is first opened rather than on every admin page. */
export async function askWidgetSetupAction(): Promise<Result<{ providerLabel: string | null; quickQuestions: Array<{ id: string; label: string }> }>> {
  if (!(await currentAdmin())) return DENIED;
  try {
    const settings = await getAskSettings();
    const providerLabel = settings.activeProvider
      ? `${PROVIDER_LABEL[settings.activeProvider]} · ${await getProviderModel(settings.activeProvider)}`
      : null;
    return { ok: true, providerLabel, quickQuestions: quickMenu() };
  } catch (err) {
    return fail(err);
  }
}

/** A quick question: answered by code from the data tools, no model, no cost. */
export async function runQuickAnswerAction(quickId: string, conversationId: string | null): Promise<Result<{ conversationId: string; messages: ChatMessage[] }>> {
  const admin = await currentAdmin();
  if (!admin) return DENIED;
  if (conversationId !== null && !UUID.test(String(conversationId))) return { ok: false, error: "Unknown conversation." };
  try {
    const res = await runQuickAnswer(admin, String(quickId ?? ""), conversationId);
    if ("error" in res) return { ok: false, error: res.error };
    return { ok: true, conversationId: res.conversationId, messages: await getMessages(res.conversationId) };
  } catch (err) {
    return fail(err);
  }
}
