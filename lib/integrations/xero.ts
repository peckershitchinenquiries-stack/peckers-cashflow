import { getIntegrationsDb, integrationsConfigMissing } from "@/lib/integrations/db";
import { decryptSecret, encryptSecret, randomToken, sha256 } from "@/lib/integrations/crypto";

// Read-only by design: the owner approves exactly this list. Adding a scope
// later means asking her to approve a new link, so the likely-needed reports
// (balance sheet, budgets) are requested up front.
export const XERO_SCOPES = [
  "offline_access",
  "accounting.settings.read",
  "accounting.reports.profitandloss.read",
  "accounting.reports.balancesheet.read",
  "accounting.reports.banksummary.read",
  "accounting.banktransactions.read",
  "accounting.invoices.read",
  "accounting.contacts.read",
  "accounting.budgets.read",
] as const;

const AUTHORIZE_URL = "https://login.xero.com/identity/connect/authorize";
const TOKEN_URL = "https://identity.xero.com/connect/token";
const REVOKE_URL = "https://identity.xero.com/connect/revocation";
const CONNECTIONS_URL = "https://api.xero.com/connections";

export const LINK_TTL_DAYS = 7;
// Xero's authorisation code lives 5 minutes; a state older than this is a stale tab.
export const STATE_TTL_MS = 15 * 60 * 1000;
// Refresh slightly early so a token never expires mid-request.
const ACCESS_SKEW_MS = 2 * 60 * 1000;

export type XeroTenant = {
  tenantId: string;
  tenantName: string;
  tenantType: string;
  connectionId: string;
};

type TokenSet = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope?: string;
};

type ConnectionRow = {
  tenants: XeroTenant[];
  scopes: string;
  access_token_enc: string;
  refresh_token_enc: string;
  access_expires_at: string;
  connected_at: string;
  refreshed_at: string | null;
  last_checked_at: string | null;
  last_error: string | null;
};

export type XeroLinkRow = {
  id: string;
  expires_at: string;
  oauth_state: string | null;
  state_issued_at: string | null;
  used_at: string | null;
  revoked_at: string | null;
};

export class XeroReconnectRequired extends Error {}

export function xeroConfigMissing(): string[] {
  const missing = ["XERO_CLIENT_ID", "XERO_CLIENT_SECRET", "XERO_REDIRECT_URI", "XERO_TOKEN_KEY"].filter(
    (name) => !process.env[name],
  );
  return [...missing, ...integrationsConfigMissing()];
}

// Links and the callback must share one origin, or the state cookie set on the
// way out is not sent back on the way in.
export function xeroAppOrigin(): string {
  return new URL(process.env.XERO_REDIRECT_URI!).origin;
}

export function buildAuthorizeUrl(state: string): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: process.env.XERO_CLIENT_ID!,
    redirect_uri: process.env.XERO_REDIRECT_URI!,
    scope: XERO_SCOPES.join(" "),
    state,
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

function basicAuth(): string {
  const raw = `${process.env.XERO_CLIENT_ID}:${process.env.XERO_CLIENT_SECRET}`;
  return `Basic ${Buffer.from(raw).toString("base64")}`;
}

async function tokenRequest(body: Record<string, string>): Promise<TokenSet> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { Authorization: basicAuth(), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
    cache: "no-store",
  });
  const json = (await res.json().catch(() => ({}))) as Partial<TokenSet> & { error?: string };
  if (!res.ok || !json.access_token || !json.refresh_token) {
    const reason = json.error ?? `HTTP ${res.status}`;
    if (json.error === "invalid_grant") throw new XeroReconnectRequired(`Xero refused the token (${reason})`);
    throw new Error(`Xero token request failed: ${reason}`);
  }
  return json as TokenSet;
}

export function exchangeCode(code: string): Promise<TokenSet> {
  return tokenRequest({
    grant_type: "authorization_code",
    code,
    redirect_uri: process.env.XERO_REDIRECT_URI!,
  });
}

