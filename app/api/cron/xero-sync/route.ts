// =============================================================
// Xero data sync → Pro project, schema `integrations`.
//
// Triggered by cron-job.org (nightly ~02:00 Europe/London) and by hand for the
// history backfill. Not Vercel cron.
//
// Auth: `Authorization: Bearer <CRON_SECRET>` only. No ?secret= fallback, so the
// secret never lands in access logs.
//
//   GET /api/cron/xero-sync                         nightly (mode=daily)
//   GET /api/cron/xero-sync?mode=backfill&from=2024-01-01&to=2024-12-31
//   optional &parts=bills,bank_transactions,bank_balances,pnl
//
// A backfill that runs out of time answers status "partial" with resumeFrom;
// call again with from=<resumeFrom> and the same to.
//
// Env: CRON_SECRET, the XERO_* and VM_SUPABASE_SERVICE_ROLE_KEY vars, plus
// RESEND_API_KEY and XERO_ALERT_EMAIL / ALERT_EMAIL_TO for failure emails.
// =============================================================

import { NextResponse } from "next/server";
import { ALL_SYNC_PARTS, isIsoDay, sync, type SyncMode, type SyncPart } from "@/lib/integrations/xero-sync";
import { xeroConfigMissing } from "@/lib/integrations/xero";

export const dynamic = "force-dynamic";
// Must stay in step with SYNC_MAX_DURATION_S; the sync stops starting work ~50s before this.
export const maxDuration = 300;

function authorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return (req.headers.get("authorization") ?? "") === `Bearer ${secret}`;
}

function bad(error: string, status = 400) {
  return NextResponse.json({ ok: false, error }, { status });
}

async function handle(req: Request) {
  if (!authorized(req)) return bad("Unauthorized", 401);

  const missing = xeroConfigMissing();
  if (missing.length) return bad(`Not configured: ${missing.join(", ")}`, 503);

  const params = new URL(req.url).searchParams;
  const mode = (params.get("mode") ?? "daily") as SyncMode;
  if (mode !== "daily" && mode !== "backfill") return bad("mode must be daily or backfill");

  let parts: SyncPart[] = ALL_SYNC_PARTS;
  const partsParam = params.get("parts");
  if (partsParam) {
    const requested = partsParam.split(",").map((p) => p.trim()).filter(Boolean);
    const unknown = requested.filter((p) => !ALL_SYNC_PARTS.includes(p as SyncPart));
    if (unknown.length) return bad(`Unknown parts: ${unknown.join(", ")}. Use ${ALL_SYNC_PARTS.join(", ")}.`);
    parts = requested as SyncPart[];
  }

  let range: { from: string; to: string } | null = null;
  if (mode === "backfill") {
    const from = params.get("from");
    const to = params.get("to");
    if (!isIsoDay(from) || !isIsoDay(to) || from > to) return bad("backfill needs from and to as YYYY-MM-DD, with from <= to");
    range = { from, to };
  }

  try {
    const result = await sync(range, mode, parts);
    const status = result.status === "failed" ? 500 : result.status === "skipped" ? 409 : 200;
    return NextResponse.json({ ok: result.status === "success" || result.status === "partial", ...result }, { status });
  } catch (err) {
    return bad(err instanceof Error ? err.message : String(err), 500);
  }
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
