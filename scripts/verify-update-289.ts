// Acceptance test for Update 289 — home-first NI with top-up from other stores.
// READ-ONLY: selects only. Part 1 checks the rule on fixed examples; part 2
// re-prices recent real pay weeks under the old and new rules and lists every
// employee whose cash moves, plus any sheet the confirm block would hold.
//   compile with tsc (see docs/updates-operations.md, Update 289), then run.
import { readFileSync } from "fs";
import { createClient } from "@supabase/supabase-js";
import {
  PAY_CLOCK_SESSION_COLUMNS,
  allocateWeekNiCash,
  approvedHoursByEmployeeStore,
  buildWageLinesForStore,
  employeeHoursByStore,
  pendingTopUpApprovals,
  splitWeekNiCash,
  worksForCash,
  type StoreClockRow,
  type StoreClockSessionRow,
} from "../lib/cash-flow";
import type { Employee } from "../lib/types";

for (const line of readFileSync(".env.local", "utf8").split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
  if (m) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}

let failures = 0;
function expect(label: string, actual: number, wanted: number) {
  const ok = Math.abs(actual - wanted) < 0.001;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}: ${actual}${ok ? "" : ` (wanted ${wanted})`}`);
}

// ---------------- part 1: the rule ----------------
const STEV = "stevenage";
const HITCH = "hitchin";
const cashEmp = { store_id: STEV, hourly_cash_rate: 10, bank_weekly_hours_limit: 20 };

{
  const s = splitWeekNiCash(new Map([[STEV, 5], [HITCH, 18]]), cashEmp);
  expect("Surya 5 Stev + 18 Hitch → Stev NI", s.byStore.get(STEV)!.niHours, 5);
  expect("Surya → Stev cash", s.byStore.get(STEV)!.cashHours, 0);
  expect("Surya → Hitch NI (top-up)", s.byStore.get(HITCH)!.niHours, 15);
  expect("Surya → Hitch cash", s.byStore.get(HITCH)!.cashHours, 3);
  expect("Surya → total NI", s.niHours, 20);
}
{
  const s = splitWeekNiCash(new Map([[STEV, 40], [HITCH, 30]]), cashEmp);
  expect("Pavan 40/30 → Stev cash (unchanged)", s.byStore.get(STEV)!.cashHours, 20);
  expect("Pavan → Hitch cash (unchanged)", s.byStore.get(HITCH)!.cashHours, 30);
}
{
  const s = splitWeekNiCash(new Map([[STEV, 12]]), cashEmp);
  expect("Home only, 12h → cash", s.cashHours, 0);
}
{
  const s = splitWeekNiCash(new Map([[HITCH, 25]]), cashEmp);
  expect("Away only, 25h → NI", s.niHours, 20);
  expect("Away only, 25h → Hitch cash", s.byStore.get(HITCH)!.cashHours, 5);
}
{
  const s = splitWeekNiCash(new Map([[STEV, 10], [HITCH, 10]]), { ...cashEmp, hourly_cash_rate: null });
  expect("No cash rate → all NI", s.niHours, 20);
  expect("No cash rate → no cash", s.cashHours, 0);
}
{
  // Order inside a week must not change the totals: an away shift on Monday
  // only knows its share once the week's home hours are known.
  const pieces = [
    { store_id: HITCH, hours: 8, d: "mon" },
    { store_id: STEV, hours: 15, d: "tue" },
    { store_id: HITCH, hours: 8, d: "wed" },
  ];
  const a = allocateWeekNiCash(pieces, cashEmp);
  expect("Day-level: Mon Hitch NI", a[0].niHours, 5);
  expect("Day-level: Mon Hitch cash", a[0].cashHours, 3);
  expect("Day-level: Wed Hitch cash", a[2].cashHours, 8);
}

{
  // The confirm block: the 20h check waits until the WHOLE week is approved.
  const emp = { id: "e1", name: "Test", ...cashEmp };
  const day = (date: string, store: string): StoreClockRow => ({
    employee_id: "e1", store_id: store, event_date: date,
    clock_in_at: `${date}T09:00:00Z`, clock_out_at: `${date}T17:00:00Z`,
    short_deliveries_count: 0, long_deliveries_count: 0,
  });
  const shift = (date: string, store: string, hrs: number, approved: boolean): StoreClockSessionRow => ({
    employee_id: "e1", store_id: store, event_date: date,
    clock_in_at: `${date}T09:00:00Z`,
    clock_out_at: new Date(Date.parse(`${date}T09:00:00Z`) + hrs * 3_600_000).toISOString(),
    hours_approved: approved,
  });
  const clocks = [day("2026-11-16", STEV), day("2026-11-17", HITCH), day("2026-11-18", HITCH)];
  const pendingAway = [shift("2026-11-16", STEV, 5, true), shift("2026-11-17", HITCH, 10, true), shift("2026-11-18", HITCH, 8, false)];
  expect("Block: unapproved AWAY day holds the away sheet", pendingTopUpApprovals(HITCH, [emp], clocks, pendingAway).length, 1);
  expect("Block: home sheet never held", pendingTopUpApprovals(STEV, [emp], clocks, pendingAway).length, 0);
  const pendingHome = [shift("2026-11-16", STEV, 5, false), shift("2026-11-17", HITCH, 10, true), shift("2026-11-18", HITCH, 8, true)];
  expect("Block: unapproved HOME day holds the away sheet", pendingTopUpApprovals(HITCH, [emp], clocks, pendingHome).length, 1);
  const allDone = pendingAway.map((x) => ({ ...x, hours_approved: true }));
  expect("Block: lifted once the week is approved", pendingTopUpApprovals(HITCH, [emp], clocks, allDone).length, 0);
  const homeFull = [shift("2026-11-16", STEV, 21, true), shift("2026-11-17", HITCH, 10, true), shift("2026-11-18", HITCH, 8, false)];
  expect("Block: not held when home already has 20h+", pendingTopUpApprovals(HITCH, [emp], clocks, homeFull).length, 0);
}

// ---------------- part 2: real pay weeks ----------------
function oldCashAtStore(hoursHere: number, storeId: string, emp: Employee): number {
  if (!worksForCash(emp)) return 0;
  if (emp.store_id === storeId) {
    return Math.max(0, hoursHere - Math.max(0, Number(emp.bank_weekly_hours_limit ?? 20) || 0));
  }
  return hoursHere;
}

function mondayOf(d: Date): string {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  return x.toISOString().slice(0, 10);
}
function addDays(iso: string, n: number): string {
  const x = new Date(`${iso}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}

