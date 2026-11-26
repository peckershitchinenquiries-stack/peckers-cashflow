// =============================================================
// Cash Flow Module — pure calculation helpers (PRG-CF-001).
//
// No server / Supabase imports — safe to use from client UI and server actions
// alike, so the live preview and the persisted payout sheet compute identically.
//
// Core rules (confirmed with the client):
//  - Cash wage uses the NI/bank split: the first `bank_weekly_hours_limit` hours
//    (default 20) of the week are NI/bank wages; only hours ABOVE that are paid
//    in cash, at the employee's hourly_cash_rate. Home-store hours use the
//    allowance first and other-store hours top up any shortfall — see
//    allocateWeekNiCash.
//  - Drivers are paid hourly like everyone else PLUS a per-delivery petrol
//    allowance, split into SHORT and LONG deliveries each with its own
//    per-driver rate (default £2 when unset). Extra deliveries of each type
//    (logged with a reason) are paid the matching rate.
//  - Wages paid on a Tuesday are for the PREVIOUS week's work (Mon–Sun);
//    the cash used to pay them is what this week's envelopes collected, plus a
//    default supermarket cash float.
//  - Opening balance carries forward last week's surplus.
// =============================================================

import type {
  DailyCashEntry,
  Employee,
  PrePaymentAdjustment,
  PrePaymentSummary,
  WageLine,
} from "./types";
import { hasRole } from "./types";
import {
  addDays,
  parseISODate,
  resolvedDayHours,
  roundHoursToMinute,
  startOfISOWeek,
  toISODate,
} from "./utils";

/** MONEY, to the penny. For HOURS use roundHoursToMinute — 2dp is 36 seconds,
 *  which cannot hold a whole minute (migration 042). */
export function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/** £2 per delivery covers the driver's petrol; labour is paid hourly. */
export const DELIVERY_PETROL_RATE = 2;

/** Every store but Hitchin (Settings → Cash Flow controls the amount). */
export const SUPERMARKET_CASH_LABEL_DEFAULT = "Plus: Walkern and watton-at-stone money";

/**
 * Hitchin's supermarket cash float comes from a different location and is
 * fixed rather than configurable — everywhere else uses the Settings default.
 * Matched on the store's display NAME (lowercase, substring — "Hitchin
 * Peckers" included) rather than its stable `code`, purely so every call site
 * can use whatever store row it already has to hand without an extra lookup.
 */
function supermarketCashOverride(
  storeName: string | null | undefined,
): { label: string; amount: number } | null {
  if (storeName?.toLowerCase().includes("hitchin")) {
    return { label: "Plus: Meppershall", amount: 350 };
  }
  return null;
}

/** The label to show above the supermarket cash float on the payout sheet. */
export function supermarketCashLabel(storeName: string | null | undefined): string {
  return supermarketCashOverride(storeName)?.label ?? SUPERMARKET_CASH_LABEL_DEFAULT;
}

/**
 * The supermarket cash float itself, folded into actual_cash_available. Feeds
 * both the live payout summary (payouts.ts) and the wage-forecast alert scan
 * (alerts.ts) — both must resolve the same number the same way, or the alert
 * could warn of a shortfall the sheet itself doesn't show.
 */
export function supermarketCashAmount(
  storeName: string | null | undefined,
  defaultAmount: number,
): number {
  return supermarketCashOverride(storeName)?.amount ?? defaultAmount;
}

/**
 * The pay week for a Tuesday payout: wages paid on this week's Tuesday are
 * for the PREVIOUS Monday–Sunday week.
 */
export function payWeekOf(weekStartISO: string): { start: string; end: string } {
  const start = toISODate(addDays(parseISODate(weekStartISO), -7));
  return { start, end: toISODate(addDays(parseISODate(start), 6)) };
}

/** Resolve a `?week=` param into the Monday-anchored week + prev/next links. */
export function resolveWeek(weekParam?: string | null): {
  weekStart: string;
  prevWeek: string;
  nextWeek: string;
} {
  const base = weekParam ? parseISODate(weekParam) : new Date();
  const valid = isNaN(base.getTime()) ? new Date() : base;
  const weekStart = toISODate(startOfISOWeek(valid));
  const d = parseISODate(weekStart);
  return {
    weekStart,
    prevWeek: toISODate(addDays(d, -7)),
    nextWeek: toISODate(addDays(d, 7)),
  };
}

/** Split a week's worked hours into NI/bank vs cash-in-hand portions. */
export function splitHours(
  totalHours: number,
  bankLimit: number,
): { bankHours: number; cashHours: number } {
  const total = Math.max(0, Number(totalHours) || 0);
  const limit = Math.max(0, Number(bankLimit) || 0);
  const bankHours = Math.min(total, limit);
  const cashHours = Math.max(total - limit, 0);
  return { bankHours: roundHoursToMinute(bankHours), cashHours: roundHoursToMinute(cashHours) };
}

/**
 * Whether an employee is paid any hours in cash. An employee left with a blank
 * (or zero) cash rate doesn't work for cash at all — every hour is NI/PAYE,
 * regardless of how many hours they work in a week.
 */
export function worksForCash(emp: {
  hourly_cash_rate?: number | null;
}): boolean {
  return emp.hourly_cash_rate != null && Number(emp.hourly_cash_rate) > 0;
}

/**
 * Per-employee hours split. If the employee has no cash rate, ALL hours are
 * NI/bank hours (cash = 0) — even above the weekly bank limit. Otherwise the
 * usual "first `bank_weekly_hours_limit` hours NI, remainder cash" rule applies.
 */
export function splitHoursForEmployee(
  emp: { hourly_cash_rate?: number | null; bank_weekly_hours_limit?: number | null },
  totalHours: number,
): { bankHours: number; cashHours: number } {
  if (!worksForCash(emp)) {
    return { bankHours: roundHoursToMinute(Math.max(0, Number(totalHours) || 0)), cashHours: 0 };
  }
  return splitHours(totalHours, emp.bank_weekly_hours_limit ?? 20);
}

// ---------------- daily reconciliation ----------------

export type WeekEntryTotals = {
  vitaMojoTotal: number;
  cashCollected: number;
  loggedDifferences: number;
  discrepancyDays: number;
};

/** Aggregate a week's daily cash entries for a single store. */
export function summariseWeekEntries(
  entries: Pick<DailyCashEntry, "vita_mojo_sales" | "envelope_amount" | "difference">[],
): WeekEntryTotals {
  let vita = 0;
  let envelope = 0;
  let discrepancyDays = 0;
  for (const e of entries) {
    vita += Number(e.vita_mojo_sales) || 0;
    envelope += Number(e.envelope_amount) || 0;
    const diff = Number(e.difference ?? (Number(e.vita_mojo_sales) - Number(e.envelope_amount)));
    if (Math.abs(diff) > 0.001) discrepancyDays += 1;
  }
  return {
    vitaMojoTotal: round2(vita),
    cashCollected: round2(envelope),
    // vita − envelopes; equals the sum of per-day differences.
    loggedDifferences: round2(vita - envelope),
    discrepancyDays,
  };
}

