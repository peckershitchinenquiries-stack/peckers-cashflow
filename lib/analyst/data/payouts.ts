import { createServerSupabase } from "@/lib/supabase-server";
import { payWeekOf } from "@/lib/cash-flow";
import { shortStore } from "@/lib/vm-analytics/constants";
import {
  checkRange,
  checkWeeks,
  r2,
  resolveStores,
  runTool,
  weeksOverlapping,
} from "./common";
import type { AnalystResult, RangeInput } from "./types";

type PayoutRow = {
  store_id: string;
  week_start_date: string;
  payment_date: string | null;
  status: string;
  locked: boolean;
  opening_balance: number | string;
  cash_collected: number | string;
  actual_cash_available: number | string;
  total_cash_wages: number | string;
  total_delivery_wages: number | string;
  grand_total_wages: number | string;
  adjustment_amount: number | string | null;
  post_office_draw: number | string;
  surplus_carry_forward: number | string;
};

export type PayoutData = {
  payouts: Array<{
    store: string;
    payout_week: string;
    work_week: { start: string; end: string };
    payment_date: string | null;
    status: string;
    cash_collected: number;
    opening_balance: number;
    actual_cash_available: number;
    cash_wages: number;
    delivery_wages: number;
    total_wages: number;
    adjustments: number;
    post_office_draw: number;
    surplus_carried_forward: number;
  }>;
  total_wages: number;
};

const v = (x: number | string | null | undefined) => r2(Number(x ?? 0) || 0);

/**
 * Tuesday payout totals as stored. The range selects PAYOUT weeks (the
 * Monday of the week the Tuesday falls in); each row also names the work week
 * it settles, which is the week before.
 */
export async function getPayouts(input: RangeInput): Promise<AnalystResult<PayoutData>> {
  return runTool("get_payouts", async () => {
    checkRange(input.from, input.to);
    const weeks = weeksOverlapping(input.from, input.to);
    checkWeeks(weeks);
    const stores = await resolveStores(input.store);
    const ids = stores.map((s) => s.pmsId).filter((x): x is string => Boolean(x));
    const label = (id: string) => shortStore(stores.find((s) => s.pmsId === id)?.vmName ?? id);

    const { data, error } = await createServerSupabase()
      .from("cash_payouts")
      .select(
        "store_id, week_start_date, payment_date, status, locked, opening_balance, cash_collected, actual_cash_available, total_cash_wages, total_delivery_wages, grand_total_wages, adjustment_amount, post_office_draw, surplus_carry_forward",
      )
      .in("store_id", ids)
      .in("week_start_date", weeks)
      .order("week_start_date");
    if (error) throw new Error(`cash_payouts: ${error.message}`);
    const rows = (data ?? []) as PayoutRow[];

    const missing: string[] = [];
    for (const w of weeks) {
      for (const id of ids) {
        if (!rows.some((r) => r.store_id === id && r.week_start_date === w)) {
          missing.push(`${label(id)} payout week ${w}: no payout generated.`);
        }
      }
    }
    const notes = [
      "Only CASH pay is on the payout. NI/PAYE hours go through payroll and are not here; use get_labour for total labour.",
      "A 'draft' payout can still be regenerated; 'confirmed' is locked and frozen.",
    ];

    const payouts = rows.map((r) => ({
      store: label(r.store_id),
      payout_week: r.week_start_date,
      work_week: payWeekOf(r.week_start_date),
      payment_date: r.payment_date,
      status: r.status,
      cash_collected: v(r.cash_collected),
      opening_balance: v(r.opening_balance),
      actual_cash_available: v(r.actual_cash_available),
      cash_wages: v(r.total_cash_wages),
      delivery_wages: v(r.total_delivery_wages),
      total_wages: v(r.grand_total_wages),
      adjustments: v(r.adjustment_amount),
      post_office_draw: v(r.post_office_draw),
      surplus_carried_forward: v(r.surplus_carry_forward),
    }));

    return {
      scope: { store: input.store, from: input.from, to: input.to },
      sources: ["PMS cash_payouts headers — the figures on /cash-flow/payout and Payout History"],
      units: { "*": "GBP", adjustments: "GBP, positive = cash taken out of the pot" },
      data: { payouts, total_wages: r2(payouts.reduce((t, p) => t + p.total_wages, 0)) },
      missing,
      notes,
    };
  });
}
