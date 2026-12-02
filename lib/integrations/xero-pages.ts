// Plain pages for the Xero owner, who is not a PMS user and never sees the app shell.

export const XERO_STATE_COOKIE = "xero_oauth_state";
export const XERO_COOKIE_PATH = "/api/integrations/xero";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function xeroPage(
  { title, body, status = 200 }: { title: string; body: string; status?: number },
): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · Peckers PMS</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f5f2; --card:#fff; --text:#1c1b19; --muted:#6b6862; --accent:#13b5ea; --line:#e4e1da; }
  @media (prefers-color-scheme: dark) { :root { --bg:#141414; --card:#1e1e1e; --text:#f1efe9; --muted:#a39f97; --line:#2e2e2e; } }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:16px; background:var(--bg); color:var(--text);
         font:16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { width:100%; max-width:460px; background:var(--card); border:1px solid var(--line); border-radius:14px; padding:28px 24px; }
  h1 { font-size:1.3rem; margin:0 0 12px; }
  p, li { color:var(--muted); margin:0 0 12px; }
  ul { padding-left:20px; margin:0 0 16px; }
  strong { color:var(--text); }
  a.button { display:block; text-align:center; background:var(--accent); color:#fff; text-decoration:none; font-weight:600;
             padding:12px 16px; border-radius:10px; margin-top:20px; }
  .small { font-size:.85rem; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    },
  });
}
