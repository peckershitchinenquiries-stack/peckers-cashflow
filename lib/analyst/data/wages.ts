// PMS money figures the analyst could not reach before: today's live wage bill
// (the Live board's "Wage so far"), pay owed so far this week (approved, not yet
// paid), and the NI Monthly summary. All READ-ONLY, through the admin's own
// session, reusing the app's calculations rather than restating them.
import { createServerSupabase } from "@/lib/supabase-server";
import { getPrePaymentSummary } from "@/app/actions/payouts";
import { coverDriverPay, totalDeliveries } from "@/lib/cover-driver-hours";
import { loadManualNiRows, loadNiRows } from "@/lib/ni-data";
import { clockedHours, liveDayWorkedHours } from "@/lib/utils";
import { shortStore } from "@/lib/vm-analytics/constants";
import type { NiRow } from "@/components/ni/NiMonthlyView";
import { addDaysIso, assertMonth, mondayOf, r2, resolveStores, runTool, todayLondon } from "./common";
import type { AnalystResult, StoreInput, StoreKey } from "./types";

async function pmsStores(store: StoreKey) {
  const stores = await resolveStores(store);
  const unmapped = stores.filter((s) => !s.pmsId).map((s) => shortStore(s.vmName));
  if (unmapped.length) throw new Error(`No PMS store is mapped to ${unmapped.join(", ")} (stores.vm_store_name).`);
  return stores.map((s) => ({ id: s.pmsId!, name: shortStore(s.vmName) }));
}

// ── Live wage bill ───────────────────────────────────────────────────────────

type WageLine = { name: string; type: "employee" | "manager" | "cover_driver"; store: string; hours: number | null; on_shift: boolean; wage_so_far: number };
type GroupTotals = { people: number; on_shift: number; wage_so_far: number };

export type LiveWageBillData = {
  date: string;
  as_of_london: string;
  people: WageLine[];
  totals: {
    all_stores: GroupTotals & { employees: number; managers: number; cover_drivers: number };
    by_store: Record<string, GroupTotals & { employees: number; managers: number; cover_drivers: number }>;
  };
};

type Emp = { id: string; name: string; store_id: string | null; employment_status: string; hourly_rate: number | null; hourly_ni_rate: number | null };
type Session = { employee_id: string; store_id: string | null; clock_in_at: string; clock_out_at: string | null };
type Header = { employee_id: string; store_id: string | null; clock_in_at: string | null; clock_out_at: string | null; worked_hours: number | null };
type Manager = { id: string; name: string | null; username: string | null; store_id: string | null; fixed_daily_wage: number | null };
type ManagerClock = { manager_id: string; store_id: string | null; clock_in_at: string | null; clock_out_at: string | null };
type ManagerShift = { manager_id: string; store_id: string | null };
type Cover = { id: string; name: string; store_id: string | null; hourly_cash_rate: number | null; short_delivery_rate: number | null; long_delivery_rate: number | null };
type CoverClock = {
  cover_driver_id: string; store_id: string | null; clock_in_at: string | null; clock_out_at: string | null;
  short_deliveries_count: number | null; long_deliveries_count: number | null; extra_short_deliveries: number | null; extra_long_deliveries: number | null;
};
type CoverShift = { cover_driver_id: string; store_id: string | null; is_day_off: boolean | null };

/**
 * Mirrors the Live board's per-store "Wage so far" (components/live/LiveDashboard.tsx):
 * employees = hours clocked HERE so far × NI rate (else hourly rate), managers =
 * fixed daily wage once clocked in, cover drivers = hours × cash rate + drops.
 */
