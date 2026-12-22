/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Tree-shake heavy barrel imports so routes only ship what they use.
  // recharts is large; this keeps it out of shared chunks and trims the
  // analytics bundle considerably.
  experimental: {
    optimizePackageImports: ["recharts"],
  },
  // Baseline browser hardening. No CSP yet: a strict one needs testing against
  // every page first. The Xero pages set their own stricter headers.
  async headers() {
    return [
      {
        source: "/((?!api/integrations/xero/).*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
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


