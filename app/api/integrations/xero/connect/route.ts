import type { NextRequest } from "next/server";
import {
  buildAuthorizeUrl,
  findLinkByToken,
  issueState,
  linkIsUsable,
  STATE_TTL_MS,
  XERO_SCOPES,
  xeroConfigMissing,
} from "@/lib/integrations/xero";
import { XERO_COOKIE_PATH, XERO_STATE_COOKIE, escapeHtml, xeroPage } from "@/lib/integrations/xero-pages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SCOPE_LABELS: Record<(typeof XERO_SCOPES)[number], string | null> = {
  offline_access: null,
  "accounting.settings.read": "Chart of accounts and tracking categories",
  "accounting.reports.profitandloss.read": "Profit &amp; loss report",
  "accounting.reports.balancesheet.read": "Balance sheet report",
  "accounting.reports.banksummary.read": "Bank balances",
  "accounting.banktransactions.read": "Bank transactions",
  "accounting.invoices.read": "Invoices and supplier bills",
  "accounting.contacts.read": "Supplier and customer names",
  "accounting.budgets.read": "Budgets",
};

// Public by design (excluded in middleware): the Xero owner is not a PMS user.
// The one-time link token is what authorises this, and it only ever leads to
// Xero's own approval screen.
export async function GET(req: NextRequest): Promise<Response> {
  try {
    return await handle(req);
  } catch (err) {
    console.error("[xero/connect]", err instanceof Error ? err.message : String(err));
    return xeroPage({
      title: "Something went wrong",
      status: 500,
      body: "<h1>Something went wrong</h1><p>The link couldn't be opened just now. Please try again in a few minutes, or let the PMS admin know.</p>",
    });
  }
}

async function handle(req: NextRequest): Promise<Response> {
  if (xeroConfigMissing().length) {
    return xeroPage({ title: "Not set up", status: 503, body: "<h1>Not set up yet</h1><p>The Xero connection isn't configured on the server. Please let the PMS admin know.</p>" });
  }

  const token = req.nextUrl.searchParams.get("t") ?? "";
  const link = token ? await findLinkByToken(token) : null;
  if (!link || !linkIsUsable(link)) {
    return xeroPage({
      title: "Link not valid",
      status: 410,
      body: "<h1>This link isn't valid any more</h1><p>It has expired, been replaced, or has already been used. Please ask the PMS admin for a new link.</p>",
    });
  }

  // WhatsApp and similar apps fetch links to build previews. Only a deliberate
  // click on the button below starts the Xero sign-in.
  if (req.nextUrl.searchParams.get("go") !== "1") {
    const items = XERO_SCOPES.map((s) => SCOPE_LABELS[s]).filter(Boolean).map((label) => `<li>${label}</li>`).join("");
    const next = `?t=${encodeURIComponent(token)}&go=1`;
    return xeroPage({
      title: "Connect Xero",
      body: `<h1>Connect Peckers' Xero to PMS</h1>
<p>This gives the Peckers management system <strong>read-only</strong> access, so it can include accounts figures in its reports. It can't create, change, pay or delete anything in Xero.</p>
<p>It will be able to read:</p>
<ul>${items}</ul>
<p class="small">Payroll and staff records are not included. You can remove access at any time in Xero under Settings → Connected apps.</p>
<a class="button" href="${escapeHtml(next)}">Continue to Xero</a>`,
    });
  }

  const state = await issueState(link.id);
  return new Response(null, {
    status: 302,
    headers: {
      Location: buildAuthorizeUrl(state),
      "Set-Cookie": `${XERO_STATE_COOKIE}=${state}; Path=${XERO_COOKIE_PATH}; Max-Age=${STATE_TTL_MS / 1000}; HttpOnly; Secure; SameSite=Lax`,
      "Cache-Control": "no-store",
    },
  });
}
