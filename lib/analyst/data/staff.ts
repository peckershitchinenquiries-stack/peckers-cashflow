// Curated staff tools over the analyst_ro views (attendance, shifts, rota,
// approvals). Fixed, parameterised SQL through the same read-only role as
// run_readonly_query, so common staff questions need no model-written SQL.
// Every count and sum is done in SQL, never in the caller.
import "server-only";
import { shortStore } from "@/lib/vm-analytics/constants";
import { addDaysIso, checkRange, resolveStores, runTool, todayLondon } from "./common";
import { queryAnalystViews } from "./readonly-sql";
import type { AnalystResult, RangeInput, StoreInput, StoreKey } from "./types";

const LIST_CAP = 200;
const SOURCE = "PMS analyst_ro views (read-only role analyst_reader)";

type Scope = { ids: string[] | null; missing: string[] };

/** PMS store ids to filter on; null = every store (nothing filtered out). */
async function storeScope(store: StoreKey): Promise<Scope> {
  const stores = await resolveStores(store);
  const missing = stores.filter((s) => !s.pmsId).map((s) => `${shortStore(s.vmName)}: no PMS store mapped (stores.vm_store_name).`);
  if (store === "all") return { ids: null, missing };
  const ids = stores.map((s) => s.pmsId).filter((x): x is string => Boolean(x));
  if (!ids.length) throw new Error(`No PMS store is mapped to "${store}".`);
  return { ids, missing };
}

const STORE_FILTER = (col: string, n: number) => `($${n}::uuid[] is null or ${col} = any($${n}::uuid[]))`;

/** Grouping-set totals: one row per store × person type, per store, and overall. */
export type CountRow = {
  store: string | null;
  person_type: string | null;
  /** True on the all-stores row. */
  all_stores: boolean;
  /** True on a row that covers every person type. */
  all_types: boolean;
  people: number;
  days?: number;
  shifts?: number;
  worked_hours?: number | null;
  still_clocked_in?: number;
};

function grouped<T extends { all_stores: unknown; all_types: unknown }>(rows: T[]): T[] {
  return rows.map((r) => ({ ...r, all_stores: Number(r.all_stores) === 1, all_types: Number(r.all_types) === 1 }));
}

// ── get_attendance ───────────────────────────────────────────────────────────

export type AttendanceData = {
  counts: CountRow[];
  days: Array<{
    work_date: string;
    name: string;
    person_type: string;
    store: string | null;
    first_in: string | null;
    last_out: string | null;
    still_clocked_in: boolean;
    worked_hours: number | null;
    shift_count: number;
    approval_state: string;
    auto_clocked_out: boolean;
    manual_entry: boolean;
  }>;
  truncated: boolean;
};

/** Who worked on a day (or up to 7 days): one row per person per day, with counts done in SQL. */
export async function getAttendance(input: RangeInput): Promise<AnalystResult<AttendanceData>> {
  return runTool("get_attendance", async () => {
    checkRange(input.from, input.to, 7);
    const scope = await storeScope(input.store);
    const params = [input.from, input.to, scope.ids];
    const where = `work_date between $1::date and $2::date and ${STORE_FILTER("store_id", 3)}`;
    const [counts, days] = await Promise.all([
      queryAnalystViews<CountRow>(
        `select case when grouping(store) = 1 then null else store end as store,
                case when grouping(person_type) = 1 then null else person_type end as person_type,
                grouping(store) as all_stores, grouping(person_type) as all_types,
                count(distinct (person_type, person_id))::int as people,
                count(*)::int as days,
                round(sum(worked_hours), 2) as worked_hours,
                (count(*) filter (where still_clocked_in))::int as still_clocked_in
           from analyst_ro.attendance_days
          where ${where}
          group by grouping sets ((store, person_type), (store), ())
          order by grouping(store), store, grouping(person_type), person_type`,
        params,
      ),
      queryAnalystViews<AttendanceData["days"][number]>(
        `select work_date::text as work_date, name, person_type, store,
                to_char(first_clock_in_london, 'HH24:MI') as first_in,
                to_char(last_clock_out_london, 'HH24:MI') as last_out,
                still_clocked_in, worked_hours, shift_count, approval_state, auto_clocked_out, manual_entry
           from analyst_ro.attendance_days
          where ${where}
          order by work_date, store, person_type, name
          limit ${LIST_CAP + 1}`,
        params,
      ),
    ]);
    const notes = [
      "One row per person per day. The store is where the day's latest (or open) shift was; a day split across both stores shows the last one.",
      "worked_hours is raw clocked time from completed shifts, not the approved (paid) figure. NULL while every shift that day is still open.",
      "Managers' days count as attendance only when they clocked in; drops logged without clocking are not attendance.",
    ];
    if (input.to >= todayLondon()) notes.push("The range includes today, so the figures are still changing.");
    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: [`${SOURCE}: attendance_days — the same clock records as the Live board and Daily Approval`],
      units: { worked_hours: "hours (decimal)", first_in: "UK time", last_out: "UK time" },
      data: { counts: grouped(counts), days: days.slice(0, LIST_CAP), truncated: days.length > LIST_CAP },
      missing: scope.missing,
      notes,
    };
  });
}