export type RunningBalanceRow = {
  entry_date: string;
  vita_mojo_sales: number;
  envelope_amount: number;
  difference: number;
  reason: string | null;
  is_late: boolean;
  running_balance: number;
  manager_name: string | null;
};

/**
 * Per-day cumulative running balance for a store's week. Physical cash on hand
 * = opening balance + Σ envelope amounts to date. Entries are sorted by date.
 */
export function runningBalanceRows(
  entries: DailyCashEntry[],
  openingBalance: number,
): RunningBalanceRow[] {
  const sorted = [...entries].sort((a, b) => a.entry_date.localeCompare(b.entry_date));
  let balance = Number(openingBalance) || 0;
  return sorted.map((e) => {
    balance += Number(e.envelope_amount) || 0;
    return {
      entry_date: e.entry_date,
      vita_mojo_sales: Number(e.vita_mojo_sales) || 0,
      envelope_amount: Number(e.envelope_amount) || 0,
      difference: Number(e.difference) || 0,
      reason: e.reason,
      is_late: e.is_late,
      running_balance: round2(balance),
      manager_name: e.edited_by_name ?? e.submitted_by_name ?? null,
    };
  });
}

// ---------------- wages ----------------

export type WeekWorked = {
  /** Worked hours for the week (from clock records, else scheduled rota). */
  hours: number;
  /** Short deliveries completed in the week (incl. extras). */
  shortDeliveries: number;
  /** Long deliveries completed in the week (incl. extras). */
  longDeliveries: number;
};

/**
 * Build the per-employee wage lines for a store's pay week.
 * `workedByEmployee` maps employee_id -> {hours, deliveries}. Employees whose
 * total payment is £0 (no cash hours and no deliveries) are omitted — the
 * payout sheet lists only those actually receiving cash.
 */
export function buildWageLines(
  employees: Employee[],
  workedByEmployee: Map<string, WeekWorked>,
): WageLine[] {
  const lines: WageLine[] = [];
  for (const emp of employees) {
    // Leavers are NOT skipped: wages are a week in arrears, so an employee who
    // left this week is still owed for the pay week. Anyone with nothing due is
    // dropped by the total<=0 check below.
    const worked =
      workedByEmployee.get(emp.id) ?? { hours: 0, shortDeliveries: 0, longDeliveries: 0 };
    // No cash rate ⇒ no cash hours at all (every hour is NI), even past the
    // weekly bank limit. Otherwise hours above the limit are paid in cash.
    const { cashHours } = splitHoursForEmployee(emp, worked.hours);
    const cashRate = Number(emp.hourly_cash_rate ?? 0) || 0;
    const cashWage = round2(cashHours * cashRate);

    const isDriver = hasRole(emp.position, "Driver");
    const shortDeliveries = isDriver ? Math.max(0, Math.round(worked.shortDeliveries)) : 0;
    const longDeliveries = isDriver ? Math.max(0, Math.round(worked.longDeliveries)) : 0;
    // £2/delivery petrol allowance unless a custom per-driver rate is set.
    const shortRate = isDriver
      ? emp.short_delivery_rate != null
        ? Number(emp.short_delivery_rate)
        : DELIVERY_PETROL_RATE
      : 0;
    const longRate = isDriver
      ? emp.long_delivery_rate != null
        ? Number(emp.long_delivery_rate)
        : DELIVERY_PETROL_RATE
      : 0;
    const deliveryWages = round2(shortDeliveries * shortRate + longDeliveries * longRate);

    const total = round2(cashWage + deliveryWages);
    if (total <= 0) continue;

    lines.push({
      employee_id: emp.id,
      employee_name: emp.name,
      role: emp.position ?? null,
      cash_hours: cashHours,
      cash_rate: cashRate,
      cash_wage: cashWage,
      short_deliveries_count: shortDeliveries,
      long_deliveries_count: longDeliveries,
      // This single-store roll-up folds the extra ("misc") drops into the
      // counts above, so there is nothing left to report separately.
      short_misc_count: 0,
      long_misc_count: 0,
      short_delivery_rate: shortRate,
      long_delivery_rate: longRate,
      delivery_wages: deliveryWages,
      total_payment: total,
    });
  }
  return lines.sort((a, b) => b.total_payment - a.total_payment);
}

/** Assemble the full §3.4 pre-payment summary from its parts. */
export function buildPrePaymentSummary(input: {
  store_id: string;
  week_start_date: string;
  opening_balance: number;
  entries: Pick<DailyCashEntry, "vita_mojo_sales" | "envelope_amount" | "difference">[];
  lines: WageLine[];
  /** Default supermarket cash float added to the pot (0 if not configured). */
  supermarket_cash?: number;
  /**
   * Manual cash adjustment (migration 039), SIGNED: positive = cash taken out,
   * negative = cash added. Settles AFTER actual_cash_available so the cash
   * reconciliation above stays a record of real till movements only.
   *
   * Ignored when `adjustments` is given — the entries are then the record and
   * this figure is derived from them, never the other way round.
   */
  adjustment?: number;
  adjustment_reason?: string | null;
  /** The week's individual movements (migration 047). Their sum is the total. */
  adjustments?: PrePaymentAdjustment[];
}): PrePaymentSummary {
  const totals = summariseWeekEntries(input.entries);
  const opening = round2(input.opening_balance);
  const supermarketCash = round2(Math.max(0, Number(input.supermarket_cash) || 0));
  // Cash available to pay wages = carried-forward surplus + envelopes collected
  // + the default supermarket float. Deliberately excludes the adjustment: this
  // figure is what the till reconciliation accounts for, and the adjustment by
  // definition is the money it doesn't.
  const actualCashAvailable = round2(opening + totals.cashCollected + supermarketCash);
  const totalCashWages = round2(input.lines.reduce((s, l) => s + l.cash_wage, 0));
  const totalDeliveryWages = round2(input.lines.reduce((s, l) => s + l.delivery_wages, 0));
  const grandTotal = round2(totalCashWages + totalDeliveryWages);
  // Signed, and NOT clamped at zero — a positive adjustment (cash taken out of
  // the pot) is the whole reason the field can hold one. Many movements settle
  // exactly as one did: the sheet applies their sum at the same single step.
  const adjustments = input.adjustments ?? [];
  const adjustment = adjustments.length
    ? sumAdjustments(adjustments)
    : round2(Number(input.adjustment) || 0);
  const diff = round2(actualCashAvailable - adjustment - grandTotal);

  return {
    store_id: input.store_id,
    week_start_date: input.week_start_date,
    opening_balance: opening,
    vita_mojo_total: totals.vitaMojoTotal,
    cash_collected: totals.cashCollected,
    logged_differences: totals.loggedDifferences,
    supermarket_cash: supermarketCash,
    actual_cash_available: actualCashAvailable,
    total_cash_wages: totalCashWages,
    total_delivery_wages: totalDeliveryWages,
    grand_total_wages: grandTotal,
    adjustment,
    // Only meaningful alongside a non-zero amount; kept in step so the sheet
    // can never show a reason with nothing to explain.
    adjustment_reason: adjustments.length
      ? summariseAdjustmentReasons(adjustments)
      : adjustment !== 0
        ? input.adjustment_reason?.trim() || null
        : null,
    adjustments,
    post_office_draw: diff < 0 ? round2(-diff) : 0,
    surplus: diff > 0 ? diff : 0,
    lines: input.lines,
  };
}