export async function fetchTenants(accessToken: string): Promise<XeroTenant[]> {
  const res = await fetch(CONNECTIONS_URL, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Xero connections request failed: HTTP ${res.status}`);
  const rows = (await res.json()) as Array<{ id: string; tenantId: string; tenantName: string; tenantType: string }>;
  return rows.map((r) => ({
    tenantId: r.tenantId,
    tenantName: r.tenantName,
    tenantType: r.tenantType,
    connectionId: r.id,
  }));
}

export function allowedTenantIds(): string[] {
  return (process.env.XERO_ALLOWED_TENANT_IDS ?? "")
    .split(",")
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean);
}

/** Expected organisations the current grant doesn't reach, so a lost store is reported, not skipped. */
export function missingTenantIds(tenants: XeroTenant[]): string[] {
  const connected = new Set(tenants.map((t) => t.tenantId.toLowerCase()));
  return allowedTenantIds().filter((id) => !connected.has(id));
}

/**
 * Keep only the organisations we expect, so a leaked connect link can't point
 * the integration at someone else's books. Unset means allow (and say so): the
 * ids are only known once the real organisation has been connected.
 */
export function permittedTenants(tenants: XeroTenant[]): XeroTenant[] {
  const allowed = allowedTenantIds();
  if (allowed.length === 0) {
    console.warn(
      "[xero] XERO_ALLOWED_TENANT_IDS is not set, so any organisation is accepted. Got:",
      tenants.map((t) => t.tenantId).join(", "),
    );
    return tenants;
  }
  const permitted = tenants.filter((t) => allowed.includes(t.tenantId.toLowerCase()));
  if (tenants.length > 0 && permitted.length === 0) {
    throw new Error("The approved Xero organisation is not on the allowed list (XERO_ALLOWED_TENANT_IDS).");
  }
  return permitted;
}

function expiresAt(tokens: TokenSet): string {
  return new Date(Date.now() + tokens.expires_in * 1000).toISOString();
}

// ── Connect links ────────────────────────────────────────────────────────────

export async function createConnectLink(createdBy: string): Promise<{ url: string; expiresAt: string }> {
  const db = getIntegrationsDb();
  const now = new Date();
  // Only one link may be live at a time, so an older one sent by mistake is dead.
  const { error: revokeErr } = await db
    .from("xero_connect_links")
    .update({ revoked_at: now.toISOString() })
    .is("used_at", null)
    .is("revoked_at", null);
  if (revokeErr) throw new Error(revokeErr.message);

  const token = randomToken();
  const expires = new Date(now.getTime() + LINK_TTL_DAYS * 86_400_000).toISOString();
  const { error } = await db
    .from("xero_connect_links")
    .insert({ token_hash: sha256(token), created_by: createdBy, expires_at: expires });
  if (error) throw new Error(error.message);

  return { url: `${xeroAppOrigin()}/api/integrations/xero/connect?t=${token}`, expiresAt: expires };
}

export function linkIsUsable(link: XeroLinkRow, now = Date.now()): boolean {
  return !link.used_at && !link.revoked_at && new Date(link.expires_at).getTime() > now;
}

export async function findLinkByToken(token: string): Promise<XeroLinkRow | null> {
  const { data, error } = await getIntegrationsDb()
    .from("xero_connect_links")
    .select("id, expires_at, oauth_state, state_issued_at, used_at, revoked_at")
    .eq("token_hash", sha256(token))
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as XeroLinkRow | null) ?? null;
}

export async function findLinkByState(state: string): Promise<XeroLinkRow | null> {
  const { data, error } = await getIntegrationsDb()
    .from("xero_connect_links")
    .select("id, expires_at, oauth_state, state_issued_at, used_at, revoked_at")
    .eq("oauth_state", state)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as XeroLinkRow | null) ?? null;
}

export async function issueState(linkId: string): Promise<string> {
  const state = randomToken();
  const { error } = await getIntegrationsDb()
    .from("xero_connect_links")
    .update({ oauth_state: state, state_issued_at: new Date().toISOString() })
    .eq("id", linkId);
  if (error) throw new Error(error.message);
  return state;
}

export async function completeConnection(linkId: string, code: string): Promise<{ tenants: XeroTenant[]; refused: XeroTenant[] }> {
  const tokens = await exchangeCode(code);
  // Lists every organisation this Xero user has approved for the app, not just the latest one.
  const approved = await fetchTenants(tokens.access_token);
  const tenants = permittedTenants(approved);
  const refused = approved.filter((t) => !tenants.includes(t));
  if (tenants.length === 0) throw new Error("No Xero organisation was selected on the approval screen.");

  const db = getIntegrationsDb();
  const now = new Date().toISOString();
  const { error } = await db.from("xero_connection").upsert({
    id: 1,
    tenants,
    scopes: tokens.scope ?? XERO_SCOPES.join(" "),
    access_token_enc: encryptSecret(tokens.access_token),
    refresh_token_enc: encryptSecret(tokens.refresh_token),
    access_expires_at: expiresAt(tokens),
    connected_at: now,
    connected_via_link: linkId,
    refreshed_at: null,
    last_checked_at: now,
    last_error: null,
    updated_at: now,
  });
  if (error) throw new Error(error.message);

  const { error: usedErr } = await db.from("xero_connect_links").update({ used_at: now }).eq("id", linkId);
  if (usedErr) throw new Error(usedErr.message);
  return { tenants, refused };
}

// ── The stored connection ────────────────────────────────────────────────────

async function readConnection(): Promise<ConnectionRow | null> {
  const { data, error } = await getIntegrationsDb()
    .from("xero_connection")
    .select(
      "tenants, scopes, access_token_enc, refresh_token_enc, access_expires_at, connected_at, refreshed_at, last_checked_at, last_error",
    )
    .eq("id", 1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as ConnectionRow | null) ?? null;
}

async function recordError(message: string): Promise<void> {
  await getIntegrationsDb()
    .from("xero_connection")
    .update({ last_error: message, last_checked_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", 1);
}

/**
 * Xero rotates the refresh token on every use and the old one dies, so two
 * concurrent refreshers would strand each other. The update is conditional on
 * the refresh token we read; whoever loses re-reads the winner's tokens.
 */
export async function getValidAccessToken(): Promise<{ accessToken: string; tenants: XeroTenant[] }> {
  const row = await readConnection();
  if (!row) throw new XeroReconnectRequired("Xero is not connected.");

  if (new Date(row.access_expires_at).getTime() - ACCESS_SKEW_MS > Date.now()) {
    return { accessToken: decryptSecret(row.access_token_enc), tenants: row.tenants };
  }

  let tokens: TokenSet;
  try {
    tokens = await tokenRequest({ grant_type: "refresh_token", refresh_token: decryptSecret(row.refresh_token_enc) });
  } catch (err) {
    const latest = await readConnection();
    if (latest && latest.refresh_token_enc !== row.refresh_token_enc) {
      return { accessToken: decryptSecret(latest.access_token_enc), tenants: latest.tenants };
    }
    await recordError(err instanceof Error ? err.message : String(err));
    throw err;
  }

  const now = new Date().toISOString();
  const { data, error } = await getIntegrationsDb()
    .from("xero_connection")
    .update({
      access_token_enc: encryptSecret(tokens.access_token),
      refresh_token_enc: encryptSecret(tokens.refresh_token),
      access_expires_at: expiresAt(tokens),
      refreshed_at: now,
      last_error: null,
      updated_at: now,
    })
    .eq("id", 1)
    .eq("refresh_token_enc", row.refresh_token_enc)
    .select("id");
  if (error) throw new Error(error.message);
  if (!data || data.length === 0) {
    const latest = await readConnection();
    if (!latest) throw new XeroReconnectRequired("Xero was disconnected during refresh.");
    return { accessToken: decryptSecret(latest.access_token_enc), tenants: latest.tenants };
  }
  return { accessToken: tokens.access_token, tenants: row.tenants };
}

export type XeroStatus =
  | { state: "not_configured"; missing: string[] }
  | { state: "not_connected"; pendingLinkExpiresAt: string | null }
  | {
      state: "connected";
      tenants: XeroTenant[];
      allowListSet: boolean;
      missingTenantIds: string[];
      connectedAt: string;
      refreshedAt: string | null;
      lastCheckedAt: string | null;
      lastError: string | null;
    };

export async function getXeroStatus(): Promise<XeroStatus> {
  const missing = xeroConfigMissing();
  if (missing.length) return { state: "not_configured", missing };

  const row = await readConnection();
  if (row) {
    return {
      state: "connected",
      tenants: row.tenants,
      allowListSet: allowedTenantIds().length > 0,
      missingTenantIds: missingTenantIds(row.tenants),
      connectedAt: row.connected_at,
      refreshedAt: row.refreshed_at,
      lastCheckedAt: row.last_checked_at,
      lastError: row.last_error,
    };
  }

  const { data, error } = await getIntegrationsDb()
    .from("xero_connect_links")
    .select("expires_at")
    .is("used_at", null)
    .is("revoked_at", null)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return { state: "not_connected", pendingLinkExpiresAt: (data as { expires_at: string } | null)?.expires_at ?? null };
}

export async function testXeroConnection(): Promise<XeroTenant[]> {
  try {
    const { accessToken } = await getValidAccessToken();
    const tenants = permittedTenants(await fetchTenants(accessToken));
    const now = new Date().toISOString();
    await getIntegrationsDb()
      .from("xero_connection")
      .update({ tenants, last_checked_at: now, last_error: null, updated_at: now })
      .eq("id", 1);
    return tenants;
  } catch (err) {
    if (!(err instanceof XeroReconnectRequired)) await recordError(err instanceof Error ? err.message : String(err));
    throw err;
  }
}

export async function disconnectXero(): Promise<{ revokedAtXero: boolean }> {
  const row = await readConnection();
  if (!row) return { revokedAtXero: false };

  let revokedAtXero = false;
  try {
    const res = await fetch(REVOKE_URL, {
      method: "POST",
      headers: { Authorization: basicAuth(), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: decryptSecret(row.refresh_token_enc) }).toString(),
      cache: "no-store",
    });
    revokedAtXero = res.ok;
  } catch {
    revokedAtXero = false;
  }

  const { error } = await getIntegrationsDb().from("xero_connection").delete().eq("id", 1);
  if (error) throw new Error(error.message);
  return { revokedAtXero };
}
