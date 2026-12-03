import {
  getExecChannelsMulti,
  getExecMulti,
  getWeeks,
} from "@/lib/vm-analytics/queries";
import { aggregator, buildBreakdown, ownDelivery, type GroupAgg } from "@/lib/vm-analytics/channels";
import {
  checkRange,
  checkWeeks,
  pctOf,
  r2,
  resolveStores,
  runTool,
  weeksOverlapping,
  addDaysIso,
} from "./common";
import type { AnalystResult, RangeInput } from "./types";

type ChannelLine = { channel: string; net_sales: number; orders: number; aov: number | null; share_of_net_pct: number | null };

export type ChannelSplitData = {
  weeks: string[];
  net_sales: number;
  orders: number;
  aov: number | null;
  delivery: { net_sales: number; orders: number; pct_of_net: number | null };
  own_delivery: { net_sales: number; orders: number; aov: number | null; pct_of_net: number | null };
  aggregators: { net_sales: number; orders: number; aov: number | null; pct_of_net: number | null };
  in_store: { net_sales: number; orders: number; pct_of_net: number | null };
  channels: ChannelLine[];
};

function lines(group: GroupAgg, net: number): ChannelLine[] {
  return group.channels.map((c) => ({
    channel: c.channel,
    net_sales: r2(c.netSales),
    orders: c.orders,
    aov: c.orders > 0 ? r2(c.netSales / c.orders) : null,
    share_of_net_pct: pctOf(c.netSales, net),
  }));
}

/**
 * Net sales and orders per channel (Own Delivery, Deliveroo, Uber Eats,
 * Just Eat, Kiosk, Till eat-in/takeaway, Click & Collect) for whole weeks —
 * the Executive dashboard's own breakdown.
 */
export async function getChannelSplit(input: RangeInput): Promise<AnalystResult<ChannelSplitData>> {
  return runTool("get_channel_split", async () => {
    checkRange(input.from, input.to);
    const requested = weeksOverlapping(input.from, input.to);
    checkWeeks(requested);
    const stores = await resolveStores(input.store);
    const available = new Set((await getWeeks()).map((w) => w.week_start_iso));
    const weeks = requested.filter((w) => available.has(w));
    const missing = requested
      .filter((w) => !available.has(w))
      .map((w) => `Week of ${w}: not in Vita Mojo yet (weekly data lands after the week ends).`);
    if (weeks.length === 0) throw new Error(`No weekly sales data for this range. ${missing.join(" ")}`);

    const [exec, chans] = await Promise.all([getExecMulti(weeks), getExecChannelsMulti(weeks)]);
    const b = buildBreakdown(stores.map((s) => s.vmName), exec, chans);
    const own = ownDelivery(b.delivery);
    const agg = aggregator(b.delivery);

    const notes = ["Weekly grain only: each week is counted Monday–Sunday in full, even if the range starts or ends mid-week."];
    if (requested[0] < input.from || addDaysIso(requested[requested.length - 1], 6) > input.to) {
      notes.push(`Weeks used: ${weeks.join(", ") || "none"}.`);
    }
    notes.push("For a single day's split use get_sales (delivery / collection / eat-in buckets only).");

    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: [
        "Vita Mojo weekly exec view vm_v_exec_dashboard_with_wow (net sales)",
        "vm_net_sales_by_channel + vm_orders_by_channel (per channel) — same as the Executive dashboard",
      ],
      units: { net_sales: "GBP", aov: "GBP", orders: "count", pct_of_net: "% of net sales", share_of_net_pct: "% of net sales" },
      data: {
        weeks,
        net_sales: r2(b.netSales),
        orders: b.orders,
        aov: b.orders > 0 ? r2(b.aov) : null,
        delivery: { net_sales: r2(b.delivery.netSales), orders: b.delivery.orders, pct_of_net: pctOf(b.delivery.netSales, b.netSales) },
        own_delivery: { net_sales: r2(own.netSales), orders: own.orders, aov: own.orders > 0 ? r2(own.aov) : null, pct_of_net: pctOf(own.netSales, b.netSales) },
        aggregators: { net_sales: r2(agg.netSales), orders: agg.orders, aov: agg.orders > 0 ? r2(agg.aov) : null, pct_of_net: pctOf(agg.netSales, b.netSales) },
        in_store: { net_sales: r2(b.inStore.netSales), orders: b.inStore.orders, pct_of_net: pctOf(b.inStore.netSales, b.netSales) },
        channels: [...lines(b.delivery, b.netSales), ...lines(b.inStore, b.netSales)],
      },
      missing,
      notes,
    };
  });
}