/**
 * The signed total the settle applies. The ONE place the roll-up is derived —
 * the sheet, the header column written back to cash_payouts and the alert
 * forecast must never disagree about what a week was adjusted by.
 */
export function sumAdjustments(rows: { amount: number }[]): number {
  return round2(rows.reduce((s, r) => s + (Number(r.amount) || 0), 0));
}

/**
 * The header's one-line explanation, joined from the entries. Payout History and
 * the alert forecast read `adjustment_reason` and have no room for a list.
 */
export function summariseAdjustmentReasons(rows: { reason: string }[]): string | null {
  const parts = rows.map((r) => r.reason?.trim()).filter((r): r is string => !!r);
  return parts.length ? parts.join(" · ") : null;
}

/**
 * Upper bound on a manual payout adjustment. Not a business rule — a sanity
 * bound on money, well above any real weekly correction, so a fat-fingered
 * "35000" instead of "350" is caught before it changes what gets drawn from the
 * Post Office and carried forward as next week's opening balance.
 */
export const MAX_PAYOUT_ADJUSTMENT = 10000;

/**
 * Validate a submitted adjustment. Shared by the server action and the form so
 * both agree on what is legal, and on the rule that money moving with no
 * explanation is the one thing this field must never allow.
 */
export function normalisePayoutAdjustment(
  amount: number | string | null | undefined,
  reason: string | null | undefined,
): { amount: number; reason: string | null } {
  const n = round2(Number(amount) || 0);
  if (!Number.isFinite(n)) throw new Error("Enter a valid amount.");
  if (Math.abs(n) > MAX_PAYOUT_ADJUSTMENT) {
    throw new Error(
      `An adjustment over £${MAX_PAYOUT_ADJUSTMENT.toLocaleString()} looks wrong — check the amount.`,
    );
  }
  const trimmed = reason?.trim() || null;
  if (n !== 0 && !trimmed) {
    throw new Error("Give a reason for the adjustment.");
  }
  // Clearing the amount clears the reason with it, so a stale explanation can
  // never outlive the movement it described.
  return { amount: n, reason: n === 0 ? null : trimmed };
}

// ---------------- aggregation from clock events ----------------

type ClockRow = {
  employee_id: string;
  clock_in_at: string | null;
  clock_out_at: string | null;
  short_deliveries_count: number | null;
  long_deliveries_count: number | null;
  /** Deliveries beyond the normal round — paid the matching per-type rate. */
  extra_short_deliveries?: number | null;
  extra_long_deliveries?: number | null;
  /** Summed shifts for the day — see resolvedDayHours(). */
  worked_hours?: number | string | null;
  /** Manager approval override — see resolvedDayHours(). */
  hours_approved?: boolean | null;
  approved_hours?: number | string | null;
};


type ShiftRow = {
  employee_id: string;
  is_day_off: boolean;
  scheduled_hours: number | null;
};

/**
 * Worked hours + deliveries per employee for a week. Hours come from completed
 * clock events; if an employee has no clock hours at all that week we fall back
 * to their scheduled rota hours so a payout can still be produced. Deliveries
 * always come from the clock events ("Deliveries – Live Count").
 */
export function aggregateWorked(
  clocks: ClockRow[],
  shifts: ShiftRow[],
): Map<string, WeekWorked> {
  const clockHours = new Map<string, number>();
  const shortDeliveries = new Map<string, number>();
  const longDeliveries = new Map<string, number>();
  for (const c of clocks) {
    const shortDelivered =
      (Number(c.short_deliveries_count) || 0) + (Number(c.extra_short_deliveries) || 0);
    const longDelivered =
      (Number(c.long_deliveries_count) || 0) + (Number(c.extra_long_deliveries) || 0);
    if (shortDelivered > 0) {
      shortDeliveries.set(c.employee_id, (shortDeliveries.get(c.employee_id) ?? 0) + shortDelivered);
    }
    if (longDelivered > 0) {
      longDeliveries.set(c.employee_id, (longDeliveries.get(c.employee_id) ?? 0) + longDelivered);
    }
    if (c.clock_in_at && c.clock_out_at) {
      const hours = resolvedDayHours(c);
      if (hours > 0) {
        clockHours.set(c.employee_id, (clockHours.get(c.employee_id) ?? 0) + hours);
      }
    }
  }

  const scheduledHours = new Map<string, number>();
  for (const s of shifts) {
    if (s.is_day_off) continue;
    scheduledHours.set(
      s.employee_id,
      (scheduledHours.get(s.employee_id) ?? 0) + (Number(s.scheduled_hours) || 0),
    );
  }

  const result = new Map<string, WeekWorked>();
  const ids = new Set<string>([
    ...Array.from(clockHours.keys()),
    ...Array.from(shortDeliveries.keys()),
    ...Array.from(longDeliveries.keys()),
    ...Array.from(scheduledHours.keys()),
  ]);
  for (const id of Array.from(ids)) {
    const hours = clockHours.has(id) ? clockHours.get(id)! : scheduledHours.get(id) ?? 0;
    result.set(id, {
      hours: roundHoursToMinute(hours),
      shortDeliveries: shortDeliveries.get(id) ?? 0,
      longDeliveries: longDeliveries.get(id) ?? 0,
    });
  }
  return result;
}

// ---------------- cross-store weekly wage attribution ----------------
//
// Employees are not locked to one store: someone can work Mon–Wed at Hitchin and
// Thu–Fri at Stevenage — or BOTH IN ONE DAY, 12:00–17:00 at one and 17:00–close
// at the other. Pay is therefore attributed per SHIFT, not per day.
//
// This used to read the day header's store_id, which follows whichever shift is
// open or ran last (Update 98). On a cross-store day that billed all of it to
// the store of the evening shift: the afternoon store's envelope never saw the
// person at all, their away-store hours were wrongly treated as home-store NI,
// and the drops driven for one store were paid by the other.
//
// NI/cash split — HOME FIRST, THEN TOP UP (agreed with the client, Update 289).
// The weekly allowance (`bank_weekly_hours_limit`, default 20) is the
// employee's, not a store's, and it runs through their home store's payroll:
//   1. Home-store hours use the allowance first. Home hours beyond it are cash
//      at the home store — exactly as before.
//   2. If home hours fell SHORT of the allowance, the gap is filled from hours
//      worked at other stores; those hours are NI (paid via home payroll).
//   3. Whatever is left at another store after that is cash, paid by THAT store.
// Examples, limit 20:
//   Surya (home Stevenage): 5h Stevenage + 18h Hitchin → Stevenage 5 NI;
//     Hitchin 15 NI + 3 cash. (Before: Hitchin paid all 18 as cash.)
//   Pavan (home Stevenage): 40h Stevenage + 30h Hitchin → Stevenage 20 NI +
//     20 cash; Hitchin 30 cash. Unchanged — home already used the allowance.
// The home store's figures therefore never depend on any other store; only an
// away store's do. The 20h check is a week-end check on APPROVED hours, so an
// away store's payout can't be confirmed while that employee still has
// unapproved work anywhere that week (pendingTopUpApprovals).

