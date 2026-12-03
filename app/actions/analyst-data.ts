"use server";

import { getSessionUser } from "@/lib/supabase-server";
import { runAnalystTool } from "@/lib/analyst/data";
import type { AnalystResult } from "@/lib/analyst/data/types";

// Same guard as app/actions/xero.ts: admins only, and not while on a temp password.
async function isAdmin(): Promise<boolean> {
  const me = await getSessionUser();
  return me?.allowed?.role === "admin" && me.allowed.must_change_password !== true;
}

export async function runAnalystToolAction(
  name: string,
  input: Record<string, unknown>,
): Promise<AnalystResult<unknown>> {
  if (!(await isAdmin())) return { ok: false, tool: name, error: "Only an admin can run the analyst data tools." };
  return runAnalystTool(name, input);
}
