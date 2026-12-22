import { ZERO_USAGE } from "@/lib/ai/types";
import {
  collectBrief,
  composeBrief,
  composeOutcomeBrief,
  logBriefUsage,
  outcomeOf,
  renderBriefTables,
  weekLabel,
  writeWording,
  type WordingOutcome,
} from "@/lib/analyst/ask/brief";
import { wordingBlock, type Outcome } from "@/lib/analyst/ask/brief-outcome";
import { finishBrief, startBrief } from "@/lib/analyst/ask/chats";
import { weekContext } from "@/lib/analyst/ask/prompts";
import { currentAdmin, jsonError, ndjsonResponse, prepareModel } from "@/lib/analyst/ask/run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(): Promise<Response> {
  const admin = await currentAdmin();
  if (!admin) return jsonError(403, "Only an admin can generate a brief.");

  try {
    // The tables need no model, so a brief is still produced (without a
    // summary) when the Claude key is not set.
    const model = await prepareModel(admin, "brief");
    const ready = "reason" in model ? null : model;

    const week = weekContext();
    const started = await startBrief(week.lastWorkWeek.start, admin);
    if ("busyBy" in started) {
      return jsonError(409, `${started.busyBy} is already generating the brief for this week. It will appear here when it's done.`);
    }
    const briefId = started.id;
    const t0 = Date.now();

    return ndjsonResponse(async (emit, signal) => {
      let toolsUsed: Awaited<ReturnType<typeof collectBrief>>["toolsUsed"] = [];
      try {
        emit({ type: "meta", provider: ready?.provider ?? null, model: ready?.model ?? null, briefId });
        const collected = await collectBrief(week, emit);
        toolsUsed = collected.toolsUsed;
        const tables = renderBriefTables(week, collected);

        // The outcome is pure code; if it ever throws, the tables alone are still saved.
        let outcome: Outcome | null = null;
        let outcomeError: string | null = null;
        try {
          outcome = outcomeOf(week, collected);
        } catch (err) {
          outcomeError = err instanceof Error ? err.message : String(err);
        }

        if (signal.aborted) {
          const content = outcome
            ? composeOutcomeBrief(week, outcome, tables, { headline: null, insights: {}, dropped: 0, note: "AI wording not used: it was stopped." }, { provider: null, model: null })
            : composeBrief(tables, { text: null, note: "No AI summary: it was stopped." });
          await finishBrief(briefId, { content, status: "stopped", provider: null, model: null, toolsUsed });
          return;
        }

        const skipped = (why: string): WordingOutcome => ({ headline: null, insights: {}, dropped: 0, note: `AI wording not used: ${why}.`, usage: { ...ZERO_USAGE }, ms: 0, error: null });
        let wording: WordingOutcome;
        if (!outcome) wording = skipped(`the outcome could not be built (${outcomeError})`);
        else if (!ready) wording = skipped("reason" in model ? model.reason.replace(/\.$/, "") : "no provider");
        else {
          emit({ type: "tool", name: "wording", status: "running", label: "Writing the headline and insights" });
          wording = await writeWording(ready, wordingBlock(outcome, weekLabel(week)), outcome.insights.map((i) => i.id), signal);
          emit({ type: "tool", name: "wording", status: wording.error ? "error" : "done", label: "Writing the headline and insights" });
        }
        const content = outcome
          ? composeOutcomeBrief(week, outcome, tables, wording, { provider: ready?.provider ?? null, model: ready?.model ?? null })
          : composeBrief(tables, { text: null, note: wording.note });
        const usedAi = Boolean(wording.headline || Object.keys(wording.insights).length);
        const latencyMs = Date.now() - t0;

        await finishBrief(briefId, {
          content,
          status: "complete",
          error: null,
          provider: ready?.provider ?? null,
          model: ready && usedAi ? ready.model : null,
          toolsUsed,
        });
        const costUsd = ready && outcome ? await logBriefUsage({ ready, admin, briefId, wording, toolsUsed, latencyMs }) : 0;
        emit({
          type: "done",
          status: "complete",
          error: null,
          content,
          model: ready?.model ?? "",
          usage: wording.usage,
          costUsd,
          rounds: ready && outcome ? 1 : 0,
          toolsUsed,
        });
      } catch (err) {
        await finishBrief(briefId, {
          content: "",
          status: "error",
          error: err instanceof Error ? err.message : String(err),
          provider: ready?.provider ?? null,
          model: ready?.model ?? null,
          toolsUsed,
        }).catch(() => undefined);
        throw err;
      }
    });
  } catch (err) {
    console.error("[ask/brief]", err);
    return jsonError(500, "Something went wrong. Please try again.");
  }
}