/** A clock row carrying which store + day it belongs to. */
export type StoreClockRow = {
  employee_id: string;
  store_id: string;
  event_date: string;
  clock_in_at: string | null;
  clock_out_at: string | null;
  short_deliveries_count: number | null;
  long_deliveries_count: number | null;
  extra_short_deliveries?: number | null;
  extra_long_deliveries?: number | null;
  /** Summed shifts for the day — see resolvedDayHours(). */
  worked_hours?: number | string | null;
  /** Manager approval override — see resolvedDayHours(). */
  hours_approved?: boolean | null;
  /**
   * The APPROVED figures (migration 035) — the only ones this file pays from.
   * Each is the sum across the day's signed-off shifts, so a day whose morning
   * is approved and whose evening isn't pays the morning alone.
   */
  approved_hours?: number | string | null;
  approved_short_deliveries_count?: number | null;
  approved_long_deliveries_count?: number | null;
  approved_extra_short_deliveries?: number | null;
  approved_extra_long_deliveries?: number | null;
};

/**
 * One PAYABLE shift (migrations 029 + 035). The day header is only a summary of
 * these, and its single store_id cannot describe a day split across two stores
 * — so pay is resolved from the shifts themselves wherever they exist.
 */
export type StoreClockSessionRow = {
  employee_id: string;
  store_id: string | null;
  event_date: string;
  clock_in_at: string;
  clock_out_at: string | null;
  /** Per-shift sign-off. NOTHING on an unapproved shift is payable. */
  hours_approved?: boolean | null;
  /** The manager's correction for this shift; null means the clocked time stood. */
  approved_hours?: number | string | null;
  short_deliveries_count?: number | null;
  long_deliveries_count?: number | null;
  extra_short_deliveries?: number | null;
  extra_long_deliveries?: number | null;
};

/** What every pay screen must select to resolve StoreClockSessionRow. */
export const PAY_CLOCK_SESSION_COLUMNS =
  "employee_id, store_id, event_date, clock_in_at, clock_out_at, hours_approved, approved_hours, short_deliveries_count, long_deliveries_count, extra_short_deliveries, extra_long_deliveries";

/** What every pay screen must select to resolve ManagerPaySessionRow. */
export const MANAGER_PAY_SESSION_COLUMNS =
  "manager_id, store_id, event_date, deliveries_approved, short_deliveries_count, long_deliveries_count, extra_short_deliveries, extra_long_deliveries";

/** A completed shift's clocked length. An open one has worked nothing yet. */
function sessionHours(s: { clock_in_at: string; clock_out_at: string | null }): number {
  if (!s.clock_out_at) return 0;
  const ms = new Date(s.clock_out_at).getTime() - new Date(s.clock_in_at).getTime();
  return ms > 0 ? ms / 3_600_000 : 0;
}

/** An employee's payable week, split by the store each shift was worked at. */
type StoreWork = {
  hours: Map<string, number>;
  short: Map<string, number>;
  long: Map<string, number>;
  extraShort: Map<string, number>;
  extraLong: Map<string, number>;
};

function emptyStoreWork(): StoreWork {
  return {
    hours: new Map(),
    short: new Map(),
    long: new Map(),
    extraShort: new Map(),
    extraLong: new Map(),
  };
}

function addTo(m: Map<string, number>, key: string, n: number) {
  if (n) m.set(key, (m.get(key) ?? 0) + n);
}

/**
 * Resolve an employee's payable work for the week: the APPROVED hours and drops
 * on each signed-off SHIFT, attributed to the store that shift was worked at.
 *
 * A day's shifts are used whenever they exist; the day header stands in only
 * for a day that has none (a pre-029 row, or one hand-fixed since). The two
 * agree on a single-store day — the header's approved_hours is by definition
 * the sum of its approved shifts (see deriveDayHeader) — so the fallback is a
 * safety net, not a second rule.
 *
 * There is deliberately NO rota fallback. Scheduled hours are a plan, never a
 * record of work, and nothing on the rota has been signed off by anyone — so
 * paying them contradicts the rule that approval gates pay (migration 035). It
 * also used to pay people who never turned up: an employee rostered 30h who
 * worked none of it was billed the full 30 (Update 93). An employee whose clock
 * record is genuinely missing is corrected with a manual clock entry
 * (migration 026) and then approved, which is the path that records what they
 * actually worked.
 *
 * Note this is deliberately not resolvedDayHours(), which answers a different
 * question — "what did this person actually work" — and is what the Rota, the
 * Live board and the employee's own screens must keep showing.
 */
function resolveStoreWork(
  clocks: StoreClockRow[],
  sessions: StoreClockSessionRow[],
): StoreWork {
  const work = emptyStoreWork();
  for (const p of resolvePayableWork(clocks, sessions)) {
    addTo(work.hours, p.store_id, p.hours);
    addTo(work.short, p.store_id, p.short);
    addTo(work.long, p.store_id, p.long);
    addTo(work.extraShort, p.store_id, p.extra_short);
    addTo(work.extraLong, p.store_id, p.extra_long);
  }
  return work;
}

/** One payable piece of work: a signed-off shift, or a whole pre-029 day. */
export type PayableWork = {
  employee_id: string;
  store_id: string;
  event_date: string;
  hours: number;
  short: number;
  long: number;
  extra_short: number;
  extra_long: number;
};

/**
 * Flatten a week's clock records into payable work, each piece carrying the
 * store it was ACTUALLY worked at. This is the one place the day-vs-shift
 * question is answered; every per-store hours or cost figure is built on it.
 */