// ── get_on_shift_now ─────────────────────────────────────────────────────────

export type OnShiftData = {
  as_of_london: string;
  counts: CountRow[];
  on_shift: Array<{
    name: string;
    person_type: string;
    store: string | null;
    work_date: string;
    clock_in: string;
    hours_so_far: number;
    manual_entry: boolean;
    open_since_earlier_day: boolean;
  }>;
  booked_not_clocked_in: Array<{ name: string; person_type: string; store: string | null; start_time: string; end_time: string | null }>;
};

/** Everyone clocked in right now, plus anyone booked to be working now who hasn't clocked in. */
export async function getOnShiftNow(input: StoreInput): Promise<AnalystResult<OnShiftData>> {
  return runTool("get_on_shift_now", async () => {
    const scope = await storeScope(input.store);
    const params = [scope.ids];
    const open = `still_clocked_in and ${STORE_FILTER("store_id", 1)}`;
    const [counts, onShift, booked, clock] = await Promise.all([
      queryAnalystViews<CountRow>(
        `select case when grouping(store) = 1 then null else store end as store,
                case when grouping(person_type) = 1 then null else person_type end as person_type,
                grouping(store) as all_stores, grouping(person_type) as all_types,
                count(distinct (person_type, person_id))::int as people,
                count(*)::int as shifts
           from analyst_ro.shifts
          where ${open}
          group by grouping sets ((store, person_type), (store), ())
          order by grouping(store), store, grouping(person_type), person_type`,
        params,
      ),
      queryAnalystViews<OnShiftData["on_shift"][number]>(
        `select name, person_type, store, work_date::text as work_date,
                to_char(clock_in_london, 'HH24:MI') as clock_in,
                round((extract(epoch from (now() at time zone 'Europe/London') - clock_in_london) / 3600.0)::numeric, 2) as hours_so_far,
                manual_entry,
                work_date < (now() at time zone 'Europe/London')::date as open_since_earlier_day
           from analyst_ro.shifts
          where ${open}
          order by store, person_type, clock_in_london
          limit ${LIST_CAP}`,
        params,
      ),
      queryAnalystViews<OnShiftData["booked_not_clocked_in"][number]>(
        `select rb.name, rb.person_type, rb.store,
                to_char(rb.start_time, 'HH24:MI') as start_time, to_char(rb.end_time, 'HH24:MI') as end_time
           from analyst_ro.rota_bookings rb
          where rb.shift_date = (now() at time zone 'Europe/London')::date
            and not rb.is_day_off and not rb.auto_created_from_clock_in
            and rb.start_time is not null
            and rb.start_time <= (now() at time zone 'Europe/London')::time
            and (rb.end_time is null or rb.end_time > (now() at time zone 'Europe/London')::time)
            and ${STORE_FILTER("rb.store_id", 1)}
            and not exists (
              select 1 from analyst_ro.shifts s
               where s.person_type = rb.person_type and s.person_id = rb.person_id
                 and s.work_date = rb.shift_date and s.still_clocked_in)
          order by rb.store, rb.start_time, rb.name
          limit ${LIST_CAP}`,
        params,
      ),
      queryAnalystViews<{ now_london: string }>(`select to_char(now() at time zone 'Europe/London', 'YYYY-MM-DD HH24:MI') as now_london`, []),
    ]);
    const notes = [
      "On shift = a shift with a clock-in and no clock-out yet, as on the Live board.",
      "booked_not_clocked_in = a rota booking covering this moment with no open shift for that person. They may have finished early, be late, or the booking may be stale.",
    ];
    if (onShift.some((r) => r.open_since_earlier_day)) {
      notes.push("Some open shifts started on an earlier day: probably a forgotten clock-out that the nightly sweep has not closed yet.");
    }
    return {
      scope: { store: input.store },
      sources: [`${SOURCE}: shifts and rota_bookings — the same records as the Live board`],
      units: { hours_so_far: "hours (decimal)", clock_in: "UK time", start_time: "UK time" },
      data: { as_of_london: clock[0]?.now_london ?? "", counts: grouped(counts), on_shift: onShift, booked_not_clocked_in: booked },
      missing: scope.missing,
      notes,
    };
  });
}

