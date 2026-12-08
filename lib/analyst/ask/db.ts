import "server-only";
import { createClient } from "@supabase/supabase-js";
import { integrationsConfigMissing } from "@/lib/integrations/db";

// The `analyst` schema lives in the Pro project beside `integrations`, never in
// PMS. Same service-role pattern as lib/integrations/db.ts.
export function getAnalystDb() {
  const missing = integrationsConfigMissing();
  if (missing.length) throw new Error(`Analyst database not configured: ${missing.join(", ")}`);
  return createClient(process.env.NEXT_PUBLIC_VM_SUPABASE_URL!, process.env.VM_SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "analyst" },
    // Locks, caps and chat rows change constantly; Next's data cache must never serve one.
    global: { fetch: (input, init) => fetch(input, { ...init, cache: "no-store" }) },
  });
}

export function dbFail(what: string, error: { message: string } | null): never {
  const hint = error?.message?.includes("schema") ? ' Has 003_analyst_ask.sql been run and "analyst" added to the exposed schemas?' : "";
  throw new Error(`${what} failed: ${error?.message ?? "unknown error"}.${hint}`);
}