export function resolvePayableWork(
  clocks: StoreClockRow[],
  sessions: StoreClockSessionRow[],
): PayableWork[] {
  const byEmpDate = new Map<string, StoreClockSessionRow[]>();
  for (const s of sessions) {
    const k = `${s.employee_id}:${s.event_date}`;
    byEmpDate.set(k, [...(byEmpDate.get(k) ?? []), s]);
  }

  const out: PayableWork[] = [];
  for (const c of clocks) {
    if (!c.clock_in_at) continue;
    const daySessions = byEmpDate.get(`${c.employee_id}:${c.event_date}`);
    if (daySessions?.length) {
      for (const s of daySessions) {
        // Only a finished, signed-off shift is payable — and only where it was
        // worked. A shift whose store is somehow unset falls back to the day's,
        // which is the best the record can say.
        if (!s.hours_approved || !s.clock_out_at) continue;
        const storeId = s.store_id ?? c.store_id;
        if (!storeId) continue;
        out.push({
          employee_id: c.employee_id,
          store_id: storeId,
          event_date: c.event_date,
          hours: s.approved_hours != null ? Number(s.approved_hours) || 0 : sessionHours(s),
          short: Number(s.short_deliveries_count) || 0,
          long: Number(s.long_deliveries_count) || 0,
          extra_short: Number(s.extra_short_deliveries) || 0,
          extra_long: Number(s.extra_long_deliveries) || 0,
        });
      }
      continue;
    }
    if (!c.store_id) continue;
    out.push({
      employee_id: c.employee_id,
      store_id: c.store_id,
      event_date: c.event_date,
      hours: Number(c.approved_hours) || 0,
      short: Number(c.approved_short_deliveries_count) || 0,
      long: Number(c.approved_long_deliveries_count) || 0,
      extra_short: Number(c.approved_extra_short_deliveries) || 0,
      extra_long: Number(c.approved_extra_long_deliveries) || 0,
    });
  }
  return out;
}

/**
 * Approved hours per employee, per store, per DAY — for the screens that break
 * a week down by weekday. A cross-store day yields one entry per store.
 */
export function approvedHoursByEmployeeStoreDay(
  clocks: StoreClockRow[],
  sessions: StoreClockSessionRow[],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of resolvePayableWork(clocks, sessions)) {
    if (p.hours <= 0) continue;
    const k = `${p.employee_id}:${p.store_id}:${p.event_date}`;
    out.set(k, (out.get(k) ?? 0) + p.hours);
  }
  return out;
}

/**
 * Approved hours per employee per store for a week, keyed `employeeId:storeId`.
 *
 * Every screen that shows hours or labour cost PER STORE must go through this
 * rather than filtering clock days on `store_id`: that column names only the
 * store of a day's last shift, so a day split across two stores counted wholly
 * against one of them.
 */
export function approvedHoursByEmployeeStore(
  clocks: StoreClockRow[],
  sessions: StoreClockSessionRow[],
): Map<string, number> {
  const raw = new Map<string, number>();
  for (const p of resolvePayableWork(clocks, sessions)) {
    const k = `${p.employee_id}:${p.store_id}`;
    raw.set(k, (raw.get(k) ?? 0) + p.hours);
  }
  return new Map([...raw].map(([k, h]) => [k, roundHoursToMinute(h)]));
}

/** The employee fields the NI/cash split reads. */
export type NiSplitEmployee = {
  store_id?: string | null;
  hourly_cash_rate?: number | null;
  bank_weekly_hours_limit?: number | null;
};

function weeklyNiLimit(emp: NiSplitEmployee): number {
  return Math.max(0, Number(emp.bank_weekly_hours_limit ?? 20) || 0);
}

/**
 * THE NI/cash rule, over one employee's pieces of work in ONE pay week. Every
 * screen that splits hours into NI and cash goes through this — a second copy
 * would eventually disagree with the envelope.
 *
 * Pieces must cover the employee's whole week at every store. Home pieces use
 * the allowance in the order given; other-store pieces share only what home
 * left unused (see the block comment above). No cash rate ⇒ every hour is NI.
 */
export function allocateWeekNiCash<T extends { store_id: string | null; hours: number }>(
  pieces: T[],
  emp: NiSplitEmployee,
): Array<T & { niHours: number; cashHours: number }> {
  if (!worksForCash(emp)) {
    return pieces.map((p) => ({ ...p, niHours: Math.max(0, Number(p.hours) || 0), cashHours: 0 }));
  }
  const limit = weeklyNiLimit(emp);
  const isHome = (p: T) => !!emp.store_id && p.store_id === emp.store_id;
  const homeHours = pieces.reduce((s, p) => s + (isHome(p) ? Math.max(0, Number(p.hours) || 0) : 0), 0);
  let homeLeft = limit;
  let topUpLeft = Math.max(0, limit - Math.min(homeHours, limit));
  return pieces.map((p) => {
    const hours = Math.max(0, Number(p.hours) || 0);
    let ni: number;
    if (isHome(p)) {
      ni = Math.min(hours, homeLeft);
      homeLeft -= ni;
    } else {
      ni = Math.min(hours, topUpLeft);
      topUpLeft -= ni;
    }
    return { ...p, niHours: ni, cashHours: hours - ni };
  });
}

/** One employee's pay week split into NI and cash, per store and in total. */
export type WeekNiCashSplit = {
  byStore: Map<string, { hours: number; niHours: number; cashHours: number }>;
  /** Hours worked at the home store. */
  homeHours: number;
  /** NI hours taken from OTHER stores because home fell short of the limit. */
  topUpNiHours: number;
  niHours: number;
  cashHours: number;
  limit: number;
};

/**
 * The week's split from per-store hour totals. Other stores are topped up in
 * store-id order so the answer never depends on Map insertion order; with two
 * stores there is only ever one to top up from.
 */
export function splitWeekNiCash(
  hoursByStore: Map<string, number>,
  emp: NiSplitEmployee,
): WeekNiCashSplit {
  const pieces = Array.from(hoursByStore.entries())
    .map(([store_id, hours]) => ({ store_id, hours: roundHoursToMinute(Math.max(0, hours)) }))
    .sort((a, b) => {
      const ah = a.store_id === emp.store_id ? 0 : 1;
      const bh = b.store_id === emp.store_id ? 0 : 1;
      return ah - bh || a.store_id.localeCompare(b.store_id);
    });
  const byStore = new Map<string, { hours: number; niHours: number; cashHours: number }>();
  let homeHours = 0;
  let topUpNiHours = 0;
  let niHours = 0;
  let cashHours = 0;
  for (const p of allocateWeekNiCash(pieces, emp)) {
    byStore.set(p.store_id, {
      hours: p.hours,
      niHours: roundHoursToMinute(p.niHours),
      cashHours: roundHoursToMinute(p.cashHours),
    });
    if (p.store_id === emp.store_id) homeHours += p.hours;
    else topUpNiHours += p.niHours;
    niHours += p.niHours;
    cashHours += p.cashHours;
  }
  return {
    byStore,
    homeHours: roundHoursToMinute(homeHours),
    topUpNiHours: roundHoursToMinute(topUpNiHours),
    niHours: roundHoursToMinute(niHours),
    cashHours: roundHoursToMinute(cashHours),
    limit: worksForCash(emp) ? weeklyNiLimit(emp) : 0,
  };
}

/** One employee's per-store hours out of an `employeeId:storeId` keyed map. */
export function employeeHoursByStore(
  hoursByEmpStore: Map<string, number>,
  employeeId: string,
): Map<string, number> {
  const prefix = `${employeeId}:`;
  const out = new Map<string, number>();
  for (const [k, h] of hoursByEmpStore) {
    if (k.startsWith(prefix)) out.set(k.slice(prefix.length), h);
  }
  return out;
}

