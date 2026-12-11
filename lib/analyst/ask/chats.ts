import "server-only";
import type { ToolUse } from "@/lib/ai/agent";
import type { HistoryMessage } from "@/lib/ai/types";
import { dbFail, getAnalystDb } from "./db";

/** A lock older than this is abandoned (the route's maxDuration is 300 s). */
export const LOCK_TTL_MS = 6 * 60 * 1000;
/** How many earlier messages are sent with a question: the last 4 Q&A pairs keep follow-ups working without each question costing more. */
export const HISTORY_TURNS = 8;

export type Asker = { email: string; name: string | null };

export type ConversationSummary = {
  id: string;
  title: string;
  createdByName: string;
  createdAt: string;
  lastMessageAt: string;
  busy: boolean;
};

export type MessageStatus = "streaming" | "complete" | "stopped" | "error" | "superseded";

export type ChatMessage = {
  id: string;
  seq: number;
  role: "user" | "assistant";
  content: string;
  status: MessageStatus;
  error: string | null;
  authorName: string;
  provider: string | null;
  model: string | null;
  toolsUsed: ToolUse[];
  /** Quick-question id when this turn was answered by code, not a model. */
  quick: string | null;
  createdAt: string;
};

export type BriefSummary = {
  id: string;
  weekStart: string;
  status: "generating" | "complete" | "error" | "stopped";
  content: string;
  error: string | null;
  provider: string | null;
  model: string | null;
  toolsUsed: ToolUse[];
  createdByName: string;
  createdAt: string;
};

type ConversationRow = {
  id: string;
  title: string;
  created_by_email: string;
  created_by_name: string | null;
  created_at: string;
  last_message_at: string;
  lock_token: string | null;
  locked_at: string | null;
};

type MessageRow = {
  id: string;
  seq: number;
  role: "user" | "assistant";
  content: string;
  status: MessageStatus;
  error: string | null;
  author_email: string;
  author_name: string | null;
  provider: string | null;
  model: string | null;
  tools_used: ToolUse[] | null;
  created_at: string;
};

type BriefRow = {
  id: string;
  week_start: string;
  status: BriefSummary["status"];
  content: string;
  error: string | null;
  provider: string | null;
  model: string | null;
  tools_used: ToolUse[] | null;
  created_by_email: string;
  created_by_name: string | null;
  created_at: string;
};

const lockLive = (r: Pick<ConversationRow, "lock_token" | "locked_at">) =>
  !!r.lock_token && !!r.locked_at && Date.now() - Date.parse(r.locked_at) < LOCK_TTL_MS;

const staleBefore = () => new Date(Date.now() - LOCK_TTL_MS).toISOString();

function toMessage(r: MessageRow): ChatMessage {
  return {
    id: r.id,
    seq: r.seq,
    role: r.role,
    content: r.content,
    status: r.status,
    error: r.error,
    authorName: r.author_name || r.author_email,
    provider: r.provider,
    model: r.model,
    toolsUsed: r.tools_used ?? [],
    quick: quickIdOf(r.tools_used),
    createdAt: r.created_at,
  };
}

function toBrief(r: BriefRow): BriefSummary {
  return {
    id: r.id,
    weekStart: r.week_start,
    status: r.status,
    content: r.content,
    error: r.error,
    provider: r.provider,
    model: r.model,
    toolsUsed: r.tools_used ?? [],
    createdByName: r.created_by_name || r.created_by_email,
    createdAt: r.created_at,
  };
}

// ── Conversations ────────────────────────────────────────────────────────────

export async function listConversations(limit = 60): Promise<ConversationSummary[]> {
  const { data, error } = await getAnalystDb()
    .from("conversations")
    .select("id, title, created_by_email, created_by_name, created_at, last_message_at, lock_token, locked_at")
    .order("last_message_at", { ascending: false })
    .limit(limit);
  if (error) dbFail("Loading conversations", error);
  return ((data ?? []) as ConversationRow[]).map((r) => ({
    id: r.id,
    title: r.title,
    createdByName: r.created_by_name || r.created_by_email,
    createdAt: r.created_at,
    lastMessageAt: r.last_message_at,
    busy: lockLive(r),
  }));
}

