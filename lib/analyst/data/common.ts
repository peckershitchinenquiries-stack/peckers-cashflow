import { createServerSupabase } from "@/lib/supabase-server";
import { STORES, shortStore, type StoreName } from "@/lib/vm-analytics/constants";
import { londonISODate } from "@/lib/utils";
import { truncTo } from "@/lib/vm-analytics/format";
import { getWeeks } from "@/lib/vm-analytics/queries";
import type { AnalystResult, StoreKey } from "./types";

export const MAX_DAYS = 92;
export const MAX_WEEKS = 13;

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function assertIsoDate(label: string, v: string): string {
  if (!ISO.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) {
    throw new Error(`${label} must be a date as YYYY-MM-DD, got "${v}".`);
  }
  return v;
}

export function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function mondayOf(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  const wd = d.getUTCDay();
  return addDaysIso(iso, wd === 0 ? -6 : 1 - wd);
}

export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDaysIso(d, 1)) out.push(d);
  return out;
}

/** Every Monday whose week overlaps [from, to]. */
export function weeksOverlapping(from: string, to: string): string[] {
  const out: string[] = [];
  for (let w = mondayOf(from); w <= to; w = addDaysIso(w, 7)) out.push(w);
  return out;
}

export function todayLondon(): string {
  return londonISODate(new Date());
}

export function checkRange(from: string, to: string, maxDays = MAX_DAYS): void {
  assertIsoDate("from", from);
  assertIsoDate("to", to);
  if (from > to) throw new Error(`"from" (${from}) is after "to" (${to}).`);
  const span = daysBetween(from, to).length;
  if (span > maxDays) throw new Error(`Range is ${span} days; the limit is ${maxDays}.`);
}

export function checkWeeks(weeks: string[]): void {
  if (weeks.length > MAX_WEEKS) {
    throw new Error(`Range covers ${weeks.length} weeks; the limit is ${MAX_WEEKS}.`);
  }
}

/** Cut (never round) to 2 decimals, as the dashboards do: 52.1999 → 52.19. */
export function r2(n: number): number {
  return truncTo(n, 2);
}

export function assertMonth(v: string): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(v)) throw new Error(`month must be YYYY-MM, got "${v}".`);
  return v;
}

/** The completed VM week a call is about, or a clear error when it isn't loaded. */
export async function resolveVmWeek(weekStart: string): Promise<{ week: string; prev: string | null; notes: string[] }> {
  assertIsoDate("weekStart", weekStart);
  const week = mondayOf(weekStart);
  const available = new Set((await getWeeks()).map((w) => w.week_start_iso));
  if (!available.has(week)) {
    throw new Error(`Week of ${week} is not in Vita Mojo yet (weeks load once they end; the latest is ${Array.from(available).sort().pop() ?? "none"}).`);
  }
  const prevIso = addDaysIso(week, -7);
  const notes = week !== weekStart ? [`${weekStart} is not a Monday; used the week of ${week}.`] : [];
  return { week, prev: available.has(prevIso) ? prevIso : null, notes };
}

export function intArg(v: unknown, fallback: number, min: number, max: number, label: string): number {
  if (v == null || v === "") return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be a whole number from ${min} to ${max}, got "${String(v)}".`);
  return n;
}

export function boolArg(v: unknown, fallback = false): boolean {
  if (v == null || v === "") return fallback;
  return v === true || v === "true";
}

export function pctOf(part: number | null, whole: number | null): number | null {
  if (part == null || whole == null || whole <= 0) return null;
  return r2((100 * part) / whole);
}

/** Change from `before` to `now`, null when there is no usable base. */
export function changePct(now: number | null, before: number | null): number | null {
  if (now == null || before == null || before <= 0 || now <= 0) return null;
  return r2((100 * (now - before)) / before);
}

export type AnalystStore = {
  key: Exclude<StoreKey, "all">;
  /** "Peckers Hitchin" — the name the VM (Pro) project uses. */
  vmName: StoreName;
  /** `stores.id` in PMS; null if no PMS store is mapped to this VM name. */
  pmsId: string | null;
};

export function parseStoreKey(v: unknown): StoreKey {
  if (v === "hitchin" || v === "stevenage" || v === "all") return v;
  throw new Error(`store must be "hitchin", "stevenage" or "all", got "${String(v)}".`);
}

/** The stores a call covers, matched across PMS and VM by `stores.vm_store_name`. */
export async function resolveStores(store: StoreKey): Promise<AnalystStore[]> {
  const { data, error } = await createServerSupabase()
    .from("stores")
    .select("id, vm_store_name");
  if (error) throw new Error(`Store lookup failed: ${error.message}`);
  const rows = (data ?? []) as { id: string; vm_store_name: string | null }[];
  return STORES.filter((s) => store === "all" || shortStore(s).toLowerCase() === store).map(
    (vmName) => ({
      key: shortStore(vmName).toLowerCase() as AnalystStore["key"],
      vmName,
      pmsId: rows.find((r) => r.vm_store_name === vmName)?.id ?? null,
    }),
  );
}

export async function runTool<T>(
  tool: string,
  body: () => Promise<Omit<Extract<AnalystResult<T>, { ok: true }>, "ok" | "tool">>,
): Promise<AnalystResult<T>> {
  try {
    return { ok: true, tool, ...(await body()) };
  } catch (err) {
    return { ok: false, tool, error: err instanceof Error ? err.message : String(err) };
  }
}