/**
 * Cash hours owed AT `storeId` for one employee's week. `hoursByEmpStore` must
 * hold that employee's whole week at EVERY store (approvedHoursByEmployeeStore
 * over estate-wide rows) — the top-up depends on their home-store hours.
 */
export function cashHoursAtStoreForWeek(
  hoursByEmpStore: Map<string, number>,
  storeId: string,
  emp: NiSplitEmployee & { id: string },
): number {
  return (
    splitWeekNiCash(employeeHoursByStore(hoursByEmpStore, emp.id), emp).byStore.get(storeId)
      ?.cashHours ?? 0
  );
}

/** A visiting employee whose NI top-up isn't final until the week is approved. */
export type PendingTopUpApproval = {
  employee_id: string;
  employee_name: string;
  /** Completed, unapproved work anywhere this week — date and where it was. */
  days: Array<{ date: string; store_id: string }>;
};

/**
 * Employees on `storeId`'s sheet (worked here, home elsewhere) whose NI top-up
 * isn't settled yet: the 20h check is made on the WHOLE week once every hour is
 * signed off, and this week still has unapproved work at some store. Home
 * hours decide how much NI is left; away hours decide where it lands — so a
 * pending day at either can move cash on this sheet. Someone already at the
 * limit at home can't be topped up at all, so they are never listed.
 */
export function pendingTopUpApprovals(
  storeId: string,
  employees: Array<NiSplitEmployee & { id: string; name: string }>,
  clocks: StoreClockRow[],
  sessions: StoreClockSessionRow[],
): PendingTopUpApproval[] {
  const approved = approvedHoursByEmployeeStore(clocks, sessions);
  const sessionDays = new Set(sessions.map((s) => `${s.employee_id}:${s.event_date}`));
  const headerStore = new Map(clocks.map((c) => [`${c.employee_id}:${c.event_date}`, c.store_id]));
  const unapprovedDays = (empId: string) => {
    const days = new Map<string, { date: string; store_id: string }>();
    const add = (date: string, store: string | null | undefined) => {
      if (store) days.set(`${date}|${store}`, { date, store_id: store });
    };
    for (const s of sessions) {
      if (s.employee_id !== empId || !s.clock_out_at || s.hours_approved) continue;
      add(s.event_date, s.store_id ?? headerStore.get(`${empId}:${s.event_date}`));
    }
    for (const c of clocks) {
      if (c.employee_id !== empId || sessionDays.has(`${empId}:${c.event_date}`)) continue;
      if (c.clock_in_at && c.clock_out_at && !c.hours_approved) add(c.event_date, c.store_id);
    }
    return Array.from(days.values()).sort((a, b) => a.date.localeCompare(b.date));
  };

  const out: PendingTopUpApproval[] = [];
  for (const emp of employees) {
    const homeId = emp.store_id;
    if (!homeId || homeId === storeId || !worksForCash(emp)) continue;
    if ((approved.get(`${emp.id}:${storeId}`) ?? 0) <= 0) continue;
    if ((approved.get(`${emp.id}:${homeId}`) ?? 0) >= weeklyNiLimit(emp)) continue;
    const days = unapprovedDays(emp.id);
    if (days.length) out.push({ employee_id: emp.id, employee_name: emp.name, days });
  }
  return out.sort((a, b) => a.employee_name.localeCompare(b.employee_name));
}

/**
 * Build the wage lines for ONE store's pay week, correctly handling employees
 * whose week spans multiple stores. `clocks` must cover the whole pay week
 * across ALL stores: the home-store NI rule needs to see the employee's full
 * week (their home hours may sit at a different store than `storeId`). Only
 * employees with cash and/or deliveries AT `storeId` produce a line — so it can
 * be handed the full employee roster and it will keep just those who worked at
 * the store.
 */
export function buildWageLinesForStore(
  storeId: string,
  employees: Employee[],
  clocks: StoreClockRow[],
  sessions: StoreClockSessionRow[] = [],
): WageLine[] {
  const clocksByEmp = new Map<string, StoreClockRow[]>();
  for (const c of clocks) {
    const arr = clocksByEmp.get(c.employee_id) ?? [];
    arr.push(c);
    clocksByEmp.set(c.employee_id, arr);
  }
  const sessionsByEmp = new Map<string, StoreClockSessionRow[]>();
  for (const s of sessions) {
    const arr = sessionsByEmp.get(s.employee_id) ?? [];
    arr.push(s);
    sessionsByEmp.set(s.employee_id, arr);
  }

  const lines: WageLine[] = [];
  for (const emp of employees) {
    const empClocks = clocksByEmp.get(emp.id) ?? [];
    const work = resolveStoreWork(empClocks, sessionsByEmp.get(emp.id) ?? []);
    const split = splitWeekNiCash(work.hours, emp);
    const here = split.byStore.get(storeId);
    const cashHours = here?.cashHours ?? 0;
    const topUpHere = storeId !== emp.store_id ? (here?.niHours ?? 0) : 0;

    // Deliveries come from the APPROVED shifts worked AT this store
    // (migration 035) — drops a driver logged but nobody has signed off are on
    // record and visible everywhere else, they simply aren't payable yet.
    const isDriver = hasRole(emp.position, "Driver");
    // Normal-round drops and the extra ("miscellaneous") drops are counted
    // separately so the payout sheet can show SD / LD / SM / LM, but both are
    // paid at the same per-type rate.
    let shortDeliveries = isDriver ? (work.short.get(storeId) ?? 0) : 0;
    let longDeliveries = isDriver ? (work.long.get(storeId) ?? 0) : 0;
    let shortMisc = isDriver ? (work.extraShort.get(storeId) ?? 0) : 0;
    let longMisc = isDriver ? (work.extraLong.get(storeId) ?? 0) : 0;
    shortDeliveries = Math.max(0, Math.round(shortDeliveries));
    longDeliveries = Math.max(0, Math.round(longDeliveries));
    shortMisc = Math.max(0, Math.round(shortMisc));
    longMisc = Math.max(0, Math.round(longMisc));

    const cashRate = Number(emp.hourly_cash_rate ?? 0) || 0;
    const cashWage = round2(cashHours * cashRate);
    const shortRate = isDriver
      ? emp.short_delivery_rate != null
        ? Number(emp.short_delivery_rate)
        : DELIVERY_PETROL_RATE
      : 0;
    const longRate = isDriver
      ? emp.long_delivery_rate != null
        ? Number(emp.long_delivery_rate)
        : DELIVERY_PETROL_RATE
      : 0;
    const deliveryWages = round2(
      (shortDeliveries + shortMisc) * shortRate + (longDeliveries + longMisc) * longRate,
    );
    const total = round2(cashWage + deliveryWages);
    if (total <= 0) continue;

    lines.push({
      employee_id: emp.id,
      employee_name: emp.name,
      role: emp.position ?? null,
      cash_hours: cashHours,
      cash_rate: cashRate,
      cash_wage: cashWage,
      short_deliveries_count: shortDeliveries,
      long_deliveries_count: longDeliveries,
      short_misc_count: shortMisc,
      long_misc_count: longMisc,
      short_delivery_rate: shortRate,
      long_delivery_rate: longRate,
      delivery_wages: deliveryWages,
      total_payment: total,
      ...(topUpHere > 0
        ? { ni_topup_hours: topUpHere, home_store_hours: split.homeHours, ni_limit: split.limit }
        : {}),
    });
  }
  return lines.sort((a, b) => b.total_payment - a.total_payment);
}