export async function getLiveWageBill(input: StoreInput): Promise<AnalystResult<LiveWageBillData>> {
  return runTool("get_live_wage_bill", async () => {
    const stores = await pmsStores(input.store);
    const storeName = new Map(stores.map((s) => [s.id, s.name]));
    const today = todayLondon();
    const now = new Date();
    const sb = createServerSupabase();
    const [emps, sessions, headers, managers, mClocks, mShifts, covers, cClocks, cShifts] = await Promise.all([
      sb.from("employees").select("id, name, store_id, employment_status, hourly_rate, hourly_ni_rate").neq("employment_status", "left"),
      sb.from("clock_sessions").select("employee_id, store_id, clock_in_at, clock_out_at").eq("event_date", today),
      sb.from("clock_events").select("employee_id, store_id, clock_in_at, clock_out_at, worked_hours").eq("event_date", today),
      sb.from("allowed_users").select("id, name, username, store_id, fixed_daily_wage").eq("role", "manager"),
      sb.from("manager_clock_events").select("manager_id, store_id, clock_in_at, clock_out_at").eq("event_date", today),
      sb.from("manager_shifts").select("manager_id, store_id").eq("shift_date", today),
      sb.from("cover_drivers").select("id, name, store_id, hourly_cash_rate, short_delivery_rate, long_delivery_rate").eq("is_active", true),
      sb.from("cover_driver_clock_events")
        .select("cover_driver_id, store_id, clock_in_at, clock_out_at, short_deliveries_count, long_deliveries_count, extra_short_deliveries, extra_long_deliveries")
        .eq("event_date", today),
      sb.from("cover_driver_shifts").select("cover_driver_id, store_id, is_day_off").eq("shift_date", today),
    ]);
    // A failed read must not look like a quiet day with nobody paid.
    const failed = [emps, sessions, headers, managers, mClocks, mShifts, covers, cClocks, cShifts].find((r) => r.error);
    if (failed?.error) throw new Error(`Could not read today's clock data: ${failed.error.message}`);

    const people: WageLine[] = [];
    const sessionList = (sessions.data ?? []) as Session[];
    const headerByEmp = new Map(((headers.data ?? []) as Header[]).map((h) => [h.employee_id, h]));
    for (const e of ((emps.data ?? []) as Emp[]).filter((x) => x.employment_status === "active")) {
      const rate = Number(e.hourly_ni_rate ?? e.hourly_rate ?? 0) || 0;
      const mine = sessionList.filter((s) => s.employee_id === e.id);
      const header = headerByEmp.get(e.id);
      for (const s of stores) {
        const here = mine.filter((x) => x.store_id === s.id);
        // The header stands in only for a pre-029 day with no sessions, on its own store.
        const headerHere = mine.length === 0 && header?.store_id === s.id && header.clock_in_at ? header : null;
        if (!here.length && !headerHere) continue;
        const hours = here.length
          ? here.reduce((t, x) => t + clockedHours(x.clock_in_at, x.clock_out_at, now), 0)
          : liveDayWorkedHours(headerHere!, undefined, now);
        people.push({
          name: e.name,
          type: "employee",
          store: s.name,
          hours: r2(hours),
          on_shift: here.some((x) => !x.clock_out_at) || Boolean(headerHere && !headerHere.clock_out_at),
          wage_so_far: r2(hours * rate),
        });
      }
    }

    const mClockBy = new Map(((mClocks.data ?? []) as ManagerClock[]).map((c) => [c.manager_id, c]));
    const mShiftBy = new Map(((mShifts.data ?? []) as ManagerShift[]).map((c) => [c.manager_id, c]));
    for (const m of (managers.data ?? []) as Manager[]) {
      const c = mClockBy.get(m.id);
      if (!c?.clock_in_at) continue; // no clock-in, no wage
      const at = c.store_id ?? mShiftBy.get(m.id)?.store_id ?? m.store_id;
      if (!at || !storeName.has(at)) continue;
      people.push({
        name: m.name || m.username || "Manager",
        type: "manager",
        store: storeName.get(at)!,
        hours: null,
        on_shift: !c.clock_out_at,
        wage_so_far: r2(Number(m.fixed_daily_wage) || 0),
      });
    }

    const cClockBy = new Map(((cClocks.data ?? []) as CoverClock[]).map((c) => [c.cover_driver_id, c]));
    const cShiftBy = new Map(((cShifts.data ?? []) as CoverShift[]).map((c) => [c.cover_driver_id, c]));
    for (const d of (covers.data ?? []) as Cover[]) {
      const c = cClockBy.get(d.id);
      if (!c?.clock_in_at) continue;
      const s = cShiftBy.get(d.id);
      const at = c.store_id ?? (s && !s.is_day_off ? s.store_id : null) ?? d.store_id;
      if (!at || !storeName.has(at)) continue;
      const hours = clockedHours(c.clock_in_at, c.clock_out_at, now);
      people.push({
        name: d.name,
        type: "cover_driver",
        store: storeName.get(at)!,
        hours: r2(hours),
        on_shift: !c.clock_out_at,
        wage_so_far: r2(
          coverDriverPay({
            hours,
            hourlyRate: Number(d.hourly_cash_rate) || 0,
            shortDeliveries: totalDeliveries(c.short_deliveries_count, c.extra_short_deliveries),
            longDeliveries: totalDeliveries(c.long_deliveries_count, c.extra_long_deliveries),
            shortRate: d.short_delivery_rate,
            longRate: d.long_delivery_rate,
          }),
        ),
      });
    }

    const tally = (list: WageLine[]) => ({
      people: list.length,
      on_shift: list.filter((p) => p.on_shift).length,
      wage_so_far: r2(list.reduce((t, p) => t + p.wage_so_far, 0)),
      employees: list.filter((p) => p.type === "employee").length,
      managers: list.filter((p) => p.type === "manager").length,
      cover_drivers: list.filter((p) => p.type === "cover_driver").length,
    });
    const asOf = now.toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });

    return {
      scope: { store: input.store, date: today },
      sources: ["Live board 'Wage so far' rules over today's clock rows (clock_sessions, manager and cover-driver clock events)"],
      units: { wage_so_far: "GBP", hours: "hours so far (decimal)" },
      data: {
        date: today,
        as_of_london: asOf,
        people: people.sort((a, b) => a.store.localeCompare(b.store) || b.wage_so_far - a.wage_so_far),
        totals: {
          all_stores: tally(people),
          by_store: Object.fromEntries(stores.map((s) => [s.name, tally(people.filter((p) => p.store === s.name))])),
        },
      },
      missing: [],
      notes: [
        `As of ${asOf} UK time; open shifts are counted up to now, so the figure grows until everyone clocks out.`,
        "Employees are valued at their NI hourly rate (else their hourly rate), as the Live board does. This is the day's cost so far, not what the Tuesday payout will pay in cash.",
        "Managers count their fixed daily wage once clocked in. Cover drivers: hours × cash rate plus their drops.",
      ],
    };
  });
}

