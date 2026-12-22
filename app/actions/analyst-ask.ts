"use server";

import { revalidatePath } from "next/cache";
import {
  getMessages,
  listBriefs,
  listConversations,
  type BriefSummary,
  type ChatMessage,
  type ConversationSummary,
} from "@/lib/analyst/ask/chats";
import { analystModelLabel, saveAskSettings } from "@/lib/analyst/ask/config";
import { currentAdmin } from "@/lib/analyst/ask/run";
import { runQuickAnswer } from "@/lib/analyst/ask/quick-run";
import { quickMenu } from "@/lib/analyst/ask/quick-answers";

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const DENIED = { ok: false as const, error: "Only an admin can do this." };
const MAX_BRIEF_CHARS = 20_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(err: unknown): { ok: false; error: string } {
  console.error("[analyst-ask]", err);
  return { ok: false, error: "Something went wrong. Please try again." };
}

function done(): { ok: true } {
  revalidatePath("/settings");
  return { ok: true };
}

export async function saveAskSettingsAction(input: {
  businessBrief: string;
  perAdminHourlyCap: number | string;
}): Promise<Result> {
  const admin = await currentAdmin();
  if (!admin) return DENIED;
  const brief = String(input.businessBrief ?? "");
  if (brief.length > MAX_BRIEF_CHARS) return { ok: false, error: `The business brief is limited to ${MAX_BRIEF_CHARS.toLocaleString("en-GB")} characters.` };
  const hourly = Number(input.perAdminHourlyCap);
  if (!Number.isInteger(hourly) || hourly < 1 || hourly > 1000) return { ok: false, error: "Questions per admin per hour must be between 1 and 1000." };
  try {
    await saveAskSettings({ businessBrief: brief, perAdminHourlyCap: hourly }, admin.email);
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
    return { ok: true, providerLabel: analystModelLabel(), quickQuestions: quickMenu() };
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
