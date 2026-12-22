"use server";

import { revalidatePath } from "next/cache";
import { createServerSupabase, getSessionUser } from "@/lib/supabase-server";
import { createAdminClient, isProvisioningConfigured } from "@/lib/supabase-admin";
import { findEmployeeForUser } from "@/lib/employee-lookup";
import { normalizeContactEmail, validateContactEmail } from "@/lib/credentials";
import { verifyOwnPassword } from "@/lib/verify-password";
import { checkThrottle, recordAttempt, requestIp } from "@/lib/login-throttle";
import { writeAudit } from "@/lib/audit";

async function currentEmployee() {
  const user = await getSessionUser();
  if (!user || !user.allowed) throw new Error("Not authorised");
  const supabase = createServerSupabase();
  const employee = await findEmployeeForUser(supabase, user.id, user.email);
  if (!employee) throw new Error("No crew profile linked to your account");
  return { user, employeeId: employee.id, supabase };
}

const BANK_FIELDS = ["bank_account_name", "bank_name", "account_number", "sort_code"] as const;

/**
 * An employee updates their own contact + bank details. Changing a bank field
 * needs their password: someone holding an unlocked phone must not be able to
 * redirect the wages (migration 082 makes the bank columns server-write-only).
 */
export async function updateOwnProfile(input: {
  phone?: string | null;
  bank_account_name?: string | null;
  bank_name?: string | null;
  account_number?: string | null;
  sort_code?: string | null;
  current_password?: string | null;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { user, employeeId, supabase } = await currentEmployee();
  const next = {
    phone: input.phone?.trim() || null,
    bank_account_name: input.bank_account_name?.trim() || null,
    bank_name: input.bank_name?.trim() || null,
    account_number: input.account_number?.trim() || null,
    sort_code: input.sort_code?.trim() || null,
  };

  const { data: current, error: readErr } = await supabase
    .from("employees")
    .select("bank_account_name, bank_name, account_number, sort_code")
    .eq("id", employeeId)
    .maybeSingle();
  if (readErr || !current) throw new Error(readErr?.message ?? "Could not load your profile.");
  const bankChanged = BANK_FIELDS.some((f) => (current[f]?.trim() || null) !== next[f]);

  if (!bankChanged) {
    const { error } = await supabase.from("employees").update({ phone: next.phone }).eq("id", employeeId);
    if (error) throw new Error(error.message);
    await writeAudit({ action: "update_own_profile", entity: "employee", entity_id: employeeId });
    revalidatePath("/employee/profile");
    return { ok: true };
  }

  if (!input.current_password) {
    return { ok: false, error: "Enter your password to change your bank details." };
  }
  const ip = requestIp();
  const gate = await checkThrottle("bank_password", user.email, ip);
  if (!gate.allowed) return { ok: false, error: gate.message };
  const passwordOk = await verifyOwnPassword(user.email, input.current_password);
  await recordAttempt("bank_password", user.email, ip, passwordOk);
  if (!passwordOk) {
    await writeAudit({
      action: "bank_details_password_failed",
      entity: "employee",
      entity_id: employeeId,
    });
    return { ok: false, error: "That password isn't right. Your bank details were not changed." };
  }

  const writer = isProvisioningConfigured() ? createAdminClient() : supabase;
  const { error } = await writer.from("employees").update(next).eq("id", employeeId);
  if (error) throw new Error(error.message);

  // Which fields changed, never the values: the audit log is not the place for bank numbers.
  await writeAudit({
    action: "update_own_bank_details",
    entity: "employee",
    entity_id: employeeId,
    changes: { fields: BANK_FIELDS.filter((f) => (current[f]?.trim() || null) !== next[f]) },
  });

  revalidatePath("/employee/profile");
  return { ok: true };
}

/**
 * A manager or employee sets/updates their OWN password-reset address.
 *
 * Most existing staff predate migration 019 and have no contact_email, and the
 * admin won't know everyone's address — so the person themselves is often the
 * only one who can fill this in, and without it they can't self-reset.
 *
 * Same service-role trick as clearMustChangePassword below: allowed_users writes
 * are admin-only under RLS, so an anon client would silently update 0 rows.
 * Scoped strictly to the caller's own row (by their session email), so it can
 * never touch anyone else's.
 */
export async function updateOwnContactEmail(input: {
  contact_email: string;
}): Promise<{ ok: true; contact_email: string }> {
  const user = await getSessionUser();
  if (!user || !user.email || !user.allowed) throw new Error("Not authorised");

  const problem = validateContactEmail(input.contact_email ?? "");
  if (problem) throw new Error(problem);
  const contactEmail = normalizeContactEmail(input.contact_email);

  const client = isProvisioningConfigured()
    ? createAdminClient()
    : createServerSupabase();

  // Scoped by primary key, not `.ilike("email", ...)`: this write bypasses RLS,
  // and `_`/`%` are LIKE wildcards, so an address containing one could match
  // rows beyond the caller's own. The id is already in hand — use it.
  const { error } = await client
    .from("allowed_users")
    .update({ contact_email: contactEmail })
    .eq("id", user.allowed.id);

  if (error) {
    if (error.code === "23505") {
      throw new Error(
        "That email is already used by another account. Please use your own address.",
      );
    }
    throw new Error(error.message);
  }

  await writeAudit({
    action: "update_own_contact_email",
    entity: "allowed_user",
    entity_id: user.allowed.id,
    changes: { contact_email: contactEmail },
  });

  revalidatePath("/employee/profile");
  revalidatePath("/manager/settings");
  return { ok: true, contact_email: contactEmail };
}

/**
 * Clear the must-change-password flag after a user changes their own password.
 *
 * allowed_users writes are admin-only under RLS, so a manager/employee clearing
 * their OWN flag with the anon client would silently affect 0 rows — leaving
 * must_change_password=true and trapping them on /change-password. We use the
 * service-role client, scoped strictly to the authenticated user's own email,
 * to bypass RLS for this one safe self-update. Falls back to the RLS client
 * (works for admins) if provisioning isn't configured.
 */
export async function clearMustChangePassword() {
  const user = await getSessionUser();
  if (!user || !user.allowed) return { ok: false };
  try {
    const client = isProvisioningConfigured()
      ? createAdminClient()
      : createServerSupabase();
    // By id, not ilike(email): `_`/`%` in an email would match other rows.
    const { error } = await client
      .from("allowed_users")
      .update({ must_change_password: false, temp_password: null })
      .eq("id", user.allowed.id);
    if (error) throw new Error(error.message);
  } catch (err) {
    console.error("[self] clearMustChangePassword failed:", err);
    return { ok: false };
  }
  return { ok: true };
}