// ── get_pending_approvals ────────────────────────────────────────────────────

export type PendingData = {
  counts: Array<{ store: string | null; all_stores: boolean; all_types: boolean; person_type: string | null; people: number; items: number; oldest_date: string | null }>;
  by_date: Array<{ work_date: string; store: string | null; items: number }>;
  items: Array<{
    work_date: string;
    store: string | null;
    name: string;
    person_type: string;
    waiting_for: string;
    clock_in: string | null;
    clock_out: string | null;
    clocked_hours: number | null;
    deliveries: number;
    auto_clocked_out: boolean;
    manual_entry: boolean;
  }>;
  truncated: boolean;
};

/** Completed work still waiting for a manager's sign-off on Daily Approval (nothing here is paid yet). */
export async function getPendingApprovals(input: StoreInput): Promise<AnalystResult<PendingData>> {
  return runTool("get_pending_approvals", async () => {
    const scope = await storeScope(input.store);
    const params = [scope.ids];
    const where = STORE_FILTER("store_id", 1);
    const [counts, byDate, items] = await Promise.all([
      queryAnalystViews<PendingData["counts"][number]>(
        `select case when grouping(store) = 1 then null else store end as store,
                case when grouping(person_type) = 1 then null else person_type end as person_type,
                grouping(store) as all_stores, grouping(person_type) as all_types,
                count(distinct (person_type, person_id))::int as people,
                count(*)::int as items,
                min(work_date)::text as oldest_date
           from analyst_ro.pending_approvals
          where ${where}
          group by grouping sets ((store, person_type), (store), ())
          order by grouping(store), store, grouping(person_type), person_type`,
        params,
      ),
      queryAnalystViews<PendingData["by_date"][number]>(
        `select work_date::text as work_date, store, count(*)::int as items
           from analyst_ro.pending_approvals
          where ${where}
          group by work_date, store
          order by work_date desc, store
          limit 60`,
        params,
      ),
      queryAnalystViews<PendingData["items"][number]>(
        `select work_date::text as work_date, store, name, person_type, waiting_for,
                to_char(clock_in_london, 'HH24:MI') as clock_in, to_char(clock_out_london, 'HH24:MI') as clock_out,
                clocked_hours, deliveries::int as deliveries, auto_clocked_out, manual_entry
           from analyst_ro.pending_approvals
          where ${where}
          order by work_date desc, store, name
          limit ${LIST_CAP + 1}`,
        params,
      ),
    ]);
    return {
      scope: { store: input.store },
      sources: [`${SOURCE}: pending_approvals — what Daily Approval lists as not yet signed off`],
      units: { clocked_hours: "hours (decimal, raw)", deliveries: "drops" },
      data: { counts: grouped(counts), by_date: byDate, items: items.slice(0, LIST_CAP), truncated: items.length > LIST_CAP },
      missing: scope.missing,
      notes: [
        "One row per shift (employees, managers' drops) or per day (cover drivers). Open shifts are not listed: they cannot be approved until clocked out.",
        "Nothing here reaches the Tuesday payout until it is approved.",
      ],
    };
  });
}

// ── get_attendance_issues ────────────────────────────────────────────────────

export type IssueCounts = {
  store: string | null;
  all_stores: boolean;
  attendance_days: number;
  people: number;
  worked_hours: number | null;
  unapproved_days: number;
  auto_clock_outs: number;
  manual_entries: number;
};

