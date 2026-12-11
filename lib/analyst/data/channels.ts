import {
  getExecChannelsMulti,
  getExecMulti,
  getWeeks,
} from "@/lib/vm-analytics/queries";
import { aggregator, buildBreakdown, ownDelivery, type GroupAgg } from "@/lib/vm-analytics/channels";
import {
  changePct,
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

type Change = { net_sales: number; previous_net_sales: number; change_gbp: number; change_pct: number | null; orders: number; previous_orders: number; change_orders: number };

// The model must never subtract one period from another itself; it gets every
// change ready-made, ranked, so "which grew most" is read off, not worked out.
type VsPrevious = {
  previous_weeks: string[];
  total: Change;
  delivery: Change;
  own_delivery: Change;
  aggregators: Change;
  in_store: Change;
  channels: Array<{ channel: string } & Change>;
  biggest_riser_gbp: string | null;
  biggest_faller_gbp: string | null;
  biggest_riser_pct: string | null;
};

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
  vs_previous: VsPrevious | null;
};

type Totals = { netSales: number; orders: number };

// Changes are taken between the figures as shown, so they reconcile to the penny with the brief.
function change(now: Totals, before: Totals): Change {
  return {
    net_sales: r2(now.netSales),
    previous_net_sales: r2(before.netSales),
    change_gbp: r2(r2(now.netSales) - r2(before.netSales)),
    change_pct: changePct(now.netSales, before.netSales),
    orders: now.orders,
    previous_orders: before.orders,
    change_orders: now.orders - before.orders,
  };
}

function compare(b: ReturnType<typeof buildBreakdown>, p: ReturnType<typeof buildBreakdown>, previousWeeks: string[]): VsPrevious {
  const all = (x: ReturnType<typeof buildBreakdown>) => [...x.delivery.channels, ...x.inStore.channels];
  const nowCh = all(b);
  const prevCh = all(p);
  const names = Array.from(new Set([...nowCh, ...prevCh].map((c) => c.channel)));
  const zero = { netSales: 0, orders: 0 };
  const channels = names
    .map((channel) => ({ channel, ...change(nowCh.find((c) => c.channel === channel) ?? zero, prevCh.find((c) => c.channel === channel) ?? zero) }))
    .sort((x, y) => y.change_gbp - x.change_gbp);
  const withPct = channels.filter((c) => c.change_pct != null).sort((x, y) => (y.change_pct ?? 0) - (x.change_pct ?? 0));
  return {
    previous_weeks: previousWeeks,
    total: change(b, p),
    delivery: change(b.delivery, p.delivery),
    own_delivery: change(ownDelivery(b.delivery), ownDelivery(p.delivery)),
    aggregators: change(aggregator(b.delivery), aggregator(p.delivery)),
    in_store: change(b.inStore, p.inStore),
    channels,
    biggest_riser_gbp: channels[0] && channels[0].change_gbp > 0 ? channels[0].channel : null,
    biggest_faller_gbp: channels.length && channels[channels.length - 1].change_gbp < 0 ? channels[channels.length - 1].channel : null,
    biggest_riser_pct: withPct[0] && (withPct[0].change_pct ?? 0) > 0 ? withPct[0].channel : null,
  };
}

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

    // The same number of weeks immediately before, for the ready-made changes.
    const previousWeeks = requested.map((w) => addDaysIso(w, -7 * requested.length)).filter((w) => available.has(w));
    const [exec, chans, prevExec, prevChans] = await Promise.all([
      getExecMulti(weeks),
      getExecChannelsMulti(weeks),
      previousWeeks.length ? getExecMulti(previousWeeks) : Promise.resolve([]),
      previousWeeks.length ? getExecChannelsMulti(previousWeeks) : Promise.resolve([]),
    ]);
    const vmNames = stores.map((s) => s.vmName);
    const b = buildBreakdown(vmNames, exec, chans);
    const own = ownDelivery(b.delivery);
    const agg = aggregator(b.delivery);

    const notes = ["Weekly grain only: each week is counted Monday–Sunday in full, even if the range starts or ends mid-week."];
    if (requested[0] < input.from || addDaysIso(requested[requested.length - 1], 6) > input.to) {
      notes.push(`Weeks used: ${weeks.join(", ") || "none"}.`);
    }
    notes.push("For a single day's split use get_sales (delivery / collection / eat-in buckets only).");
    const comparable = previousWeeks.length === weeks.length;
    if (comparable) {
      notes.push(`vs_previous compares with the ${previousWeeks.length} week(s) just before (${previousWeeks.join(", ")}); channels are ranked by change_gbp. Quote these changes; never subtract the periods yourself.`);
    } else {
      missing.push("No complete previous period to compare with, so vs_previous is empty.");
    }

    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: [
        "Vita Mojo weekly exec view vm_v_exec_dashboard_with_wow (net sales)",
        "vm_net_sales_by_channel + vm_orders_by_channel (per channel) — same as the Executive dashboard",
      ],
      units: { net_sales: "GBP", aov: "GBP", orders: "count", pct_of_net: "% of net sales", share_of_net_pct: "% of net sales", change_gbp: "GBP, this period minus previous", change_pct: "% change on previous" },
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
        vs_previous: comparable ? compare(b, buildBreakdown(vmNames, prevExec, prevChans), previousWeeks) : null,
      },
      missing,
      notes,
    };
  });
}