export async function conversationExists(id: string): Promise<boolean> {
  const { data, error } = await getAnalystDb().from("conversations").select("id").eq("id", id).maybeSingle();
  if (error) dbFail("Loading the conversation", error);
  return !!data;
}

export async function createConversation(title: string, by: Asker): Promise<string> {
  const { data, error } = await getAnalystDb()
    .from("conversations")
    .insert({ title: title.slice(0, 120), created_by_email: by.email, created_by_name: by.name })
    .select("id")
    .single();
  if (error || !data) dbFail("Creating the conversation", error);
  return (data as { id: string }).id;
}

/** Takes the one-sender lock on a conversation. Null when someone else holds it. */
export async function acquireConversationLock(id: string, by: Asker): Promise<string | null> {
  const token = crypto.randomUUID();
  // One conditional UPDATE, so two requests racing for the lock cannot both win.
  const { data, error } = await getAnalystDb()
    .from("conversations")
    .update({ lock_token: token, locked_at: new Date().toISOString(), locked_by: by.email })
    .eq("id", id)
    .or(`lock_token.is.null,locked_at.lt."${staleBefore()}"`)
    .select("id");
  if (error) dbFail("Locking the conversation", error);
  return (data ?? []).length ? token : null;
}

export async function releaseConversationLock(id: string, token: string): Promise<void> {
  await getAnalystDb()
    .from("conversations")
    .update({ lock_token: null, locked_at: null, locked_by: null, last_message_at: new Date().toISOString() })
    .eq("id", id)
    .eq("lock_token", token);
}

export async function lockHolder(id: string): Promise<string | null> {
  const { data } = await getAnalystDb().from("conversations").select("locked_by").eq("id", id).maybeSingle();
  return (data as { locked_by: string | null } | null)?.locked_by ?? null;
}

// ── Messages ─────────────────────────────────────────────────────────────────

export async function getMessages(conversationId: string): Promise<ChatMessage[]> {
  const { data, error } = await getAnalystDb()
    .from("messages")
    .select("id, seq, role, content, status, error, author_email, author_name, provider, model, tools_used, created_at")
    .eq("conversation_id", conversationId)
    .neq("status", "superseded")
    .order("seq", { ascending: true });
  if (error) dbFail("Loading messages", error);
  return ((data ?? []) as MessageRow[]).map(toMessage);
}

/** The text history sent to the model: finished answers only, newest turns kept. */
export function historyFrom(messages: ChatMessage[]): HistoryMessage[] {
  const usable = messages.filter((m) => m.role === "user" || m.status === "complete");
  return usable.slice(-HISTORY_TURNS).map((m) => ({ role: m.role, text: m.content }));
}

async function nextSeq(conversationId: string): Promise<number> {
  const { data, error } = await getAnalystDb()
    .from("messages")
    .select("seq")
    .eq("conversation_id", conversationId)
    .order("seq", { ascending: false })
    .limit(1);
  if (error) dbFail("Numbering the message", error);
  return ((data ?? [])[0] as { seq: number } | undefined)?.seq ?? 0;
}

/** Appends messages in order. Only call while holding the conversation lock. */
export async function appendMessages(
  conversationId: string,
  rows: Array<{ role: "user" | "assistant"; content: string; status: MessageStatus; by: Asker; provider?: string; model?: string; toolsUsed?: ToolUse[] }>,
): Promise<string[]> {
  let seq = await nextSeq(conversationId);
  const { data, error } = await getAnalystDb()
    .from("messages")
    .insert(
      rows.map((r) => ({
        conversation_id: conversationId,
        seq: ++seq,
        role: r.role,
        content: r.content,
        status: r.status,
        author_email: r.by.email,
        author_name: r.by.name,
        provider: r.provider ?? null,
        model: r.model ?? null,
        tools_used: r.toolsUsed ?? [],
      })),
    )
    .select("id, seq");
  if (error || !data) dbFail("Saving the message", error);
  return (data as { id: string; seq: number }[]).sort((a, b) => a.seq - b.seq).map((r) => r.id);
}