export type AttendanceIssuesData = {
  checked_to: string;
  /** False when the range has no past day yet, so missed shifts were not checked. */
  missed_checked: boolean;
  counts: IssueCounts[];
  missed_by_store: Array<{ store: string | null; all_stores: boolean; missed_shifts: number }>;
  /** Per-person counts, so "who was auto clocked out most" is read off, never counted by hand. */
  by_person: Array<{ name: string; person_type: string; auto_clock_outs: number; manual_entries: number; unapproved_days: number }>;
  missed_shifts: Array<{ shift_date: string; store: string | null; name: string; person_type: string; start_time: string | null; end_time: string | null }>;
  auto_clock_outs: Array<{ work_date: string; store: string | null; name: string; person_type: string }>;
  manual_entries: Array<{ work_date: string; store: string | null; name: string; person_type: string }>;
};

/**
 * Attendance health for a range (up to 31 days): days worked, unapproved days,
 * auto clock-outs, manual entries and booked shifts nobody clocked in for.
 */
export async function getAttendanceIssues(input: RangeInput): Promise<AnalystResult<AttendanceIssuesData>> {
  return runTool("get_attendance_issues", async () => {
    checkRange(input.from, input.to, 31);
    const scope = await storeScope(input.store);
    const yesterday = addDaysIso(todayLondon(), -1);
    // A booking today may simply not have started yet, so "missed" stops at yesterday.
    const missedTo = input.to < yesterday ? input.to : yesterday;
    const params = [input.from, input.to, scope.ids];
    const where = `work_date between $1::date and $2::date and ${STORE_FILTER("store_id", 3)}`;
    const missedSql = `
      from analyst_ro.rota_bookings rb
     where rb.shift_date between $1::date and $2::date
       and not rb.is_day_off and not rb.auto_created_from_clock_in and rb.start_time is not null
       and ${STORE_FILTER("rb.store_id", 3)}
       and not exists (
         select 1 from analyst_ro.attendance_days ad
          where ad.person_type = rb.person_type and ad.person_id = rb.person_id and ad.work_date = rb.shift_date)`;
    const missedParams = [input.from, missedTo, scope.ids];
    const flagged = (flag: string) =>
      queryAnalystViews<{ work_date: string; store: string | null; name: string; person_type: string }>(
        `select work_date::text as work_date, store, name, person_type
           from analyst_ro.attendance_days
          where ${where} and ${flag}
          order by work_date, store, name
          limit 100`,
        params,
      );
    const [counts, missedCounts, missed, autos, manuals, byPerson] = await Promise.all([
      queryAnalystViews<IssueCounts & { all_stores: unknown }>(
        `select case when grouping(store) = 1 then null else store end as store,
                grouping(store) as all_stores,
                count(*)::int as attendance_days,
                count(distinct (person_type, person_id))::int as people,
                round(sum(worked_hours), 2) as worked_hours,
                (count(*) filter (where approval_state in ('pending', 'partly approved')))::int as unapproved_days,
                (count(*) filter (where auto_clocked_out))::int as auto_clock_outs,
                (count(*) filter (where manual_entry))::int as manual_entries
           from analyst_ro.attendance_days
          where ${where}
          group by grouping sets ((store), ())
          order by grouping(store), store`,
        params,
      ),
      missedTo >= input.from
        ? queryAnalystViews<{ store: string | null; all_stores: unknown; missed_shifts: number }>(
            `select case when grouping(rb.store) = 1 then null else rb.store end as store,
                    grouping(rb.store) as all_stores, count(*)::int as missed_shifts
             ${missedSql}
             group by grouping sets ((rb.store), ())
             order by grouping(rb.store), rb.store`,
            missedParams,
          )
        : Promise.resolve([]),
      missedTo >= input.from
        ? queryAnalystViews<AttendanceIssuesData["missed_shifts"][number]>(
            `select rb.shift_date::text as shift_date, rb.store, rb.name, rb.person_type,
                    to_char(rb.start_time, 'HH24:MI') as start_time, to_char(rb.end_time, 'HH24:MI') as end_time
             ${missedSql}
             order by rb.shift_date, rb.store, rb.start_time
             limit 100`,
            missedParams,
          )
        : Promise.resolve([]),
      flagged("auto_clocked_out"),
      flagged("manual_entry"),
      queryAnalystViews<AttendanceIssuesData["by_person"][number]>(
        `select name, person_type,
                (count(*) filter (where auto_clocked_out))::int as auto_clock_outs,
                (count(*) filter (where manual_entry))::int as manual_entries,
                (count(*) filter (where approval_state in ('pending', 'partly approved')))::int as unapproved_days
           from analyst_ro.attendance_days
          where ${where}
          group by name, person_type, person_id
         having count(*) filter (where auto_clocked_out or manual_entry or approval_state in ('pending', 'partly approved')) > 0
          order by auto_clock_outs desc, manual_entries desc, unapproved_days desc, name
          limit 100`,
        params,
      ),
    ]);
    const notes = [
      "Missed shift = a real rota booking (not a day off, not auto-created from a clock-in) with no clock-in that day at ANY store. It may be a no-show, or a booking nobody removed.",
      "Unapproved days are 'pending' or 'partly approved' on Daily Approval; open days are not counted.",
      "Lists are capped at 100 rows; the counts are complete.",
      "by_person holds each person's counts across the range (all stores in scope), sorted by auto clock-outs. Quote it for any per-person count; never count list rows yourself.",
    ];
    if (missedTo < input.to) notes.push(`Missed shifts are checked up to ${missedTo}; later bookings may not have started yet.`);
    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: [`${SOURCE}: attendance_days and rota_bookings — the records behind Daily Approval and the Rota`],
      units: { worked_hours: "hours (decimal, raw clocked)" },
      data: {
        checked_to: missedTo,
        missed_checked: missedTo >= input.from,
        counts: counts.map((r) => ({ ...r, all_stores: Number(r.all_stores) === 1 })),
        missed_by_store: missedCounts.map((r) => ({ ...r, all_stores: Number(r.all_stores) === 1 })),
        missed_shifts: missed,
        auto_clock_outs: autos,
        manual_entries: manuals,
        by_person: byPerson,
      },
      missing: scope.missing,
      notes,
    };
  });
}

