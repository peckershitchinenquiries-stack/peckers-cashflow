"use server";

import { revalidatePath } from "next/cache";
import {
  createServerSupabase,
  getSessionUser,
  getSessionUserAnyPassword,
} from "@/lib/supabase-server";
import { createAdminClient, isProvisioningConfigured } from "@/lib/supabase-admin";
import { findEmployeeForUser } from "@/lib/employee-lookup";
import {
  MIN_PASSWORD_LENGTH,
  normalizeContactEmail,
  validateContactEmail,
} from "@/lib/credentials";
import { sendEmail } from "@/lib/email";
import { buildContactEmailChangedEmail } from "@/lib/password-reset";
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

/**
 * The caller's current password, throttled, for account changes that must not
 * ride on an unlocked phone. Counted with the bank-details checks: it is the
 * same password being guessed, whichever form asks for it.
 */
async function confirmOwnPassword(
  account: { id: string; email: string },
  password: string | null | undefined,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!password) return { ok: false, error: "Enter your current password." };
  const ip = requestIp();
  const gate = await checkThrottle("bank_password", account.email, ip);
  if (!gate.allowed) return { ok: false, error: gate.message };
  const passwordOk = await verifyOwnPassword(account.email, password);
  await recordAttempt("bank_password", account.email, ip, passwordOk);
  if (!passwordOk) {
    await writeAudit({
      action: "own_password_check_failed",
      entity: "allowed_user",
      entity_id: account.id,
    });
    return { ok: false, error: "That password isn't right. Nothing was changed." };
  }
  return { ok: true };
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
 * Uses the service role because allowed_users writes are admin-only under RLS,
 * so an anon client would silently update 0 rows. Scoped strictly to the
 * caller's own row, so it can never touch anyone else's.
 *
 * Needs their password, and tells the OLD address: this mailbox can take over
 * the account, so a moment with someone's open phone must not be able to move it.
 */
export async function updateOwnContactEmail(input: {
  contact_email: string;
  current_password?: string | null;
}): Promise<{ ok: true; contact_email: string } | { ok: false; error: string }> {
  const user = await getSessionUser();
  if (!user || !user.email || !user.allowed) throw new Error("Not authorised");

  const problem = validateContactEmail(input.contact_email ?? "");
  if (problem) throw new Error(problem);
  const contactEmail = normalizeContactEmail(input.contact_email);

  const confirmed = await confirmOwnPassword(
    { id: user.allowed.id, email: user.email },
    input.current_password,
  );
  if (!confirmed.ok) return confirmed;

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
    // One message for every failure: "already used" would let anyone signed in
    // test which addresses belong to staff.
    console.error("[self] contact email update failed:", error.message);
    return { ok: false, error: "Could not save that address. Please check it, or ask your admin." };
  }

  await writeAudit({
    action: "update_own_contact_email",
    entity: "allowed_user",
    entity_id: user.allowed.id,
    changes: { contact_email: contactEmail },
  });

  const previous = normalizeContactEmail(user.allowed.contact_email ?? "");
  if (previous && previous !== contactEmail) {
    const { subject, html, text } = buildContactEmailChangedEmail({
      username: user.allowed.username,
    });
    const sent = await sendEmail({ recipients: [previous], subject, html, text });
    if (!sent.sent) console.error("[self] contact email change notice failed:", sent.reason);
  }

  revalidatePath("/employee/profile");
  revalidatePath("/manager/settings");
  return { ok: true, contact_email: contactEmail };
}

/**
 * Change the caller's OWN password: check the current one, set the new one and
 * release them from the forced-change screen, all here. The browser never says
 * "I changed it", so the flag can't be cleared without a real change.
 */
export async function changeOwnPassword(input: {
  current_password: string;
  new_password: string;
}): Promise<{ ok: true; flagCleared: boolean } | { ok: false; error: string }> {
  const user = await getSessionUserAnyPassword();
  if (!user || !user.email || !user.allowed) {
    return { ok: false, error: "You're signed out. Sign in and try again." };
  }
  const next = input.new_password ?? "";
  if (next.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `Use at least ${MIN_PASSWORD_LENGTH} characters` };
  }
  if (next === input.current_password) {
    return { ok: false, error: "Choose a password different from your current one." };
  }
  if (!isProvisioningConfigured()) {
    return { ok: false, error: "Password changes aren't set up on this server. Please ask your admin." };
  }

  const confirmed = await confirmOwnPassword(
    { id: user.allowed.id, email: user.email },
    input.current_password,
  );
  if (!confirmed.ok) return confirmed;

  const admin = createAdminClient();
  const { error } = await admin.auth.admin.updateUserById(user.id, { password: next });
  if (error) {
    console.error("[self] password change failed:", error.message);
    return {
      ok: false,
      error:
        error.code === "weak_password"
          ? "That password is too easy to guess. Choose a stronger one."
          : "Could not change your password. Please try again.",
    };
  }

  // By id, not ilike(email): `_`/`%` in an email would match other rows.
  const { error: flagErr } = await admin
    .from("allowed_users")
    .update({ must_change_password: false, temp_password: null })
    .eq("id", user.allowed.id);
  if (flagErr) console.error("[self] clearing must_change_password failed:", flagErr.message);

  // Supabase ends EVERY session when an admin call sets a password, which is
  // what signs out a stolen one. This device signs straight back in.
  const { error: signInErr } = await createServerSupabase().auth.signInWithPassword({
    email: user.email,
    password: next,
  });
  if (signInErr) console.error("[self] sign-in after password change failed:", signInErr.message);

  await writeAudit({
    action: "change_own_password",
    entity: "allowed_user",
    entity_id: user.allowed.id,
  });
  return { ok: true, flagCleared: !flagErr };
}
