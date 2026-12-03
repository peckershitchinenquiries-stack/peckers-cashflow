// Shapes shared by every AI Analyst data function. Plain JSON only: these
// results are handed to a model later, so no Dates, Maps or class instances.

export type StoreKey = "hitchin" | "stevenage" | "all";

export type RangeInput = { store: StoreKey; from: string; to: string };
export type WeekInput = { store: StoreKey; weekStart: string };
export type StoreInput = { store: StoreKey };

export type AnalystOk<T> = {
  ok: true;
  tool: string;
  scope: Record<string, string>;
  /** Where every figure came from, named so a reader can find the same screen. */
  sources: string[];
  /** Unit per field name; money is GBP, percentages are 0–100. */
  units: Record<string, string>;
  data: T;
  /** Data that should exist but does not. Never silently read as 0. */
  missing: string[];
  notes: string[];
};

export type AnalystErr = { ok: false; tool: string; error: string };

export type AnalystResult<T> = AnalystOk<T> | AnalystErr;
