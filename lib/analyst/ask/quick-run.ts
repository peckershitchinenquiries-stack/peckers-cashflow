import "server-only";
import type { ToolUse } from "@/lib/ai/agent";
import {
  acquireConversationLock,
  appendMessages,
  conversationExists,
  createConversation,
  lockHolder,
  releaseConversationLock,
  type Asker,
} from "./chats";
import { weekContext } from "./prompts";
import { findQuick, renderQuick } from "./quick-answers";
import { cachedRun, toolKind } from "./tools";

/**
 * Answers a quick question by code: runs its fixed tool calls (through the
 * cache) and saves a normal Q&A pair with no provider, no model and no cost.
 */
export async function runQuickAnswer(admin: Asker, quickId: string, conversationId: string | null): Promise<{ conversationId: string } | { error: string }> {
  const def = findQuick(quickId);
  if (!def) return { error: "Unknown quick question." };
  if (conversationId && !(await conversationExists(conversationId))) return { error: "That conversation no longer exists." };
  const convId = conversationId ?? (await createConversation(def.label, admin));

  const lock = await acquireConversationLock(convId, admin);
  if (!lock) {
    const who = await lockHolder(convId);
    return { error: `${who ?? "Another admin"} is asking in this conversation right now. Wait for that answer, or start a new chat.` };
  }
  try {
    const w = weekContext();
    const calls = def.calls(w);
    const used: ToolUse[] = [];
    const results = await Promise.all(
      calls.map(async (c) => {
        const started = Date.now();
        const kind = toolKind(c.tool);
        if (!kind) return { ok: false as const, tool: c.tool, error: `Unknown tool "${c.tool}".` };
        const { result, cached } = await cachedRun(c.tool, kind, c.input);
        used.push({ name: c.tool, ok: result.ok, ms: Date.now() - started, cached, input: c.input, quick: def.id });
        return result;
      }),
    );
    await appendMessages(convId, [
      { role: "user", content: def.label, status: "complete", by: admin, toolsUsed: [{ name: "quick", ok: true, ms: 0, cached: false, input: {}, quick: def.id }] },
      { role: "assistant", content: renderQuick(def, results, w), status: "complete", by: admin, toolsUsed: used },
    ]);
    return { conversationId: convId };
  } finally {
    await releaseConversationLock(convId, lock).catch(() => undefined);
  }
}