// ---------------- managers ----------------

/** One manager's clocked day, as the payout reads it (migration 034). */
export type ManagerPayRow = {
  manager_id: string;
  store_id: string | null;
  event_date: string;
  /** Approved drops only (migration 035) — unsigned-off drops aren't payable. */
  approved_short_deliveries_count?: number | null;
  approved_long_deliveries_count?: number | null;
  approved_extra_short_deliveries?: number | null;
  approved_extra_long_deliveries?: number | null;
};

/**
 * One manager SHIFT, as the payout reads it (migrations 031/034/035).
 *
 * The manager mirror of StoreClockSessionRow. Pay is resolved from these, not
 * from the day header, for the same reason employees' is: a day's shifts can be
 * at DIFFERENT stores, and the header carries only the last one's — so a
 * manager who covered a round at each store had the whole day billed to one.
 */
export type ManagerPaySessionRow = {
  manager_id: string;
  store_id: string | null;
  event_date: string;
  /** Only signed-off drops are payable (migration 035). */
  deliveries_approved?: boolean | null;
  short_deliveries_count?: number | null;
  long_deliveries_count?: number | null;
  extra_short_deliveries?: number | null;
  extra_long_deliveries?: number | null;
};

/** One payable round: an approved manager shift, or a whole pre-031 day. */
export type ManagerPayableDrops = {
  manager_id: string;
  store_id: string;
  event_date: string;
  short: number;
  long: number;
  extra_short: number;
  extra_long: number;
};

/**
 * Flatten a week's manager clock records into payable drops, each carrying the
 * store the round was ACTUALLY covered at. The exact counterpart of
 * resolvePayableWork, and the one place the day-vs-shift question is answered
 * for managers.
 *
 * A day's shifts are used whenever it has any; the header stands in only for a
 * day with none (a pre-031 row, or one hand-fixed since). The two agree on a
 * single-store day — the header's approved_* columns are by definition the sum
 * of its approved shifts (see deriveDayHeader) — so the fallback is a safety
 * net, not a second rule.
 */
export function resolveManagerPayableDrops(
  days: ManagerPayRow[],
  sessions: ManagerPaySessionRow[],
): ManagerPayableDrops[] {
  const byMgrDate = new Map<string, ManagerPaySessionRow[]>();
  for (const s of sessions) {
    const k = `${s.manager_id}:${s.event_date}`;
    byMgrDate.set(k, [...(byMgrDate.get(k) ?? []), s]);
  }

  const out: ManagerPayableDrops[] = [];
  for (const d of days) {
    const daySessions = byMgrDate.get(`${d.manager_id}:${d.event_date}`);
    if (daySessions?.length) {
      for (const s of daySessions) {
        // A shift whose store is somehow unset falls back to the day's, which
        // is the best the record can say.
        const storeId = s.store_id ?? d.store_id;
        if (!s.deliveries_approved || !storeId) continue;
        out.push({
          manager_id: d.manager_id,
          store_id: storeId,
          event_date: d.event_date,
          short: Number(s.short_deliveries_count) || 0,
          long: Number(s.long_deliveries_count) || 0,
          extra_short: Number(s.extra_short_deliveries) || 0,
          extra_long: Number(s.extra_long_deliveries) || 0,
        });
      }
      continue;
    }
    if (!d.store_id) continue;
    out.push({
      manager_id: d.manager_id,
      store_id: d.store_id,
      event_date: d.event_date,
      short: Number(d.approved_short_deliveries_count) || 0,
      long: Number(d.approved_long_deliveries_count) || 0,
      extra_short: Number(d.approved_extra_short_deliveries) || 0,
      extra_long: Number(d.approved_extra_long_deliveries) || 0,
    });
  }
  return out;
}

/** The manager accounts a payout may need to price and name. */
export type ManagerPayee = {
  id: string;
  name: string | null;
  short_delivery_rate?: number | null;
  long_delivery_rate?: number | null;
  /** Misc-drop rates (migration 040). Null = use the base rate above. */
  extra_short_delivery_rate?: number | null;
  extra_long_delivery_rate?: number | null;
};

/**
 * Wage lines for managers who covered deliveries at one store during the pay
 * week.
 *
 * DELIVERIES ONLY. A manager is on a fixed daily wage that this application
 * never pays — clocking in has always been monitoring for them, and that is
 * unchanged. What IS owed is the per-drop allowance for rounds they covered on
 * a busy night, which until now had nowhere to go and simply went unpaid.
 *
 * Approval IS a condition (migration 035): only shifts signed off on Daily
 * Approval are payable, and withdrawing a shift's approval takes it back off
 * this sheet. Employees, cover drivers and managers now all work this way.
 *
 * `sessions` must cover the pay week across ALL stores. Without them a day
 * falls back to its header, whose single store_id bills a cross-store day
 * wholly to the store of its last shift.
 */