// ── Alerts (brief only) ──────────────────────────────────────────────────────

export type AlertSummary = {
  counts: Array<{ severity: string | null; alert_type: string | null; all: boolean; raised: number; still_open: number }>;
  open_critical: Array<{ store: string | null; title: string; subject_date: string | null; raised: string }>;
};

/** Alerts raised in a range: counts by severity and type (SQL), plus open critical ones. */
export async function getAlertSummary(input: RangeInput): Promise<AnalystResult<AlertSummary>> {
  return runTool("alerts", async () => {
    checkRange(input.from, input.to, 31);
    const scope = await storeScope(input.store);
    const params = [input.from, input.to, scope.ids];
    const where = `raised_at_london::date between $1::date and $2::date and ${STORE_FILTER("store_id", 3)}`;
    const [counts, critical] = await Promise.all([
      queryAnalystViews<Omit<AlertSummary["counts"][number], "all"> & { all_rows: unknown }>(
        `select case when grouping(severity) = 1 then null else severity end as severity,
                case when grouping(alert_type) = 1 then null else alert_type end as alert_type,
                grouping(severity) as all_rows,
                count(*)::int as raised,
                (count(*) filter (where not resolved))::int as still_open
           from analyst_ro.alerts
          where ${where}
          group by grouping sets ((severity, alert_type), ())
          order by grouping(severity), severity, raised desc`,
        params,
      ),
      queryAnalystViews<AlertSummary["open_critical"][number]>(
        `select store, title, subject_date::text as subject_date, to_char(raised_at_london, 'YYYY-MM-DD HH24:MI') as raised
           from analyst_ro.alerts
          where ${where} and severity = 'critical' and not resolved
          order by raised_at_london
          limit 20`,
        params,
      ),
    ]);
    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: [`${SOURCE}: alerts — the Alerts page`],
      units: {},
      data: { counts: counts.map(({ all_rows, ...r }) => ({ ...r, all: Number(all_rows) === 1 })), open_critical: critical },
      missing: scope.missing,
      notes: ["Counts alerts RAISED in the range; still_open is as of now."],
    };
  });
}