export async function getMessage(conversationId: string, id: string): Promise<ChatMessage | null> {
  const { data, error } = await getAnalystDb()
    .from("messages")
    .select("id, seq, role, content, status, error, author_email, author_name, provider, model, tools_used, created_at")
    .eq("conversation_id", conversationId)
    .eq("id", id)
    .maybeSingle();
  if (error) dbFail("Loading the message", error);
  return data ? toMessage(data as MessageRow) : null;
}

export async function finishMessage(
  id: string,
  patch: { content: string; status: MessageStatus; error?: string | null; provider: string; model: string; toolsUsed: ToolUse[] },
): Promise<void> {
  const { error } = await getAnalystDb()
    .from("messages")
    .update({
      content: patch.content,
      status: patch.status,
      error: patch.error ?? null,
      provider: patch.provider,
      model: patch.model,
      tools_used: patch.toolsUsed,
      finished_at: new Date().toISOString(),
    })
    .eq("id", id);
  if (error) dbFail("Saving the answer", error);
}

export async function supersedeMessage(id: string): Promise<void> {
  const { error } = await getAnalystDb().from("messages").update({ status: "superseded" }).eq("id", id);
  if (error) dbFail("Replacing the answer", error);
}

/** Questions an admin has sent to the model in the last hour. Quick questions cost nothing and don't count. */
export async function questionsSince(email: string, sinceIso: string): Promise<number> {
  const { data, error } = await getAnalystDb()
    .from("messages")
    .select("tools_used")
    .eq("author_email", email)
    .eq("role", "user")
    .gte("created_at", sinceIso)
    .limit(5000);
  if (error) dbFail("Checking the rate limit", error);
  return ((data ?? []) as { tools_used: ToolUse[] | null }[]).filter((r) => !quickIdOf(r.tools_used)).length;
}

/** The quick question a turn belongs to, if it was answered without a model. */
export function quickIdOf(tools: ToolUse[] | null | undefined): string | null {
  return tools?.find((t) => t.quick)?.quick ?? null;
}

// ── Briefs ───────────────────────────────────────────────────────────────────

export async function listBriefs(limit = 30): Promise<BriefSummary[]> {
  const { data, error } = await getAnalystDb()
    .from("briefs")
    .select("id, week_start, status, content, error, provider, model, tools_used, created_by_email, created_by_name, created_at")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) dbFail("Loading briefs", error);
  return ((data ?? []) as BriefRow[]).map(toBrief);
}

/** Starts a brief for a week, or returns who is already generating one. */
export async function startBrief(weekStart: string, by: Asker): Promise<{ id: string } | { busyBy: string }> {
  const db = getAnalystDb();
  // A crashed run leaves a 'generating' row; past the lock TTL it no longer blocks.
  await db.from("briefs").update({ status: "error", error: "Generation was interrupted." }).eq("status", "generating").lt("created_at", staleBefore());
  const { data, error } = await db
    .from("briefs")
    .insert({ week_start: weekStart, created_by_email: by.email, created_by_name: by.name })
    .select("id")
    .single();
  if (error) {
    // The partial unique index allows one 'generating' row per week.
    if (error.code === "23505") {
      const { data: other } = await db
        .from("briefs")
        .select("created_by_name, created_by_email")
        .eq("week_start", weekStart)
        .eq("status", "generating")
        .maybeSingle();
      const o = other as { created_by_name: string | null; created_by_email: string } | null;
      return { busyBy: o?.created_by_name || o?.created_by_email || "another admin" };
    }
    dbFail("Starting the brief", error);
  }
  return { id: (data as { id: string }).id };
}

export async function finishBrief(
  id: string,
  patch: { content: string; status: BriefSummary["status"]; error?: string | null; provider: string | null; model: string | null; toolsUsed: ToolUse[] },
): Promise<void> {
  const { error } = await getAnalystDb()
    .from("briefs")
    .update({
      content: patch.content,
      status: patch.status,
      error: patch.error ?? null,
      provider: patch.provider,
      model: patch.model,
      tools_used: patch.toolsUsed,
      finished_at: new Date().toISOString(),
    })
    .eq("id", id);
  if (error) dbFail("Saving the brief", error);
}
