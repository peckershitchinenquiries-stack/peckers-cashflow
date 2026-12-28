import { getIntegrationsDb } from "@/lib/integrations/db";
import { allowedTenantIds, getValidAccessToken, missingTenantIds, permittedTenants, XeroReconnectRequired, type XeroTenant } from "@/lib/integrations/xero";
import { xeroDate, type ReportCell, type ReportRow } from "@/lib/integrations/xero-preview";
import { sendEmail } from "@/lib/email";

// Pulls Xero into the Pro project's integrations schema. Read-only towards Xero,
// never writes to PMS, and nothing here is ever passed to an AI model.

const API = "https://api.xero.com/api.xro/2.0";

export type SyncMode = "daily" | "backfill";
export type SyncPart = "bills" | "bank_transactions" | "bank_balances" | "pnl";
export const ALL_SYNC_PARTS: SyncPart[] = ["bills", "bank_transactions", "bank_balances", "pnl"];
export type SyncRange = { from: string; to: string };
export type SyncStatus = "success" | "partial" | "failed" | "skipped";

export type SyncCounts = {
  accounts: number;
  tracking_categories: number;
  tracking_options: number;
  bills: number;
  bank_transactions: number;
  bank_balances: number;
  pnl_periods: number;
  pnl_rows: number;
  api_calls: number;
};

export type SyncResult = {
  runId: number | null;
  status: SyncStatus;
  mode: SyncMode;
  range: SyncRange | null;
  counts: SyncCounts;
  resumeFrom: string | null;
  error: string | null;
  emailed: boolean;
};

// The cron route's maxDuration is 300s; stop starting work well before Vercel kills us.
export const SYNC_MAX_DURATION_S = 300;
const RUN_BUDGET_MS = 250_000;
// A run still "running" after this was killed by the platform, not in progress.
const STALE_RUN_MS = 10 * 60_000;
// Xero allows 60 calls/min per organisation; keep a little headroom.
const CALLS_PER_MINUTE = 55;
const MAX_429_RETRIES = 5;
const FETCH_TIMEOUT_MS = 60_000;
// Re-read the stored token now and then; getValidAccessToken refreshes it when due.
const TOKEN_REUSE_MS = 10 * 60_000;
const PAGE_SIZE = 500;
const UPSERT_CHUNK = 500;
// Covers clock drift between us and Xero, and edits made while the last run was going.
const MODIFIED_SINCE_OVERLAP_MS = 15 * 60_000;
// The first daily run has no watermark; older history comes from a backfill.
const FIRST_DAILY_LOOKBACK_DAYS = 35;
const DAILY_BALANCE_DAYS = 8;
const DAILY_PNL_WEEKS = 8;
// Sales are posted once a quarter, dated in its last month and entered weeks later.
const DAILY_PNL_MONTHS = 6;

class OutOfTime extends Error {
  constructor() {
    super("Ran out of time for this invocation");
  }
}

class DayLimitReached extends Error {
  constructor() {
    super("Xero's daily API limit for this organisation is used up (1,000 calls on the free plan). Continue tomorrow.");
  }
}

// Errors that end the whole run; anything else is recorded against one organisation and the rest carry on.
function stopsRun(err: unknown): boolean {
  return err instanceof OutOfTime || err instanceof DayLimitReached || err instanceof XeroReconnectRequired;
}

type X = Record<string, unknown>;

function obj(v: unknown): X {
  return v && typeof v === "object" ? (v as X) : {};
}
function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}
function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
function arr(v: unknown): X[] {
  return Array.isArray(v) ? v.map(obj) : [];
}

function xeroTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const ms = /\/Date\((-?\d+)/.exec(value);
  const d = ms ? new Date(Number(ms[1])) : new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// Report cells are strings; Xero sometimes formats negatives as "(1,234.56)".
function reportAmount(value: string | undefined): number | null {
  if (value == null) return null;
  const raw = value.trim();
  if (!raw) return null;
  const negative = /^\(.*\)$/.test(raw);
  const n = Number(raw.replace(/[(),£\s]/g, ""));
  if (!Number.isFinite(n)) return null;
  return negative ? -n : n;
}

// ── Dates (YYYY-MM-DD, UTC arithmetic) ───────────────────────────────────────

function londonToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function parseDay(d: string): Date {
  return new Date(`${d}T00:00:00Z`);
}
function fmtDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function addDays(d: string, n: number): string {
  const x = parseDay(d);
  x.setUTCDate(x.getUTCDate() + n);
  return fmtDay(x);
}
function monthStart(d: string): string {
  return `${d.slice(0, 7)}-01`;
}
function addMonths(d: string, n: number): string {
  const x = parseDay(monthStart(d));
  x.setUTCMonth(x.getUTCMonth() + n);
  return fmtDay(x);
}
function monthEnd(d: string): string {
  return addDays(addMonths(d, 1), -1);
}
function weekStart(d: string): string {
  const dow = parseDay(d).getUTCDay();
  return addDays(d, -((dow + 6) % 7));
}
function maxDay(a: string, b: string): string {
  return a > b ? a : b;
}
function minDay(a: string, b: string): string {
  return a < b ? a : b;
}
function xeroDateTime(d: string): string {
  const [y, m, day] = d.split("-").map(Number);
  return `DateTime(${y},${m},${day})`;
}
export function isIsoDay(d: string | null | undefined): d is string {
  return !!d && /^\d{4}-\d{2}-\d{2}$/.test(d) && fmtDay(parseDay(d)) === d;
}

// ── Xero client: sequential, throttled, backs off on 429 ─────────────────────

class XeroClient {
  calls = 0;
  private token = "";
  private tokenAt = 0;
  private recent = new Map<string, number[]>();

  constructor(private deadline: number) {}

  private async accessToken(reread: boolean): Promise<string> {
    if (reread || !this.token || Date.now() - this.tokenAt > TOKEN_REUSE_MS) {
      this.token = (await getValidAccessToken()).accessToken;
      this.tokenAt = Date.now();
    }
    return this.token;
  }

  private async sleep(ms: number): Promise<void> {
    if (Date.now() + ms > this.deadline) throw new OutOfTime();
    await new Promise((r) => setTimeout(r, ms));
  }

  private async throttle(tenantId: string): Promise<void> {
    const now = Date.now();
    const window = (this.recent.get(tenantId) ?? []).filter((t) => now - t < 60_000);
    if (window.length >= CALLS_PER_MINUTE) await this.sleep(60_000 - (now - window[0]) + 100);
    window.push(Date.now());
    this.recent.set(tenantId, window);
  }

  async get(tenantId: string, path: string, modifiedSince?: string | null): Promise<X> {
    let rereadToken = false;
    let retries429 = 0;
    let retries5xx = 0;
    for (;;) {
      if (Date.now() > this.deadline) throw new OutOfTime();
      await this.throttle(tenantId);
      const token = await this.accessToken(rereadToken);
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        "xero-tenant-id": tenantId,
        Accept: "application/json",
      };
      if (modifiedSince) headers["If-Modified-Since"] = modifiedSince.slice(0, 19);
      this.calls++;
      const res = await fetch(`${API}${path}`, { headers, cache: "no-store", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

      if (res.ok) return obj(await res.json());
      if (res.status === 304) return {};
      if (res.status === 401 && !rereadToken) {
        rereadToken = true;
        continue;
      }
      if (res.status === 429) {
        if ((res.headers.get("x-rate-limit-problem") ?? "").toLowerCase() === "day") {
          throw new DayLimitReached();
        }
        if (++retries429 > MAX_429_RETRIES) throw new Error(`Xero kept rate-limiting ${path.split("?")[0]}`);
        const wait = Math.max(1, Number(res.headers.get("retry-after")) || 60);
        await this.sleep(wait * 1000 + 250);
        continue;
      }
      if (res.status >= 500 && retries5xx < 2) {
        retries5xx++;
        await this.sleep(3000 * retries5xx);
        continue;
      }
      const body = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
      const hint = res.status === 401 || res.status === 403 ? " (permission not granted or organisation disconnected)" : "";
      throw new Error(`Xero ${path.split("?")[0]} HTTP ${res.status}${hint}${body ? `: ${body}` : ""}`);
    }
  }

  async forEachPage(tenantId: string, basePath: string, key: string, modifiedSince: string | null, onPage: (items: X[]) => Promise<void>): Promise<void> {
    const sep = basePath.includes("?") ? "&" : "?";
    for (let page = 1; ; page++) {
      const json = await this.get(tenantId, `${basePath}${sep}page=${page}&pageSize=${PAGE_SIZE}`, modifiedSince);
      const items = arr(json[key]);
      if (items.length) await onPage(items);
      const pageCount = num(obj(json.pagination).pageCount);
      // Without pagination metadata Xero returns 100 per page regardless of pageSize.
      if (items.length === 0 || (pageCount != null ? page >= pageCount : items.length < 100)) return;
    }
  }
}

// ── Storage ──────────────────────────────────────────────────────────────────

type Db = ReturnType<typeof getIntegrationsDb>;

async function upsertRows(db: Db, table: string, rows: X[], onConflict: string): Promise<void> {
  for (let i = 0; i < rows.length; i += UPSERT_CHUNK) {
    const { error } = await db.from(table).upsert(rows.slice(i, i + UPSERT_CHUNK), { onConflict });
    if (error) throw new Error(`${table}: ${error.message}`);
  }
}

function compactLines(lines: unknown): X[] {
  return arr(lines).map((l) => ({
    description: str(l.Description),
    account_code: str(l.AccountCode),
    quantity: num(l.Quantity),
    unit_amount: num(l.UnitAmount),
    line_amount: num(l.LineAmount),
    tax_amount: num(l.TaxAmount),
    tax_type: str(l.TaxType),
    tracking: arr(l.Tracking).map((t) => ({ category: str(t.Name), option: str(t.Option) })),
  }));
}

// ── Parts ────────────────────────────────────────────────────────────────────

type TrackingCategory = { id: string; name: string; options: Array<{ id: string; name: string }> };

type Ctx = { db: Db; client: XeroClient; counts: SyncCounts; pulledAt: string };

async function syncReference(ctx: Ctx, tenantId: string): Promise<TrackingCategory[]> {
  const accounts = arr((await ctx.client.get(tenantId, "/Accounts")).Accounts);
  const accountRows = accounts
    .filter((a) => str(a.AccountID) && str(a.Name))
    .map((a) => ({
      tenant_id: tenantId,
      account_id: str(a.AccountID),
      code: str(a.Code),
      name: str(a.Name),
      type: str(a.Type),
      class: str(a.Class),
      status: str(a.Status),
      tax_type: str(a.TaxType),
      reporting_code: str(a.ReportingCode),
      updated_date_utc: xeroTimestamp(a.UpdatedDateUTC),
      pulled_at: ctx.pulledAt,
    }));
  await upsertRows(ctx.db, "xero_accounts", accountRows, "tenant_id,account_id");
  ctx.counts.accounts += accountRows.length;

  const categories = arr((await ctx.client.get(tenantId, "/TrackingCategories?includeArchived=true")).TrackingCategories);
  const categoryRows: X[] = [];
  const optionRows: X[] = [];
  const active: TrackingCategory[] = [];
  for (const c of categories) {
    const id = str(c.TrackingCategoryID);
    const name = str(c.Name);
    if (!id || !name) continue;
    categoryRows.push({ tenant_id: tenantId, tracking_category_id: id, name, status: str(c.Status), pulled_at: ctx.pulledAt });
    const options: TrackingCategory["options"] = [];
    for (const o of arr(c.Options)) {
      const oid = str(o.TrackingOptionID);
      const oname = str(o.Name);
      if (!oid || !oname) continue;
      optionRows.push({ tenant_id: tenantId, tracking_option_id: oid, tracking_category_id: id, name: oname, status: str(o.Status), pulled_at: ctx.pulledAt });
      options.push({ id: oid, name: oname });
    }
    if (str(c.Status) === "ACTIVE") active.push({ id, name, options });
  }
  await upsertRows(ctx.db, "xero_tracking_categories", categoryRows, "tenant_id,tracking_category_id");
  await upsertRows(ctx.db, "xero_tracking_options", optionRows, "tenant_id,tracking_option_id");
  ctx.counts.tracking_categories += categoryRows.length;
  ctx.counts.tracking_options += optionRows.length;
  return active;
}

// Either a date window (backfill) or everything modified since a watermark (daily).
type Window = { kind: "dates"; from: string; to: string } | { kind: "modified"; since: string };

function dateWhere(w: Window): string | null {
  return w.kind === "dates" ? `Date>=${xeroDateTime(w.from)}&&Date<=${xeroDateTime(w.to)}` : null;
}

async function syncBills(ctx: Ctx, tenantId: string, w: Window): Promise<void> {
  const where = ['Type=="ACCPAY"', dateWhere(w)].filter(Boolean).join("&&");
  const path = `/Invoices?where=${encodeURIComponent(where)}&order=${encodeURIComponent("UpdatedDateUTC ASC")}`;
  await ctx.client.forEachPage(tenantId, path, "Invoices", w.kind === "modified" ? w.since : null, async (items) => {
    const rows = items
      .filter((inv) => str(inv.InvoiceID) && str(inv.Type) === "ACCPAY")
      .map((inv) => {
        const contact = obj(inv.Contact);
        return {
          tenant_id: tenantId,
          invoice_id: str(inv.InvoiceID),
          invoice_number: str(inv.InvoiceNumber),
          reference: str(inv.Reference),
          contact_id: str(contact.ContactID),
          contact_name: str(contact.Name),
          status: str(inv.Status),
          date: xeroDate(inv.DateString ?? inv.Date),
          due_date: xeroDate(inv.DueDateString ?? inv.DueDate),
          fully_paid_on_date: xeroDate(inv.FullyPaidOnDate),
          line_amount_types: str(inv.LineAmountTypes),
          sub_total: num(inv.SubTotal),
          total_tax: num(inv.TotalTax),
          total: num(inv.Total),
          amount_due: num(inv.AmountDue),
          amount_paid: num(inv.AmountPaid),
          amount_credited: num(inv.AmountCredited),
          currency_code: str(inv.CurrencyCode),
          updated_date_utc: xeroTimestamp(inv.UpdatedDateUTC),
          line_items: compactLines(inv.LineItems),
          pulled_at: ctx.pulledAt,
        };
      });
    await upsertRows(ctx.db, "xero_bills", rows, "tenant_id,invoice_id");
    ctx.counts.bills += rows.length;
  });
}

async function syncBankTransactions(ctx: Ctx, tenantId: string, w: Window): Promise<void> {
  const where = dateWhere(w);
  const path = `/BankTransactions?order=${encodeURIComponent("UpdatedDateUTC ASC")}${where ? `&where=${encodeURIComponent(where)}` : ""}`;
  await ctx.client.forEachPage(tenantId, path, "BankTransactions", w.kind === "modified" ? w.since : null, async (items) => {
    const rows = items
      .filter((t) => str(t.BankTransactionID))
      .map((t) => {
        const contact = obj(t.Contact);
        const bank = obj(t.BankAccount);
        return {
          tenant_id: tenantId,
          bank_transaction_id: str(t.BankTransactionID),
          type: str(t.Type),
          status: str(t.Status),
          contact_id: str(contact.ContactID),
          contact_name: str(contact.Name),
          date: xeroDate(t.DateString ?? t.Date),
          reference: str(t.Reference),
          bank_account_id: str(bank.AccountID),
          bank_account_code: str(bank.Code),
          bank_account_name: str(bank.Name),
          is_reconciled: typeof t.IsReconciled === "boolean" ? t.IsReconciled : null,
          line_amount_types: str(t.LineAmountTypes),
          sub_total: num(t.SubTotal),
          total_tax: num(t.TotalTax),
          total: num(t.Total),
          currency_code: str(t.CurrencyCode),
          updated_date_utc: xeroTimestamp(t.UpdatedDateUTC),
          line_items: compactLines(t.LineItems),
          pulled_at: ctx.pulledAt,
        };
      });
    await upsertRows(ctx.db, "xero_bank_transactions", rows, "tenant_id,bank_transaction_id");
    ctx.counts.bank_transactions += rows.length;
  });
}

function reportRows(json: X): ReportRow[] {
  const report = arr(json.Reports)[0];
  return report && Array.isArray(report.Rows) ? (report.Rows as ReportRow[]) : [];
}

function cellAttr(cell: ReportCell | undefined, pattern: RegExp): string | null {
  return cell?.Attributes?.find((a) => a.Id && pattern.test(a.Id))?.Value ?? null;
}

async function syncBankBalances(ctx: Ctx, tenantId: string, days: string[]): Promise<void> {
  for (const day of days) {
    const json = await ctx.client.get(tenantId, `/Reports/BankSummary?fromDate=${day}&toDate=${day}`);
    const rows: X[] = [];
    for (const section of reportRows(json)) {
      if (section.RowType !== "Section") continue;
      for (const r of section.Rows ?? []) {
        if (r.RowType !== "Row") continue;
        const cells = r.Cells ?? [];
        const name = cells[0]?.Value?.trim();
        if (!name) continue;
        const accountId = cellAttr(cells[0], /account/i) ?? cellAttr(cells[1], /account/i);
        rows.push({
          tenant_id: tenantId,
          balance_date: day,
          account_key: accountId ?? name,
          account_id: accountId,
          account_name: name,
          opening_balance: reportAmount(cells[1]?.Value),
          cash_received: reportAmount(cells[2]?.Value),
          cash_spent: reportAmount(cells[3]?.Value),
          closing_balance: reportAmount(cells[4]?.Value),
          pulled_at: ctx.pulledAt,
        });
      }
    }
    await upsertRows(ctx.db, "xero_bank_balances", rows, "tenant_id,balance_date,account_key");
    ctx.counts.bank_balances += rows.length;
  }
}

type PnlRow = {
  section: string;
  account_id: string | null;
  account_name: string;
  row_type: "account" | "total";
  tracking_category_id: string | null;
  tracking_category_name: string | null;
  tracking_option_id: string | null;
  tracking_option_name: string | null;
  amount: number;
};

function parsePnl(rows: ReportRow[], tracking: TrackingCategory | null): PnlRow[] {
  const header = rows.find((r) => r.RowType === "Header")?.Cells ?? [];
  // Tracked report: one column per option plus a Total, which the untracked pull already holds.
  const columns = tracking
    ? header
        .map((c, idx) => ({ idx, name: (c.Value ?? "").trim() }))
        .filter((c) => c.idx > 0 && c.name !== "" && c.name.toLowerCase() !== "total")
    : null;

  const out: PnlRow[] = [];
  for (const section of rows) {
    if (section.RowType !== "Section") continue;
    const title = (section.Title ?? "").trim();
    for (const r of section.Rows ?? []) {
      if (r.RowType !== "Row" && r.RowType !== "SummaryRow") continue;
      const cells = r.Cells ?? [];
      const label = cells[0]?.Value?.trim();
      if (!label || cells.length < 2) continue;
      const base = {
        section: title,
        account_id: cellAttr(cells[0], /^account/i),
        account_name: label,
        row_type: (r.RowType === "SummaryRow" || !title ? "total" : "account") as PnlRow["row_type"],
      };
      const picks = columns ?? [{ idx: cells.length - 1, name: "" }];
      for (const col of picks) {
        const amount = reportAmount(cells[col.idx]?.Value);
        if (amount == null || amount === 0) continue;
        out.push({
          ...base,
          tracking_category_id: tracking?.id ?? null,
          tracking_category_name: tracking?.name ?? null,
          tracking_option_id: tracking ? (tracking.options.find((o) => o.name === col.name)?.id ?? null) : null,
          tracking_option_name: tracking ? col.name : null,
          amount: Math.round(amount * 100) / 100,
        });
      }
    }
  }
  return out;
}

type Period = { type: "month" | "week"; start: string; end: string };

async function syncPnl(ctx: Ctx, tenantId: string, periods: Period[], tracking: TrackingCategory[]): Promise<void> {
  for (const p of periods) {
    const base = `/Reports/ProfitAndLoss?fromDate=${p.start}&toDate=${p.end}`;
    const rows = parsePnl(reportRows(await ctx.client.get(tenantId, base)), null);
    for (const cat of tracking) {
      const json = await ctx.client.get(tenantId, `${base}&trackingCategoryID=${encodeURIComponent(cat.id)}`);
      rows.push(...parsePnl(reportRows(json), cat));
    }
    const { data, error } = await ctx.db.rpc("xero_replace_pnl", {
      p_tenant_id: tenantId,
      p_period_type: p.type,
      p_period_start: p.start,
      p_period_end: p.end,
      p_rows: rows,
    });
    if (error) throw new Error(`xero_pnl: ${error.message}`);
    ctx.counts.pnl_periods += 1;
    ctx.counts.pnl_rows += typeof data === "number" ? data : rows.length;
  }
}

// ── Run log ──────────────────────────────────────────────────────────────────

function emptyCounts(): SyncCounts {
  return { accounts: 0, tracking_categories: 0, tracking_options: 0, bills: 0, bank_transactions: 0, bank_balances: 0, pnl_periods: 0, pnl_rows: 0, api_calls: 0 };
}

async function closeStaleRuns(db: Db): Promise<void> {
  await db
    .from("xero_sync_runs")
    .update({ status: "failed", finished_at: new Date().toISOString(), error: "Stopped without finishing (timed out or crashed)" })
    .eq("status", "running")
    .lt("started_at", new Date(Date.now() - STALE_RUN_MS).toISOString());
}

async function runInProgress(db: Db): Promise<boolean> {
  const { data, error } = await db.from("xero_sync_runs").select("id").eq("status", "running").limit(1);
  if (error) throw new Error(`xero_sync_runs: ${error.message}`);
  return (data ?? []).length > 0;
}

async function dailyWatermark(db: Db): Promise<string> {
  const { data, error } = await db
    .from("xero_sync_runs")
    .select("started_at")
    .eq("mode", "daily")
    .eq("status", "success")
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`xero_sync_runs: ${error.message}`);
  const last = (data as { started_at: string } | null)?.started_at;
  if (last) return new Date(new Date(last).getTime() - MODIFIED_SINCE_OVERLAP_MS).toISOString();
  return `${addDays(londonToday(), -FIRST_DAILY_LOOKBACK_DAYS)}T00:00:00.000Z`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function alertFailure(result: Omit<SyncResult, "emailed">): Promise<boolean> {
  const recipients = [process.env.XERO_ALERT_EMAIL, process.env.ALERT_EMAIL_TO].filter((x): x is string => Boolean(x));
  const what = result.mode === "backfill" && result.range ? `backfill ${result.range.from} → ${result.range.to}` : "nightly sync";
  const error = result.error ?? "Unknown error";
  const reconnect = /reconnect|not connected|invalid_grant|refused the token/i.test(error)
    ? "The Xero connection needs re-approving: create a reconnect link in Settings → Xero and send it to the Xero owner."
    : "Open Settings → Xero for the latest status. The next nightly run will retry automatically.";
  const sent = await sendEmail({
    recipients,
    subject: `Peckers: Xero ${what} failed`,
    html:
      `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;">` +
      `<h2 style="margin:0 0 8px;">Xero ${escapeHtml(what)} failed</h2>` +
      `<p style="font-size:14px;color:#b00020;margin:0 0 12px;">${escapeHtml(error)}</p>` +
      `<p style="font-size:14px;color:#555;margin:0 0 12px;">${escapeHtml(reconnect)}</p>` +
      `<p style="font-size:12px;color:#888;">Run #${result.runId ?? "—"}.</p></div>`,
    text: `Xero ${what} failed (run #${result.runId ?? "—"}): ${error}\n\n${reconnect}`,
  });
  return sent.sent;
}

// ── Entry point ──────────────────────────────────────────────────────────────

/**
 * daily: reference data, bills + bank transactions changed since the last good
 * daily run, the last 8 days of balances, and P&L for the last 6 months plus
 * the last 8 weeks. backfill: the same parts for a date range, a month at a time,
 * stopping early with status "partial" and resumeFrom when out of time.
 */
export async function sync(range: SyncRange | null, mode: SyncMode, parts: SyncPart[] = ALL_SYNC_PARTS): Promise<SyncResult> {
  const startedAt = Date.now();
  const deadline = startedAt + RUN_BUDGET_MS;
  const counts = emptyCounts();
  const want = (p: SyncPart) => parts.includes(p);
  const today = londonToday();

  if (mode === "backfill" && (!range || !isIsoDay(range.from) || !isIsoDay(range.to) || range.from > range.to)) {
    throw new Error("Backfill needs from and to as YYYY-MM-DD with from <= to.");
  }
  const effectiveRange: SyncRange | null =
    mode === "backfill" && range ? { from: range.from, to: minDay(range.to, today) } : null;

  const db = getIntegrationsDb();
  await closeStaleRuns(db);
  if (await runInProgress(db)) {
    return { runId: null, status: "skipped", mode, range: effectiveRange, counts, resumeFrom: null, error: "Another Xero sync is already running.", emailed: false };
  }

  const modifiedSince = mode === "daily" ? await dailyWatermark(db) : null;
  const { data: runRow, error: runErr } = await db
    .from("xero_sync_runs")
    .insert({
      mode,
      range_from: effectiveRange?.from ?? null,
      range_to: effectiveRange?.to ?? null,
      parts,
      status: "running",
      modified_since: modifiedSince,
    })
    .select("id")
    .single();
  if (runErr) throw new Error(`xero_sync_runs: ${runErr.message}`);
  const runId = (runRow as { id: number }).id;

  const client = new XeroClient(deadline);
  const ctx: Ctx = { db, client, counts, pulledAt: new Date().toISOString() };
  const errors: string[] = [];
  let resumeFrom: string | null = effectiveRange?.from ?? null;
  let status: SyncStatus = "success";

  const tenantLabel = (t: XeroTenant) => t.tenantName || t.tenantId;

  try {
    // Without the list, a Demo Company left over from testing would be stored as if it were a store.
    if (allowedTenantIds().length === 0) {
      throw new Error("XERO_ALLOWED_TENANT_IDS is not set. Copy the organisation ids from Settings > Xero into Vercel and redeploy.");
    }
    const connected = (await getValidAccessToken()).tenants;
    if (connected.length === 0) throw new Error("The Xero connection has no organisations.");
    const tenants = permittedTenants(connected);
    for (const id of missingTenantIds(tenants)) errors.push(`Expected organisation ${id} is not connected`);

    const tracking = new Map<string, TrackingCategory[]>();
    for (const t of tenants) {
      try {
        tracking.set(t.tenantId, await syncReference(ctx, t.tenantId));
      } catch (err) {
        if (stopsRun(err)) throw err;
        errors.push(`${tenantLabel(t)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const reachable = tenants.filter((t) => tracking.has(t.tenantId));

    if (mode === "daily") {
      const w: Window = { kind: "modified", since: modifiedSince! };
      const periods: Period[] = Array.from({ length: DAILY_PNL_MONTHS }, (_, i) => addMonths(today, i + 1 - DAILY_PNL_MONTHS))
        .map((m) => ({ type: "month", start: m, end: monthEnd(m) }));
      for (let i = DAILY_PNL_WEEKS - 1; i >= 0; i--) {
        const start = addDays(weekStart(today), -7 * i);
        periods.push({ type: "week", start, end: addDays(start, 6) });
      }
      const balanceDays = Array.from({ length: DAILY_BALANCE_DAYS }, (_, i) => addDays(today, -i));

      for (const t of reachable) {
        try {
          if (want("bills")) await syncBills(ctx, t.tenantId, w);
          if (want("bank_transactions")) await syncBankTransactions(ctx, t.tenantId, w);
          if (want("bank_balances")) await syncBankBalances(ctx, t.tenantId, balanceDays);
          if (want("pnl")) await syncPnl(ctx, t.tenantId, periods, tracking.get(t.tenantId) ?? []);
        } catch (err) {
          if (stopsRun(err)) throw err;
          errors.push(`${tenantLabel(t)}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } else {
      const r = effectiveRange!;
      for (let m = monthStart(r.from); m <= r.to; m = addMonths(m, 1)) {
        const from = maxDay(m, r.from);
        const to = minDay(monthEnd(m), r.to);
        // Resume at the month in hand: everything is an upsert or a period replace, so redoing it is safe.
        resumeFrom = from;
        const periods: Period[] = [{ type: "month", start: m, end: monthEnd(m) }];
        for (let wk = weekStart(from) < from ? addDays(weekStart(from), 7) : from; wk <= to; wk = addDays(wk, 7)) {
          periods.push({ type: "week", start: wk, end: addDays(wk, 6) });
        }
        const days: string[] = [];
        for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
        const w: Window = { kind: "dates", from, to };

        for (const t of reachable) {
          try {
            if (want("bills")) await syncBills(ctx, t.tenantId, w);
            if (want("bank_transactions")) await syncBankTransactions(ctx, t.tenantId, w);
            if (want("pnl")) await syncPnl(ctx, t.tenantId, periods, tracking.get(t.tenantId) ?? []);
            if (want("bank_balances")) await syncBankBalances(ctx, t.tenantId, days);
          } catch (err) {
            if (stopsRun(err)) throw err;
            errors.push(`${tenantLabel(t)} ${m.slice(0, 7)}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      resumeFrom = null;
    }
    if (errors.length) status = "failed";
  } catch (err) {
    if (err instanceof OutOfTime && mode === "backfill") {
      status = "partial";
    } else {
      status = "failed";
      const message = err instanceof XeroReconnectRequired
        ? `${err.message} Reconnect required.`
        : err instanceof OutOfTime
          ? "The nightly sync ran out of time before finishing."
          : err instanceof Error ? err.message : String(err);
      errors.unshift(message);
    }
    if (status === "partial" && errors.length) status = "failed";
  }

  counts.api_calls = client.calls;
  const error = errors.length ? errors.join(" | ").slice(0, 2000) : null;
  const { error: finishErr } = await db
    .from("xero_sync_runs")
    .update({ finished_at: new Date().toISOString(), status, counts, error, resume_from: resumeFrom })
    .eq("id", runId);

  const result = { runId, status, mode, range: effectiveRange, counts, resumeFrom, error: error ?? (finishErr ? `Run log not updated: ${finishErr.message}` : null) };
  const emailed = status === "failed" ? await alertFailure(result) : false;
  return { ...result, emailed };
}

// ── Settings summary ─────────────────────────────────────────────────────────

export type XeroSyncSummary = {
  lastSuccessAt: string | null;
  lastRun: {
    id: number;
    mode: SyncMode;
    status: "running" | "success" | "partial" | "failed";
    startedAt: string;
    finishedAt: string | null;
    rangeFrom: string | null;
    rangeTo: string | null;
    resumeFrom: string | null;
    error: string | null;
  } | null;
};

export async function getXeroSyncSummary(): Promise<XeroSyncSummary> {
  const db = getIntegrationsDb();
  const [last, success] = await Promise.all([
    db
      .from("xero_sync_runs")
      .select("id, mode, status, started_at, finished_at, range_from, range_to, resume_from, error")
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    db
      .from("xero_sync_runs")
      .select("finished_at")
      .eq("status", "success")
      .order("finished_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  if (last.error) throw new Error(last.error.message);
  if (success.error) throw new Error(success.error.message);
  const row = last.data as {
    id: number; mode: SyncMode; status: NonNullable<XeroSyncSummary["lastRun"]>["status"]; started_at: string;
    finished_at: string | null; range_from: string | null; range_to: string | null; resume_from: string | null; error: string | null;
  } | null;
  return {
    lastSuccessAt: (success.data as { finished_at: string | null } | null)?.finished_at ?? null,
    lastRun: row
      ? {
          id: row.id,
          mode: row.mode,
          status: row.status,
          startedAt: row.started_at,
          finishedAt: row.finished_at,
          rangeFrom: row.range_from,
          rangeTo: row.range_to,
          resumeFrom: row.resume_from,
          error: row.error,
        }
      : null,
  };
}
