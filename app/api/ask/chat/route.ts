import {
  acquireConversationLock,
  appendMessages,
  conversationExists,
  createConversation,
  finishMessage,
  getMessage,
  getMessages,
  historyFrom,
  lockHolder,
  releaseConversationLock,
  supersedeMessage,
} from "@/lib/analyst/ask/chats";
import { explainPrompt } from "@/lib/analyst/ask/prompts";
import { findQuick } from "@/lib/analyst/ask/quick-answers";
import { CHAT_LIMITS, currentAdmin, jsonError, ndjsonResponse, prepareRun, recordRun, runAnalyst } from "@/lib/analyst/ask/run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MAX_QUESTION_CHARS = 4000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function titleFrom(question: string): string {
  const one = question.replace(/\s+/g, " ").trim();
  return one.length > 80 ? `${one.slice(0, 77)}…` : one;
}

export async function POST(req: Request): Promise<Response> {
  // Checked here as well as in middleware: this route spends paid API credit.
  const admin = await currentAdmin();
  if (!admin) return jsonError(403, "Only an admin can use Ask.");

  let body: { conversationId?: unknown; message?: unknown; retryMessageId?: unknown; explainMessageId?: unknown };
  try {
    body = await req.json();
  } catch {
    return jsonError(400, "Invalid request body.");
  }
  let question = typeof body.message === "string" ? body.message.trim() : "";
  const retryId = typeof body.retryMessageId === "string" && UUID.test(body.retryMessageId) ? body.retryMessageId : null;
  const explainId = typeof body.explainMessageId === "string" && UUID.test(body.explainMessageId) ? body.explainMessageId : null;
  let conversationId = typeof body.conversationId === "string" && UUID.test(body.conversationId) ? body.conversationId : null;
  if (explainId && !conversationId) return jsonError(400, "Explain needs the conversation.");
  // "Explain this" on a quick answer: the card itself goes to the model as data,
  // while the conversation shows a short question.
  let modelQuestion: string | null = null;
  if (explainId && conversationId) {
    const card = await getMessage(conversationId, explainId);
    if (!card || card.role !== "assistant" || !card.quick) return jsonError(404, "That quick answer no longer exists.");
    const label = findQuick(card.quick)?.label ?? "quick answer";
    question = `Explain: ${label}`;
    modelQuestion = explainPrompt(label, card.content);
  }
  if (!retryId && !question) return jsonError(400, "Type a question first.");
  if (question.length > MAX_QUESTION_CHARS) return jsonError(400, `Questions are limited to ${MAX_QUESTION_CHARS} characters.`);
  if (retryId && !conversationId) return jsonError(400, "Retry needs the conversation.");

  try {
    const ready = await prepareRun(admin, "chat");
    if (ready instanceof Response) return ready;

    if (conversationId && !(await conversationExists(conversationId))) return jsonError(404, "That conversation no longer exists.");
    if (!conversationId) conversationId = await createConversation(titleFrom(question), admin);
    const convId = conversationId;

    const lock = await acquireConversationLock(convId, admin);
    if (!lock) {
      const who = await lockHolder(convId);
      return jsonError(409, `${who ?? "Another admin"} is asking in this conversation right now. Wait for that answer, or start a new chat.`);
    }

    let assistantId: string;
    let history;
    try {
      const existing = await getMessages(convId);
      if (retryId) {
        const last = existing[existing.length - 1];
        if (!last || last.id !== retryId || last.role !== "assistant") {
          await releaseConversationLock(convId, lock);
          return jsonError(409, "Only the latest answer can be retried.");
        }
        await supersedeMessage(last.id);
        history = historyFrom(existing.slice(0, -1));
        [assistantId] = await appendMessages(convId, [
          { role: "assistant", content: "", status: "streaming", by: admin, provider: ready.provider, model: ready.model },
        ]);
      } else {
        history = [...historyFrom(existing), { role: "user" as const, text: modelQuestion ?? question }];
        [, assistantId] = await appendMessages(convId, [
          { role: "user", content: question, status: "complete", by: admin },
          { role: "assistant", content: "", status: "streaming", by: admin, provider: ready.provider, model: ready.model },
        ]);
      }
    } catch (err) {
      await releaseConversationLock(convId, lock);
      throw err;
    }

    return ndjsonResponse(async (emit, signal) => {
      try {
        emit({ type: "meta", provider: ready.provider, model: ready.model, conversationId: convId, messageId: assistantId });
        const run = await runAnalyst({ ready, admin, history, limits: CHAT_LIMITS, signal, emit });
        await finishMessage(assistantId, {
          content: run.finished.content,
          status: run.finished.status,
          error: run.finished.error,
          provider: ready.provider,
          model: ready.model,
          toolsUsed: run.outcome.toolsUsed,
        });
        const costUsd = await recordRun("chat", { ready, admin, ...run, conversationId: convId, messageId: assistantId });
        emit({
          type: "done",
          status: run.finished.status,
          error: run.finished.error,
          content: run.finished.content,
          model: ready.model,
          usage: run.outcome.usage,
          costUsd,
          rounds: run.outcome.rounds,
          toolsUsed: run.outcome.toolsUsed,
        });
      } catch (err) {
        await finishMessage(assistantId, {
          content: "",
          status: "error",
          error: err instanceof Error ? err.message : String(err),
          provider: ready.provider,
          model: ready.model,
          toolsUsed: [],
        }).catch(() => undefined);
        throw err;
      } finally {
        await releaseConversationLock(convId, lock).catch(() => undefined);
      }
    });
  } catch (err) {
    console.error("[ask/chat]", err);
    return jsonError(500, "Something went wrong. Please try again.");
  }
}
