// The prompt tells the model never to compute; this is the check that it didn't.
// Every money, percentage, points or decimal figure in an answer must appear in
// what the model was given this turn (tool results, the conversation, the
// system context), either exactly or cut / rounded to the precision quoted.

const NUMBER = /(?<![\w.:/-])([-−+]?)(£?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?![\w/:-])(\s*(?:%|percentage points?|points?|pts|pp)\b|%)?/gi;
const MONTHS = /^\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i;

export type Figure = { text: string; value: number; decimals: number };

function strip(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ");
}

/** Every number in a text, unsigned: "down £x" and "−£x" quote the same figure. */
export function sourceNumbers(texts: string[]): number[] {
  const out: number[] = [];
  for (const t of texts) {
    // A comma is ambiguous: "1,234" in prose, but "2358.08,121" in a SQL result row
    // is two values. Read both ways so neither reading loses a figure.
    for (const s of [t, t.replace(/(\d),(?=\d{3}(?!\d))/g, "$1")]) {
      // Looser than NUMBER on purpose: JSON numbers sit right after a colon.
      for (const m of s.matchAll(/\d+(?:\.\d+)?(?:e-?\d+)?/gi)) {
        const v = Number(m[0]);
        if (Number.isFinite(v)) out.push(v);
      }
    }
  }
  return out;
}

/** The figures in an answer worth checking: money, %, points, decimals and whole numbers of 100 or more. */
export function answerFigures(answer: string): Figure[] {
  const text = strip(answer);
  const out: Figure[] = [];
  for (const m of text.matchAll(NUMBER)) {
    const [whole, , pound, int, dec, unit] = m;
    const value = Number(`${int.replace(/,/g, "")}.${dec ?? "0"}`);
    if (!Number.isFinite(value)) continue;
    const after = text.slice((m.index ?? 0) + whole.length);
    const isDate = MONTHS.test(after) || /^\d{4}$/.test(int) && value >= 1990 && value <= 2100 && !pound && !dec && !unit;
    if (isDate) continue;
    const flagged = Boolean(pound) || Boolean(unit) || dec != null || value >= 100;
    if (!flagged) continue;
    out.push({ text: whole.trim(), value, decimals: dec?.length ?? 0 });
  }
  return out;
}

function keysFor(n: number, decimals: number): string[] {
  const f = 10 ** decimals;
  const cut = Math.trunc(n * f + 1e-7) / f;
  const round = Math.round(n * f) / f;
  return [cut.toFixed(decimals), round.toFixed(decimals)];
}

/** Figures in the answer that no source contains, at the precision the answer quotes. */
export function unsupportedFigures(answer: string, sources: string[]): string[] {
  const figures = answerFigures(answer);
  if (figures.length === 0) return [];
  const nums = sourceNumbers(sources);
  const known = new Map<number, Set<string>>();
  const at = (d: number) => {
    let set = known.get(d);
    if (!set) {
      set = new Set();
      for (const n of nums) {
        for (const k of keysFor(n, d)) set.add(k);
        // A fraction quoted as a percentage (0.2861 → 28.61%).
        if (n < 1) for (const k of keysFor(n * 100, d)) set.add(k);
      }
      known.set(d, set);
    }
    return set;
  };
  const bad: string[] = [];
  for (const f of figures) {
    if (!at(Math.min(f.decimals, 4)).has(f.value.toFixed(Math.min(f.decimals, 4)))) {
      if (!bad.includes(f.text)) bad.push(f.text);
    }
  }
  return bad;
}

/** The line appended under an answer that quotes figures no tool returned. */
export function unsupportedNote(figures: string[]): string {
  const shown = figures.slice(0, 6).join(", ") + (figures.length > 6 ? ` and ${figures.length - 6} more` : "");
  const one = figures.length === 1;
  return `⚠ Check before relying on this: ${shown} ${one ? "isn't" : "aren't"} in the data this answer looked up, so ${one ? "it was" : "they were"} probably worked out by the AI and may be wrong.`;
}