// ── Pay owed so far this week ────────────────────────────────────────────────

export type PayOwedData = {
  work_week: { start: string; end: string; so_far_to: string };
  paid_on: string;
  stores: Array<{
    store: string;
    cash_wages: number;
    delivery_wages: number;
    total_owed: number;
    people: number;
    lines: Array<{ name: string; type: string; cash_hours: number; cash_wage: number; delivery_wages: number; total: number }>;
    load_error: string | null;
  }>;
  totals: { cash_wages: number; delivery_wages: number; total_owed: number; people: number };
};

/**
 * The live payout sheet for NEXT Tuesday, which pays this Mon–Sun week: only
 * APPROVED work, through getPrePaymentSummary (the sheet's own read-only path).
 */
export async function getPayOwed(input: StoreInput): Promise<AnalystResult<PayOwedData>> {
  return runTool("get_pay_owed", async () => {
    const stores = await pmsStores(input.store);
    const today = todayLondon();
    const workStart = mondayOf(today);
    const payoutWeek = addDaysIso(workStart, 7);
    const summaries = await Promise.all(stores.map((s) => getPrePaymentSummary({ store_id: s.id, week_start: payoutWeek })));
    const missing: string[] = [];
    const rows = stores.map((s, i) => {
      const sum = summaries[i];
      if (sum.load_error) missing.push(`${s.name}: a query behind the sheet failed (${sum.load_error}); its figures are not reliable.`);
      return {
        store: s.name,
        cash_wages: r2(sum.total_cash_wages),
        delivery_wages: r2(sum.total_delivery_wages),
        total_owed: r2(sum.grand_total_wages),
        people: sum.lines.length,
        lines: sum.lines.map((l) => ({
          name: l.employee_name,
          type: l.is_manager ? "manager (drops)" : l.is_cover_driver ? "cover driver" : "employee",
          cash_hours: r2(l.cash_hours),
          cash_wage: r2(l.cash_wage),
          delivery_wages: r2(l.delivery_wages),
          total: r2(l.total_payment),
        })),
        load_error: sum.load_error ?? null,
      };
    });
    return {
      scope: { store: input.store, work_week: workStart },
      sources: ["Tuesday payout sheet, computed live (getPrePaymentSummary) for the payout week of " + payoutWeek],
      units: { cash_wages: "GBP", delivery_wages: "GBP", total_owed: "GBP", cash_hours: "hours" },
      data: {
        work_week: { start: workStart, end: addDaysIso(workStart, 6), so_far_to: today },
        paid_on: addDaysIso(payoutWeek, 1),
        stores: rows,
        totals: {
          cash_wages: r2(rows.reduce((t, r) => t + r.cash_wages, 0)),
          delivery_wages: r2(rows.reduce((t, r) => t + r.delivery_wages, 0)),
          total_owed: r2(rows.reduce((t, r) => t + r.total_owed, 0)),
          people: rows.reduce((t, r) => t + r.people, 0),
        },
      },
      missing,
      notes: [
        `Owed so far for work week ${workStart}–${addDaysIso(workStart, 6)}, to be paid Tue ${addDaysIso(payoutWeek, 1)}. Only APPROVED work counts; unapproved days are not owed yet (get_pending_approvals lists them).`,
        "This is the CASH sheet: NI/bank hours go through payroll (PAYE) and are not on it. The 20-hour NI check is made on the finished week, so mid-week some hours that will end up as cash still read as NI; the figure can rise as the week completes.",
        "Last week's payout (paid this Tuesday) is a separate sheet: use get_payouts for it.",
      ],
    };
  });
}

