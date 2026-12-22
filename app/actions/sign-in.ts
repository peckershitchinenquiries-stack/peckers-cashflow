"use server";

import { getSessionUserAnyPassword } from "@/lib/supabase-server";
import { checkThrottle, recordAttempt, requestIp } from "@/lib/login-throttle";

type Verdict = { ok: true } | { ok: false; error: string };

/** Asked by the login form before it sends the password to Supabase. */
export async function checkSignIn(email: string): Promise<Verdict> {
  const verdict = await checkThrottle("login", email, requestIp());
  return verdict.allowed ? { ok: true } : { ok: false, error: verdict.message };
}

/**
 * Told by the login form how the attempt went. A claimed success is only
 * recorded once the session cookie proves it. A claimed failure can't be
 * proven, so it is recorded only while this network is under its cap: a flood
 * of fake reports can lock out nobody but the sender.
 */
export async function reportSignIn(email: string, succeeded: boolean): Promise<void> {
  const ip = requestIp();
  if (succeeded) {
    const user = await getSessionUserAnyPassword();
    if (user?.email && user.email.toLowerCase() === email.trim().toLowerCase()) {
      await recordAttempt("login", email, ip, true);
    }
    return;
  }
  const verdict = await checkThrottle("login", email, ip);
  if (verdict.allowed) await recordAttempt("login", email, ip, false);
}
