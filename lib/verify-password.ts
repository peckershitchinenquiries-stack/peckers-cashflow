import "server-only";
import { createClient } from "@supabase/supabase-js";

// Re-checks the signed-in person's own password, for actions that must not
// ride on an unlocked phone alone. Uses a throwaway client so the caller's
// session cookies are never touched, and closes only the session it opened.
export async function verifyOwnPassword(email: string, password: string): Promise<boolean> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey || !email || !password) return false;

  const probe = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { data, error } = await probe.auth.signInWithPassword({ email, password });
  if (error || !data.session) return false;
  await probe.auth.signOut({ scope: "local" }).catch(() => undefined);
  return true;
}