// ── NI Monthly ───────────────────────────────────────────────────────────────

type NiTotals = { people: number; total_hours: number; ni_hours: number; ni_wages: number; cash_hours: number; cash_wages: number };

export type NiMonthlyData = {
  month: string;
  by_store: Array<{ store: string; totals: NiTotals; people: Array<Omit<NiRow, "store_id" | "employee_id" | "id" | "month"> & { manual: boolean }> }>;
  totals: NiTotals;
};

function niTotals(rows: NiRow[]): NiTotals {
  return {
    people: rows.length,
    total_hours: r2(rows.reduce((t, r) => t + r.total_hours, 0)),
    ni_hours: r2(rows.reduce((t, r) => t + r.ni_hours, 0)),
    ni_wages: r2(rows.reduce((t, r) => t + r.ni_wages, 0)),
    cash_hours: r2(rows.reduce((t, r) => t + r.cash_hours, 0)),
    cash_wages: r2(rows.reduce((t, r) => t + r.cash_wages, 0)),
  };
}

/** The NI Monthly page's figures (lib/ni-data.ts), per store as the page shows them, manual lines included. */
export async function getNiMonthly(input: StoreInput & { month: string }): Promise<AnalystResult<NiMonthlyData>> {
  return runTool("get_ni_monthly", async () => {
    const month = assertMonth(input.month);
    const stores = await pmsStores(input.store);
    const thisMonth = todayLondon().slice(0, 7);
    if (month > thisMonth) throw new Error(`${month} is in the future.`);
    const loaded = await Promise.all(stores.map(async (s) => {
      const [auto, manual] = await Promise.all([loadNiRows(s.id), loadManualNiRows(s.id)]);
      return { s, rows: [...auto, ...manual].filter((r) => r.month === month) };
    }));
    const all = loaded.flatMap((l) => l.rows);
    const missing: string[] = [];
    for (const l of loaded) if (l.rows.length === 0) missing.push(`${l.s.name}: no NI rows for ${month} (nothing approved that month, more than 12 months back, or the read failed).`);
    const notes = [
      "NI is capped at the monthly policy figure (20 h/week × 52 ÷ 12 = 86 h 40 min, or the person's own weekly limit) and the rest is cash. Reporting only: the Tuesday payout still pays the weekly 20-hour rule.",
      "Only approved hours, in the calendar month they were worked. Manual (off-system) NI lines added on the page are included and marked manual.",
    ];
    if (month === thisMonth) notes.push(`${month} is the current month, so it is only partly worked and approved.`);
    return {
      scope: { store: input.store, month },
      sources: ["NI Monthly Summary (lib/ni-data.ts: approved hours per shift, home-first NI allocation, plus manual_ni_records)"],
      units: { "*_hours": "hours", "*_wages": "GBP" },
      data: {
        month,
        by_store: loaded.map((l) => ({
          store: l.s.name,
          totals: niTotals(l.rows),
          people: l.rows
            .sort((a, b) => a.employee_name.localeCompare(b.employee_name))
            .map((r) => ({
              employee_name: r.employee_name,
              total_hours: r2(r.total_hours),
              ni_hours: r2(r.ni_hours),
              ni_wages: r2(r.ni_wages),
              cash_hours: r2(r.cash_hours),
              cash_wages: r2(r.cash_wages),
              manual: r.manual === true,
            })),
        })),
        totals: niTotals(all),
      },
      missing,
      notes,
    };
  });
}
