"use server";

import { revalidatePath } from "next/cache";
import { getSessionUser } from "@/lib/supabase-server";
import {
  XeroReconnectRequired,
  createConnectLink,
  disconnectXero,
  testXeroConnection,
  xeroConfigMissing,
} from "@/lib/integrations/xero";
import { fetchXeroPreview, type XeroPreview } from "@/lib/integrations/xero-preview";

type Result<T> = ({ ok: true } & T) | { ok: false; error: string };

async function requireAdmin(): Promise<string | null> {
  const me = await getSessionUser();
  if (me?.allowed?.role !== "admin" || me.allowed.must_change_password === true) return null;
  return me.email ?? me.allowed.email ?? "admin";
}

function failure(err: unknown): { ok: false; error: string } {
  if (err instanceof XeroReconnectRequired) {
    return { ok: false, error: `${err.message} Create a new connect link and ask the Xero owner to approve it again.` };
  }
  console.error("[xero]", err);
  return { ok: false, error: "Something went wrong with the Xero connection. Please try again." };
}

export async function createXeroConnectLinkAction(): Promise<Result<{ url: string; expiresAt: string }>> {
  const admin = await requireAdmin();
  if (!admin) return { ok: false, error: "Only an admin can create a Xero connect link." };
  const missing = xeroConfigMissing();
  if (missing.length) return { ok: false, error: `Not configured: ${missing.join(", ")}` };
  try {
    const link = await createConnectLink(admin);
    revalidatePath("/settings");
    return { ok: true, ...link };
  } catch (err) {
    return failure(err);
  }
}

export async function testXeroConnectionAction(): Promise<Result<{ tenants: string[] }>> {
  if (!(await requireAdmin())) return { ok: false, error: "Only an admin can test the Xero connection." };
  try {
    const tenants = await testXeroConnection();
    revalidatePath("/settings");
    return { ok: true, tenants: tenants.map((t) => t.tenantName) };
  } catch (err) {
    revalidatePath("/settings");
    return failure(err);
  }
}

export async function disconnectXeroAction(): Promise<Result<{ revokedAtXero: boolean }>> {
  if (!(await requireAdmin())) return { ok: false, error: "Only an admin can disconnect Xero." };
  try {
    const result = await disconnectXero();
    revalidatePath("/settings");
    return { ok: true, ...result };
  } catch (err) {
    return failure(err);
  }
}

export async function previewXeroDataAction(): Promise<Result<{ preview: XeroPreview }>> {
  if (!(await requireAdmin())) return { ok: false, error: "Only an admin can preview Xero data." };
  try {
    return { ok: true, preview: await fetchXeroPreview() };
  } catch (err) {
    return failure(err);
  }
}
