// The one number formatter for the AI Analyst (brief, quick answers, tables).
// Numbers are CUT at 2 decimals, never rounded: 52.1999 → 52.19. Client-safe.

const DASH = "—";
const MINUS = "−";

/** "52.19" for 52.1999. toFixed(10) first absorbs float noise (52.19 is stored as 52.18999…). */
function cutString(abs: number): string {
  const [int, frac = ""] = abs.toFixed(10).split(".");
  return `${int}.${frac.slice(0, 2).padEnd(2, "0")}`;
}

/** The value cut to 2 decimals, as a number. */
export function trunc2(v: number): number {
  if (!Number.isFinite(v)) return v;
  const cut = Number(cutString(Math.abs(v)));
  return v < 0 && cut !== 0 ? -cut : cut;
}

function group(int: string): string {
  return int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** 1234.5678 → "1,234.56"; integers keep no decimals when `whole` is set. */
function digits(abs: number, whole = false): string {
  const [int, frac] = cutString(abs).split(".");
  return whole && frac === "00" ? group(int) : `${group(int)}.${frac}`;
}

const sign = (v: number, plus: boolean) => (v < 0 && trunc2(v) !== 0 ? MINUS : plus && trunc2(v) > 0 ? "+" : "");

/** £1,234.56 / −£12.30 */
export function gbp(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return DASH;
  return `${sign(v, false)}£${digits(Math.abs(v))}`;
}

/** +£12.30 / −£12.30, for changes. */
export function signedGbp(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return DASH;
  return `${sign(v, true)}£${digits(Math.abs(v))}`;
}

/** 25.00% */
export function pct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return DASH;
  return `${sign(v, false)}${digits(Math.abs(v))}%`;
}

/** +3.41% / −3.41%, for changes. */
export function signedPct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return DASH;
  return `${sign(v, true)}${digits(Math.abs(v))}%`;
}

/** +1.20 pts, for a change between two percentages. */
export function pts(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return DASH;
  return `${sign(v, true)}${digits(Math.abs(v))} pts`;
}

/** Counts and plain numbers: 1,234 or 12.5 → 12.50. */
export function num(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return DASH;
  return `${sign(v, false)}${digits(Math.abs(v), true)}`;
}

/** 7.25 h */
export function hrs(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return DASH;
  return `${num(v)} h`;
}

/** Every number written in a piece of text, as its cut-to-2-decimals key ("1234.56"). */
export function numberKeys(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    const n = Number(m[0].replace(/,/g, ""));
    if (Number.isFinite(n)) out.push(cutString(n));
  }
  return out;
}
