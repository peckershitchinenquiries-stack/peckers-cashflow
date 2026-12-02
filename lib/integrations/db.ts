import { createClient } from "@supabase/supabase-js";

// The integrations schema lives in the Pro (VM) project, never in PMS. The
// service key is server-only; the anon key has no grants on this schema.
export function integrationsConfigMissing(): string[] {
  const missing: string[] = [];
  if (!process.env.NEXT_PUBLIC_VM_SUPABASE_URL) missing.push("NEXT_PUBLIC_VM_SUPABASE_URL");
  if (!process.env.VM_SUPABASE_SERVICE_ROLE_KEY) missing.push("VM_SUPABASE_SERVICE_ROLE_KEY");
  return missing;
}

export function getIntegrationsDb() {
  const missing = integrationsConfigMissing();
  if (missing.length) throw new Error(`Integrations database not configured: ${missing.join(", ")}`);
  return createClient(
    process.env.NEXT_PUBLIC_VM_SUPABASE_URL!,
    process.env.VM_SUPABASE_SERVICE_ROLE_KEY!,
    {
      auth: { persistSession: false, autoRefreshToken: false },
      db: { schema: "integrations" },
      // Token rows change on every refresh; Next's data cache must never serve one.
      global: { fetch: (input, init) => fetch(input, { ...init, cache: "no-store" }) },
    },
  );
}
