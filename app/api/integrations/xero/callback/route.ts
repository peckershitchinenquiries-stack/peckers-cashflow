import type { NextRequest } from "next/server";
import {
  STATE_TTL_MS,
  completeConnection,
  findLinkByState,
  linkIsUsable,
  xeroConfigMissing,
} from "@/lib/integrations/xero";
import { sameSecret } from "@/lib/secret-compare";
import { XERO_COOKIE_PATH, XERO_STATE_COOKIE, escapeHtml, xeroPage } from "@/lib/integrations/xero-pages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function withClearedCookie(res: Response): Response {
  res.headers.append("Set-Cookie", `${XERO_STATE_COOKIE}=; Path=${XERO_COOKIE_PATH}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
  return res;
}

const ASK_AGAIN = "<p>Please open the link you were sent again and try once more. If it still doesn't work, let the PMS admin know.</p>";

// Public by design (excluded in middleware): Xero sends the owner's browser
// here. The state must match both the cookie set on this browser and a live
// one-time link, so a code can't be injected from anywhere else.
export async function GET(req: NextRequest): Promise<Response> {
  if (xeroConfigMissing().length) {
    return xeroPage({ title: "Not set up", status: 503, body: "<h1>Not set up yet</h1><p>The Xero connection isn't configured on the server.</p>" });
  }

  const params = req.nextUrl.searchParams;
  if (params.get("error")) {
    // A cancelled approval leaves the link usable, so she can simply try again.
    return withClearedCookie(
      xeroPage({ title: "Not connected", body: `<h1>Xero was not connected</h1><p>The approval was cancelled, so nothing was shared.</p>${ASK_AGAIN}` }),
    );
  }

  const state = params.get("state") ?? "";
  const code = params.get("code") ?? "";
  const cookieState = req.cookies.get(XERO_STATE_COOKIE)?.value ?? "";
  if (!state || !code || !cookieState || !sameSecret(state, cookieState)) {
    return withClearedCookie(
      xeroPage({ title: "Couldn't connect", status: 400, body: `<h1>That didn't work</h1><p>The sign-in couldn't be matched to this browser. This can happen if the page was opened on a different device or took too long.</p>${ASK_AGAIN}` }),
    );
  }

  try {
    const link = await findLinkByState(state);
    const issuedAt = link?.state_issued_at ? new Date(link.state_issued_at).getTime() : 0;
    if (!link || !linkIsUsable(link) || Date.now() - issuedAt > STATE_TTL_MS) {
      return withClearedCookie(
        xeroPage({ title: "Link not valid", status: 410, body: "<h1>This link isn't valid any more</h1><p>It has expired or has already been used. Please ask the PMS admin for a new link.</p>" }),
      );
    }

    const { tenants, refused } = await completeConnection(link.id, code);
    const list = (orgs: typeof tenants) => orgs.map((t) => `<li><strong>${escapeHtml(t.tenantName)}</strong></li>`).join("");
    const refusedNote = refused.length
      ? `<p>These were approved but are not on PMS's list, so they are not being read. Please let the PMS admin know:</p><ul>${list(refused)}</ul>`
      : "";
    return withClearedCookie(
      xeroPage({
        title: "Connected",
        body: `<h1>✓ Connected</h1><p>Thank you. PMS now has read-only access to:</p><ul>${list(tenants)}</ul>${refusedNote}<p>You can close this page.</p>`,
      }),
    );
  } catch (err) {
    console.error("[xero/callback]", err instanceof Error ? err.message : String(err));
    return withClearedCookie(
      xeroPage({ title: "Couldn't connect", status: 502, body: `<h1>Something went wrong</h1><p>Xero didn't complete the connection.</p>${ASK_AGAIN}` }),
    );
  }
}