export function buildManagerWageLines(
  storeId: string,
  managers: ManagerPayee[],
  days: ManagerPayRow[],
  sessions: ManagerPaySessionRow[] = [],
): WageLine[] {
  const byManager = new Map(managers.map((m) => [m.id, m]));
  const totals = new Map<string, { short: number; long: number; miscS: number; miscL: number }>();

  for (const p of resolveManagerPayableDrops(days, sessions)) {
    if (p.store_id !== storeId) continue;
    if (!byManager.has(p.manager_id)) continue;
    const acc = totals.get(p.manager_id) ?? { short: 0, long: 0, miscS: 0, miscL: 0 };
    acc.short += p.short;
    acc.long += p.long;
    acc.miscS += p.extra_short;
    acc.miscL += p.extra_long;
    totals.set(p.manager_id, acc);
  }

  const lines: WageLine[] = [];
  for (const [managerId, acc] of totals) {
    const manager = byManager.get(managerId)!;
    const shortDeliveries = Math.max(0, Math.round(acc.short));
    const longDeliveries = Math.max(0, Math.round(acc.long));
    const shortMisc = Math.max(0, Math.round(acc.miscS));
    const longMisc = Math.max(0, Math.round(acc.miscL));

    // Same fallback employees use — an unset rate is the standard petrol rate,
    // not zero, so a manager can never end up doing drops for nothing because
    // an admin hadn't filled a field in.
    const shortRate =
      manager.short_delivery_rate != null
        ? Number(manager.short_delivery_rate)
        : DELIVERY_PETROL_RATE;
    const longRate =
      manager.long_delivery_rate != null
        ? Number(manager.long_delivery_rate)
        : DELIVERY_PETROL_RATE;

    // Managers alone can price the extras differently (migration 040). The
    // fallback is the BASE rate, not the petrol rate: an admin who never sets
    // a misc rate must get the identical figure this produced before 040, so
    // no already-approved week changes value on deploy.
    const shortMiscRate =
      manager.extra_short_delivery_rate != null
        ? Number(manager.extra_short_delivery_rate)
        : shortRate;
    const longMiscRate =
      manager.extra_long_delivery_rate != null
        ? Number(manager.extra_long_delivery_rate)
        : longRate;

    const deliveryWages = round2(
      shortDeliveries * shortRate +
        longDeliveries * longRate +
        shortMisc * shortMiscRate +
        longMisc * longMiscRate,
    );
    if (deliveryWages <= 0) continue;

    lines.push({
      employee_id: "",
      manager_id: managerId,
      is_manager: true,
      employee_name: manager.name ?? "Manager",
      role: "Manager",
      // Zero, and it stays zero: their hours are salaried elsewhere.
      cash_hours: 0,
      cash_rate: 0,
      cash_wage: 0,
      short_deliveries_count: shortDeliveries,
      long_deliveries_count: longDeliveries,
      short_misc_count: shortMisc,
      long_misc_count: longMisc,
      short_delivery_rate: shortRate,
      long_delivery_rate: longRate,
      short_misc_rate: shortMiscRate,
      long_misc_rate: longMiscRate,
      delivery_wages: deliveryWages,
      total_payment: deliveryWages,
    });
  }
  return lines;
}

// ---------------- cover drivers ----------------

/** One approved cover-driver day, as read from cover_driver_hours_computed. */
export type CoverDriverPayRow = {
  cover_driver_id: string;
  driver_name: string;
  store_id: string;
  work_date: string;
  total_hours_worked: number | string;
  hourly_rate_snapshot: number | string;
  short_deliveries: number | string;
  long_deliveries: number | string;
  /** Beyond the normal round, snapshotted separately since migration 041. */
  extra_short_deliveries: number | string;
  extra_long_deliveries: number | string;
  short_rate_snapshot: number | string | null;
  long_rate_snapshot: number | string | null;
  approved: boolean;
};

/**
 * Wage lines for cover drivers working at one store during the pay week.
 *
 * Differs from the employee builder in two ways that matter:
 *   * ONLY APPROVED DAYS COUNT. An employee's cash is derived from clock rows,
 *     but a cover driver's pay is settled at approval, where the rates were
 *     snapshotted. Paying from unapproved days would hand over cash a manager
 *     hasn't signed off.
 *   * The rates come from the snapshot on the approved row, never from the
 *     driver's current profile — so changing someone's rate can't silently
 *     restate a week that's already been approved.
 *
 * Cash only: every hour is cash, so there is no NI/bank split to apply.
 */
export function buildCoverDriverWageLines(
  storeId: string,
  rows: CoverDriverPayRow[],
): WageLine[] {
  const byDriver = new Map<
    string,
    {
      name: string;
      hours: number;
      rate: number;
      short: number;
      long: number;
      shortMisc: number;
      longMisc: number;
      shortRate: number;
      longRate: number;
    }
  >();

  for (const r of rows) {
    if (!r.approved) continue;
    if (r.store_id !== storeId) continue;

    const hours = Number(r.total_hours_worked) || 0;
    const rate = Number(r.hourly_rate_snapshot) || 0;
    const short = Math.max(0, Math.round(Number(r.short_deliveries) || 0));
    const long = Math.max(0, Math.round(Number(r.long_deliveries) || 0));
    const shortMisc = Math.max(0, Math.round(Number(r.extra_short_deliveries) || 0));
    const longMisc = Math.max(0, Math.round(Number(r.extra_long_deliveries) || 0));
    const shortRate = Number(r.short_rate_snapshot) || 0;
    const longRate = Number(r.long_rate_snapshot) || 0;

    const acc = byDriver.get(r.cover_driver_id) ?? {
      name: r.driver_name,
      hours: 0,
      rate,
      short: 0,
      long: 0,
      shortMisc: 0,
      longMisc: 0,
      shortRate,
      longRate,
    };
    acc.hours += hours;
    acc.short += short;
    acc.long += long;
    acc.shortMisc += shortMisc;
    acc.longMisc += longMisc;
    // Rates are snapshot per day. If a rate changed mid-week the later day
    // wins for display, but the money below is summed per day so the total
    // stays correct either way.
    acc.rate = rate || acc.rate;
    acc.shortRate = shortRate || acc.shortRate;
    acc.longRate = longRate || acc.longRate;
    byDriver.set(r.cover_driver_id, acc);
  }

  // Sum the money per DAY, not from the aggregated hours × a single rate, so a
  // mid-week rate change is paid exactly as approved.
  const moneyByDriver = new Map<string, { cash: number; delivery: number }>();
  for (const r of rows) {
    if (!r.approved || r.store_id !== storeId) continue;
    const cash =
      (Number(r.total_hours_worked) || 0) * (Number(r.hourly_rate_snapshot) || 0);
    const delivery =
      ((Number(r.short_deliveries) || 0) + (Number(r.extra_short_deliveries) || 0)) *
        (Number(r.short_rate_snapshot) || 0) +
      ((Number(r.long_deliveries) || 0) + (Number(r.extra_long_deliveries) || 0)) *
        (Number(r.long_rate_snapshot) || 0);
    const acc = moneyByDriver.get(r.cover_driver_id) ?? { cash: 0, delivery: 0 };
    acc.cash += cash;
    acc.delivery += delivery;
    moneyByDriver.set(r.cover_driver_id, acc);
  }

  const lines: WageLine[] = [];
  for (const [driverId, acc] of byDriver) {
    const money = moneyByDriver.get(driverId) ?? { cash: 0, delivery: 0 };
    const cashWage = round2(money.cash);
    const deliveryWages = round2(money.delivery);
    const total = round2(cashWage + deliveryWages);
    if (total <= 0) continue;

    lines.push({
      employee_id: "",
      cover_driver_id: driverId,
      is_cover_driver: true,
      employee_name: acc.name,
      role: "Cover Driver",
      cash_hours: roundHoursToMinute(acc.hours),
      cash_rate: acc.rate,
      cash_wage: cashWage,
      short_deliveries_count: acc.short,
      long_deliveries_count: acc.long,
      short_misc_count: acc.shortMisc,
      long_misc_count: acc.longMisc,
      short_delivery_rate: acc.shortRate,
      long_delivery_rate: acc.longRate,
      delivery_wages: deliveryWages,
      total_payment: total,
    });
  }
  return lines;
}
