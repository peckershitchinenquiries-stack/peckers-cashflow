import "server-only";
import { headers } from "next/headers";
import { createAdminClient, isProvisioningConfigured } from "@/lib/supabase-admin";

// Sliding window: N failures inside WINDOW_MS block further tries until the
// oldest of them ages out. Keyed per account FROM ONE device/network, so a
// colleague guessing at the till can't lock a manager out everywhere else.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS_PER_ACCOUNT = 5;
const MAX_FAILS_PER_IP = 20;

// password_reset counts every request, found or not: "failed" just means asked.
export type AttemptKind = "login" | "bank_password" | "password_reset";

export type ThrottleVerdict = { allowed: true } | { allowed: false; retryInMinutes: number; message: string };

type Row = { ip: string | null; succeeded: boolean; created_at: string };

export function requestIp(): string | null {
  const h = headers();
  // Vercel overwrites both with the real client address, so neither is spoofable there.
  return h.get("x-real-ip") ?? h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
}

export function normalizeAttemptEmail(email: string): string | null {
  const e = (email ?? "").trim().toLowerCase();
  return e && e.length <= 254 && e.includes("@") ? e : null;
}

function lockedVerdict(failTimes: number[], max: number): ThrottleVerdict | null {
  if (failTimes.length < max) return null;
  const sorted = [...failTimes].sort((a, b) => a - b);
  const freesAt = sorted[sorted.length - max] + WINDOW_MS;
  const minutes = Math.max(1, Math.ceil((freesAt - Date.now()) / 60_000));
  return {
    allowed: false,
    retryInMinutes: minutes,
    message: `Too many wrong passwords. Please wait ${minutes} minute${minutes === 1 ? "" : "s"} and try again.`,
  };
}

async function recentRows(kind: AttemptKind, email: string, ip: string | null): Promise<{ byEmail: Row[]; byIp: Row[] } | null> {
  if (!isProvisioningConfigured()) return null;
  const since = new Date(Date.now() - WINDOW_MS).toISOString();
  const admin = createAdminClient();
  const query = (column: "email" | "ip", value: string) =>
    admin
      .from("login_attempts")
      .select("ip, succeeded, created_at")
      .eq("kind", kind)
      .eq(column, value)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(200);
  const [emailRes, ipRes] = await Promise.all([query("email", email), ip ? query("ip", ip) : null]);
  const error = emailRes.error ?? ipRes?.error;
  if (error) {
    // Fail open: a missing table or outage must never stop people signing in.
    console.error("[login-throttle] lookup failed:", error.message);
    return null;
  }
  return { byEmail: (emailRes.data ?? []) as Row[], byIp: (ipRes?.data ?? []) as Row[] };
}

function failuresSinceLastSuccess(rows: Row[], ip?: string | null): number[] {
  const out: number[] = [];
  for (const r of rows) {
    if (r.succeeded) break;
    if (ip !== undefined && r.ip !== ip) continue;
    out.push(Date.parse(r.created_at));
  }
  return out;
}

export async function checkThrottle(kind: AttemptKind, emailRaw: string, ip: string | null): Promise<ThrottleVerdict> {
  const email = normalizeAttemptEmail(emailRaw);
  if (!email) return { allowed: true };
  const rows = await recentRows(kind, email, ip);
  if (!rows) return { allowed: true };
  // Bank changes come from an already signed-in session, so locking the whole
  // account harms only its owner, and stops a thief hopping Wi-Fi to mobile data.
  const accountFails = failuresSinceLastSuccess(rows.byEmail, kind === "bank_password" ? undefined : ip);
  const ipFails = rows.byIp.filter((r) => !r.succeeded).map((r) => Date.parse(r.created_at));
  return (
    lockedVerdict(accountFails, MAX_FAILS_PER_ACCOUNT) ??
    lockedVerdict(ipFails, MAX_FAILS_PER_IP) ?? { allowed: true }
  );
}

export async function recordAttempt(kind: AttemptKind, emailRaw: string, ip: string | null, succeeded: boolean) {
  const email = normalizeAttemptEmail(emailRaw);
  if (!email || !isProvisioningConfigured()) return;
  try {
    const { error } = await createAdminClient().from("login_attempts").insert({ kind, email, ip, succeeded });
    if (error) console.error("[login-throttle] record failed:", error.message);
  } catch (err) {
    console.error("[login-throttle] record failed:", err);
  }
}
