import { getValidAccessToken, type XeroTenant } from "@/lib/integrations/xero";

// A read-only look at what the connected organisation(s) hold, so the nightly
// sync can be designed around the real books. Nothing here is stored.

const API = "https://api.xero.com/api.xro/2.0";

export type PreviewSection<T> = { ok: true; data: T } | { ok: false; error: string };

export type ReportLine = { section: string; label: string; value: string; total: boolean };

export type TenantPreview = {
  tenantName: string;
  organisation: PreviewSection<{
    name: string;
    legalName: string | null;
    baseCurrency: string | null;
    organisationType: string | null;
    financialYearEnd: string | null;
    createdInXero: string | null;
    periodLockDate: string | null;
  }>;
  history: PreviewSection<{ earliestBankTransaction: string | null; earliestBill: string | null }>;
  trackingCategories: PreviewSection<Array<{ name: string; status: string; options: string[] }>>;
  accounts: PreviewSection<{ total: number; byClass: Array<{ cls: string; count: number }>; names: Array<{ cls: string; code: string | null; name: string }> }>;
  profitAndLoss: PreviewSection<{ period: string; lines: ReportLine[] }>;
  bankBalances: PreviewSection<Array<{ account: string; closing: string }>>;
  latestBills: PreviewSection<Array<{ supplier: string; date: string | null; due: string | null; total: number; status: string }>>;
};

export type XeroPreview = { fetchedAt: string; tenants: TenantPreview[] };

export type ReportCell = { Value?: string; Attributes?: Array<{ Id?: string; Value?: string }> };
export type ReportRow = { RowType: string; Title?: string; Cells?: ReportCell[]; Rows?: ReportRow[] };

