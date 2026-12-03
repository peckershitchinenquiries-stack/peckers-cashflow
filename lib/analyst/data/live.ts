import { fetchLiveGrossSales } from "@/lib/live-sales/fetch";
import { canonicalStore } from "@/lib/vm-analytics/constants";
import { r2, resolveStores, runTool } from "./common";
import type { AnalystResult, StoreInput } from "./types";

export type TodaySoFarData = {
  business_date: string;
  as_of: string;
  stale: boolean;
  source_latency_minutes: string;
  gross_sales: number;
  orders: number;
  aov: number | null;
  by_store: Array<{ store: string; gross_sales: number; orders: number; aov: number | null }>;
};

/** Today's trading so far from the live sales feed. GROSS, not net. */
export async function getTodaySoFar(input: StoreInput): Promise<AnalystResult<TodaySoFarData>> {
  return runTool("get_today_so_far", async () => {
    const result = await fetchLiveGrossSales();
    if (!result.ok) throw new Error(`Live sales feed unavailable (${result.reason}${result.status ? `, HTTP ${result.status}` : ""}).`);
    const d = result.data;
    const wanted = new Set((await resolveStores(input.store)).map((s) => canonicalStore(s.vmName)));
    const rows = d.byStore.filter((r) => wanted.has(canonicalStore(r.store)));
    const missing = Array.from(wanted)
      .filter((s) => !rows.some((r) => canonicalStore(r.store) === s))
      .map((s) => `${s}: not in the live feed.`);
    const gross = rows.reduce((t, r) => t + r.grossSales, 0);
    const orders = rows.reduce((t, r) => t + r.orders, 0);

    const notes = [
      "Live figures are GROSS sales. Daily and weekly figures elsewhere are NET, so do not compare them directly.",
    ];
    if (d.stale) notes.push("The feed reports itself as stale; figures may be behind.");
    if (d.error) notes.push(`Feed message: ${d.error}`);

    return {
      scope: { store: input.store },
      sources: ["Live sales API (/api/live/gross-sales), the feed behind the dashboard's live tile"],
      units: { gross_sales: "GBP (gross)", aov: "GBP (gross ÷ orders)", orders: "count" },
      data: {
        business_date: d.businessDate,
        as_of: d.asOf,
        stale: d.stale,
        source_latency_minutes: d.sourceLatencyMinutes,
        gross_sales: r2(gross),
        orders,
        aov: orders > 0 ? r2(gross / orders) : null,
        by_store: rows.map((r) => ({
          store: canonicalStore(r.store),
          gross_sales: r2(r.grossSales),
          orders: r.orders,
          aov: r.aov == null ? null : r2(r.aov),
        })),
      },
      missing,
      notes,
    };
  });
}
