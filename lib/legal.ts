// Company details shown on /privacy and /support. A null renders as a visible
// [PLACEHOLDER], so a missing detail can't go live unnoticed.
export const LEGAL = {
  companyName: "PECKERS LTD",
  tradingName: "Peckers",
  contactEmail: "hitchin@peckerschicken.co.uk" as string | null,
  registeredAddress: "164 Bedford Road, Kempston, Bedford, England, MK42 8BH" as string | null,
  companyNumber: "17343348" as string | null,
  // The store companies under PECKERS LTD; staff are employed by one of these.
  groupCompanies: ["Chandarana Foods Ltd", "Peckers Stevenage Ltd"],
  policyUpdated: "24 December 2026",
  retentionYears: 6,
} as const;