async function main() {
  const sb = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  );
  const [{ data: stores }, { data: employees }] = await Promise.all([
    sb.from("stores").select("id, name"),
    sb.from("employees").select("*"),
  ]);
  const storeName = new Map((stores ?? []).map((s) => [s.id as string, s.name as string]));
  const emps = (employees ?? []) as Employee[];

  const thisMonday = mondayOf(new Date());
  for (const back of [1, 2, 3]) {
    const start = addDays(thisMonday, -7 * back);
    const end = addDays(start, 6);
    const [{ data: clocks, error: ce }, { data: sessions, error: se }] = await Promise.all([
      sb
        .from("clock_events")
        .select(
          "employee_id, store_id, event_date, clock_in_at, clock_out_at, worked_hours, hours_approved, approved_hours, short_deliveries_count, long_deliveries_count, extra_short_deliveries, extra_long_deliveries, approved_short_deliveries_count, approved_long_deliveries_count, approved_extra_short_deliveries, approved_extra_long_deliveries",
        )
        .gte("event_date", start)
        .lte("event_date", end),
      sb.from("clock_sessions").select(PAY_CLOCK_SESSION_COLUMNS).gte("event_date", start).lte("event_date", end),
    ]);
    if (ce || se) throw new Error(ce?.message ?? se?.message);
    const c = (clocks ?? []) as StoreClockRow[];
    const s = (sessions ?? []) as StoreClockSessionRow[];
    const hours = approvedHoursByEmployeeStore(c, s);

    console.log(`\n=== Pay week ${start} – ${end} (paid on the sheet for week of ${addDays(start, 7)}) ===`);
    let changed = 0;
    for (const emp of emps) {
      const byStore = employeeHoursByStore(hours, emp.id);
      if (byStore.size === 0) continue;
      const split = splitWeekNiCash(byStore, emp);
      const isSurya = /surya/i.test(emp.name);
      const moves = [...byStore.keys()].some(
        (st) => Math.abs(oldCashAtStore(byStore.get(st) ?? 0, st, emp) - (split.byStore.get(st)?.cashHours ?? 0)) > 0.001,
      );
      if (!moves && !isSurya) continue;
      if (moves) changed++;
      console.log(`\n  ${emp.name} (home ${storeName.get(emp.store_id ?? "") ?? "—"}, cash rate ${emp.hourly_cash_rate ?? "none"})`);
      for (const [st, h] of byStore) {
        const oldCash = oldCashAtStore(h, st, emp);
        const now = split.byStore.get(st)!;
        const rate = Number(emp.hourly_cash_rate) || 0;
        console.log(
          `    ${(storeName.get(st) ?? st).padEnd(22)} worked ${h.toFixed(2)}h | OLD cash ${oldCash.toFixed(2)}h £${(oldCash * rate).toFixed(2)} | NEW NI ${now.niHours.toFixed(2)}h cash ${now.cashHours.toFixed(2)}h £${(now.cashHours * rate).toFixed(2)}`,
        );
      }
      // The payout's own builder must agree with the split.
      for (const st of byStore.keys()) {
        const line = buildWageLinesForStore(st, [emp], c, s)[0];
        expect(`    payout line cash hrs @ ${storeName.get(st)}`, line?.cash_hours ?? 0, split.byStore.get(st)!.cashHours);
      }
    }
    console.log(`\n  Employees whose cash changes this week: ${changed}`);
    for (const st of stores ?? []) {
      const pending = pendingTopUpApprovals(st.id as string, emps, c, s);
      for (const p of pending) {
        console.log(
          `  CONFIRM BLOCKED @ ${st.name}: ${p.employee_name} — unapproved: ${p.days.map((d) => `${d.date} ${storeName.get(d.store_id)}`).join(", ")}`,
        );
      }
    }
  }
  console.log(`\n${failures === 0 ? "ALL CHECKS PASS" : `${failures} CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
