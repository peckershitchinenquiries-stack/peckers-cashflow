const supabaseOrigin = process.env.NEXT_PUBLIC_SUPABASE_URL
  ? new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).origin
  : "";

// Report-only: browsers log what this WOULD block to the console and block
// nothing. 'unsafe-inline' stays because Next and app/layout.tsx use inline
// scripts; a strict policy needs a nonce on each of them first.
const cspReportOnly = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${supabaseOrigin}`,
  "font-src 'self' data:",
  `connect-src 'self' ${supabaseOrigin} ${supabaseOrigin.replace(/^https/, "wss")}`,
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join("; ");

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Tree-shake heavy barrel imports so routes only ship what they use.
  // recharts is large; this keeps it out of shared chunks and trims the
  // analytics bundle considerably.
  experimental: {
    optimizePackageImports: ["recharts"],
  },
  // Baseline browser hardening. The Xero pages set their own stricter headers.
  async headers() {
    return [
      {
        source: "/((?!api/integrations/xero/).*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          // No includeSubDomains: other subdomains are not this app's decision.
          { key: "Strict-Transport-Security", value: "max-age=63072000" },
          { key: "Content-Security-Policy-Report-Only", value: cspReportOnly },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "microphone=(), payment=(), usb=(), geolocation=(self)",
          },
        ],
      },
    ];
  },
};

module.exports = nextConfig;