// Xero mixes "/Date(1700000000000+0000)/" with ISO strings across endpoints.
export function xeroDate(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const ms = /\/Date\((-?\d+)/.exec(value);
  const d = ms ? new Date(Number(ms[1])) : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

async function section<T>(run: () => Promise<T>): Promise<PreviewSection<T>> {
  try {
    return { ok: true, data: await run() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function lastFullMonthLondon(): { from: string; to: string; label: string } {
  const today = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/London" }));
  const first = new Date(Date.UTC(today.getFullYear(), today.getMonth() - 1, 1));
  const last = new Date(Date.UTC(today.getFullYear(), today.getMonth(), 0));
  return {
    from: first.toISOString().slice(0, 10),
    to: last.toISOString().slice(0, 10),
    label: first.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }),
  };
}

function flattenReport(rows: ReportRow[]): ReportLine[] {
  const lines: ReportLine[] = [];
  for (const row of rows) {
    if (row.RowType !== "Section") continue;
    for (const inner of row.Rows ?? []) {
      const cells = inner.Cells ?? [];
      if (cells.length < 2) continue;
      lines.push({
        section: row.Title ?? "",
        label: cells[0]?.Value ?? "",
        value: cells[cells.length - 1]?.Value ?? "",
        total: inner.RowType === "SummaryRow" || !row.Title,
      });
    }
  }
  return lines;
}

export async function fetchXeroPreview(): Promise<XeroPreview> {
  const { accessToken, tenants } = await getValidAccessToken();

  async function get<T>(tenant: XeroTenant, path: string): Promise<T> {
    const res = await fetch(`${API}${path}`, {
      headers: { Authorization: `Bearer ${accessToken}`, "xero-tenant-id": tenant.tenantId, Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) {
      const detail = res.status === 401 || res.status === 403 ? " (permission not granted)" : res.status === 429 ? " (Xero rate limit — try again in a minute)" : "";
      throw new Error(`HTTP ${res.status}${detail}`);
    }
    return (await res.json()) as T;
  }

  const month = lastFullMonthLondon();
  const billsWhere = encodeURIComponent('Type=="ACCPAY"');

  const previews: TenantPreview[] = [];
  // Strictly one call at a time: Xero allows only 5 concurrent calls per organisation.
  for (const tenant of tenants) {
    const organisation = await section(async () => {
      const json = await get<{ Organisations: Array<Record<string, unknown>> }>(tenant, "/Organisation");
      const o = json.Organisations[0] ?? {};
      const day = o.FinancialYearEndDay as number | undefined;
      const mon = o.FinancialYearEndMonth as number | undefined;
      return {
        name: String(o.Name ?? tenant.tenantName),
        legalName: (o.LegalName as string) ?? null,
        baseCurrency: (o.BaseCurrency as string) ?? null,
        organisationType: (o.OrganisationType as string) ?? null,
        financialYearEnd: day && mon ? `${day} ${new Date(Date.UTC(2000, mon - 1, 1)).toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" })}` : null,
        createdInXero: xeroDate(o.CreatedDateUTC),
        periodLockDate: xeroDate(o.PeriodLockDate),
      };
    });
    const history = await section(async () => {
      const tx = await get<{ BankTransactions: Array<Record<string, unknown>> }>(tenant, "/BankTransactions?order=Date%20ASC&page=1&pageSize=1");
      const bill = await get<{ Invoices: Array<Record<string, unknown>> }>(tenant, `/Invoices?where=${billsWhere}&order=Date%20ASC&page=1&pageSize=1&summaryOnly=true`);
      return {
        earliestBankTransaction: xeroDate(tx.BankTransactions[0]?.DateString ?? tx.BankTransactions[0]?.Date),
        earliestBill: xeroDate(bill.Invoices[0]?.DateString ?? bill.Invoices[0]?.Date),
      };
    });
    const trackingCategories = await section(async () => {
      const json = await get<{ TrackingCategories: Array<{ Name: string; Status: string; Options?: Array<{ Name: string }> }> }>(
        tenant,
        "/TrackingCategories?includeArchived=true",
      );
      return json.TrackingCategories.map((c) => ({ name: c.Name, status: c.Status, options: (c.Options ?? []).map((o) => o.Name) }));
    });
    const accounts = await section(async () => {
      const json = await get<{ Accounts: Array<{ Class?: string; Code?: string; Name: string; Status?: string }> }>(tenant, "/Accounts");
      const active = json.Accounts.filter((a) => a.Status !== "ARCHIVED");
      const counts = new Map<string, number>();
      for (const a of active) counts.set(a.Class ?? "OTHER", (counts.get(a.Class ?? "OTHER") ?? 0) + 1);
      return {
        total: active.length,
        byClass: Array.from(counts, ([cls, count]) => ({ cls, count })),
        names: active
          .filter((a) => a.Class === "REVENUE" || a.Class === "EXPENSE")
          .map((a) => ({ cls: a.Class ?? "", code: a.Code ?? null, name: a.Name })),
      };
    });
    const profitAndLoss = await section(async () => {
      const json = await get<{ Reports: Array<{ Rows: ReportRow[] }> }>(tenant, `/Reports/ProfitAndLoss?fromDate=${month.from}&toDate=${month.to}`);
      return { period: month.label, lines: flattenReport(json.Reports[0]?.Rows ?? []) };
    });
    const bankBalances = await section(async () => {
      const json = await get<{ Reports: Array<{ Rows: ReportRow[] }> }>(tenant, "/Reports/BankSummary");
      return flattenReport(json.Reports[0]?.Rows ?? []).map((l) => ({ account: l.label, closing: l.value }));
    });
    const latestBills = await section(async () => {
      const json = await get<{ Invoices: Array<Record<string, unknown>> }>(
        tenant,
        `/Invoices?where=${billsWhere}&order=Date%20DESC&page=1&pageSize=5&summaryOnly=true`,
      );
      return json.Invoices.slice(0, 5).map((inv) => ({
        supplier: String((inv.Contact as { Name?: string } | undefined)?.Name ?? "—"),
        date: xeroDate(inv.DateString ?? inv.Date),
        due: xeroDate(inv.DueDateString ?? inv.DueDate),
        total: Number(inv.Total ?? 0),
        status: String(inv.Status ?? ""),
      }));
    });
    previews.push({ tenantName: tenant.tenantName, organisation, history, trackingCategories, accounts, profitAndLoss, bankBalances, latestBills });
  }

  return { fetchedAt: new Date().toISOString(), tenants: previews };
}
