import "server-only";
import { createServerSupabase, getSessionUserAnyPassword } from "@/lib/supabase-server";
import { createAdminClient, isProvisioningConfigured } from "@/lib/supabase-admin";

/**
 * Write an audit-log row. Best-effort: failures are logged but do not throw,
 * so they cannot block the user action that triggered them.
 *
 * Not a server action (it used to live in a "use server" file, which made it a
 * client-callable endpoint), and written with the service-role client because
 * crew may no longer insert audit rows themselves (migration 083). The actor
 * always comes from the verified session, never from the caller.
 */
export async function writeAudit(input: {
  action: string;
  entity: string;
  entity_id?: string | null;
  changes?: Record<string, unknown> | null;
}) {
  try {
    const user = await getSessionUserAnyPassword();
    const writer = isProvisioningConfigured() ? createAdminClient() : createServerSupabase();
    const { error } = await writer.from("audit_log").insert({
      actor_id: user?.id ?? null,
      actor_email: user?.email ?? null,
      action: input.action,
      entity: input.entity,
      entity_id: input.entity_id ?? null,
      changes: input.changes ?? null,
    });
    if (error) console.error("[audit] failed to write log:", error.message);
  } catch (err) {
    console.error("[audit] failed to write log:", err);
  }
}
