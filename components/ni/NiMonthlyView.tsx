"use client";

import * as React from "react";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { ActionMenu } from "@/components/ui/ActionMenu";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { Input, Select } from "@/components/ui/Input";
import { useToast } from "@/components/ui/Toast";
import { ChevronRightIcon, DownloadIcon, PlusIcon, TrashIcon } from "@/components/ui/icons";
import {
  addManualNiRecord,
  deleteManualNiRecord,
  loadNiForStore,
} from "@/app/actions/ni";
import { downloadCSV, formatGBP, formatGBPPlain, toCSV } from "@/lib/utils";
import { HoursMinsDisplay } from "@/components/ui/HoursMinsDisplay";

export type NiRow = {
  /** Present only for persisted manual rows (the manual_ni_records id). */
  id?: string;
  store_id: string | null;
  /** YYYY-MM month key (the calendar month the hours were worked in). */
  month: string;
  employee_id: string;
  employee_name: string;
  /** Approved home-store hours plus any away hours that topped up a short NI week, 1st to last of the month. */
  total_hours: number;
  /** total_hours capped at the monthly policy figure (20h/wk × 52 ÷ 12). */
  ni_hours: number;
  ni_wages: number;
  cash_hours: number;
  cash_wages: number;
  /** True for rows added by hand on this page (persisted, print/export only). */
  manual?: boolean;
};

/** A persisted hand-added NI line (always has a database id). */
export type ManualNiRow = NiRow & { id: string; manual: true };

type StoreOpt = { id: string; name: string };

/** One store's NI figures. The page ships the first store's; the rest arrive on switch. */
type StoreSlice = { rows: NiRow[]; manualRows: ManualNiRow[] };

function monthLabel(key: string): string {
  const [y, m] = key.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-GB", {
    month: "long",
    year: "numeric",
  });
}

/**
 * NI (PAYE) wages grouped by calendar month, NI capped at the monthly policy
 * figure with the remainder shown as cash. Reporting only — the weekly 20h rule
 * in lib/cash-flow.ts still decides what the Tuesday payout actually pays.
 * Admins toggle between stores (each store's figures stay fully separate);
 * managers see only their own store. Exportable as CSV or PDF (print).
 */
export function NiMonthlyView({
  rows,
  manualRows,
  stores,
  isAdmin,
}: {
  /** The FIRST store's rows only — other stores are fetched on tab switch. */
  rows: NiRow[];
  /** Persisted hand-added NI lines (synced across admin + manager dashboards). */
  manualRows: ManualNiRow[];
  stores: StoreOpt[];
  isAdmin: boolean;
}) {
  const toast = useToast();
  const [activeStoreId, setActiveStoreId] = React.useState(stores[0]?.id ?? "");
  const activeStore = stores.find((s) => s.id === activeStoreId) ?? stores[0];

  const [slices, setSlices] = React.useState<Map<string, StoreSlice>>(() => {
    const seed = new Map<string, StoreSlice>();
    if (stores[0]?.id) seed.set(stores[0].id, { rows, manualRows });
    return seed;
  });
  const [loading, setLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);

  // Hand-added rows for an off-system NI line in the summary. These are now
  // persisted (manual_ni_records) so they survive refreshes and show for every
  // admin and the store's managers. They don't affect any computed figures.
  const [adding, setAdding] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [openRow, setOpenRow] = React.useState<string | null>(null);

  const activeSlice = activeStore ? slices.get(activeStore.id) : undefined;

  React.useEffect(() => {
    if (!activeStore || slices.has(activeStore.id)) return;
    const storeId = activeStore.id;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    loadNiForStore(storeId)
      .then((slice) => {
        if (!cancelled) setSlices((prev) => new Map(prev).set(storeId, slice));
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : "Failed to load NI figures");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeStore, slices]);

  /** Drop and re-pull one store's slice — a manual row changed it. */
  async function reloadStore(storeId: string) {
    try {
      const slice = await loadNiForStore(storeId);
      setSlices((prev) => new Map(prev).set(storeId, slice));
      setLoadError(null);
    } catch (err) {
      setSlices((prev) => {
        const next = new Map(prev);
        next.delete(storeId);
        return next;
      });
      setLoadError(err instanceof Error ? err.message : "Failed to reload NI figures");
    }
  }

  const storeRows = React.useMemo(
    () => (activeSlice ? [...activeSlice.rows, ...activeSlice.manualRows] : []),
    [activeSlice],
  );

  async function addManualRow(input: {
    month: string;
    employee_name: string;
    ni_hours: number;
    ni_wages: number;
  }) {
    if (!activeStore) return;
    setBusy(true);
    try {
      await addManualNiRecord({ store_id: activeStore.id, ...input });
      setAdding(false);
      toast.success("Manual NI record saved");
      await reloadStore(activeStore.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save record");
    } finally {
      setBusy(false);
    }
  }

  async function removeManualRow(id: string) {
    if (!activeStore) return;
    setBusy(true);
    try {
      await deleteManualNiRecord(id);
      toast.success("Manual NI record removed");
      await reloadStore(activeStore.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to remove record");
    } finally {
      setBusy(false);
    }
  }

  // month -> employee -> aggregated totals
  const byMonth = React.useMemo(() => {
    const m = new Map<string, Map<string, NiRow>>();
    for (const r of storeRows) {
      if (!m.has(r.month)) m.set(r.month, new Map());
      const emp = m.get(r.month)!;
      const existing = emp.get(r.employee_id);
      if (existing) {
        existing.total_hours += r.total_hours;
        existing.ni_hours += r.ni_hours;
        existing.ni_wages += r.ni_wages;
        existing.cash_hours += r.cash_hours;
        existing.cash_wages += r.cash_wages;
      } else {
        emp.set(r.employee_id, { ...r });
      }
    }
    return m;
  }, [storeRows]);

  const months = Array.from(byMonth.keys()).sort((a, b) => b.localeCompare(a));

  function exportCSV() {
    const headers = [
      "Month",
      "Store",
      "Employee",
      "Total hours",
      "NI hours",
      "Cash hours",
      "NI wages (PAYE)",
      "Cash £",
    ];
    const out: (string | number)[][] = [];
    for (const mk of months) {
      for (const e of Array.from(byMonth.get(mk)!.values()).sort((a, b) =>
        a.employee_name.localeCompare(b.employee_name),
      )) {
        out.push([
          monthLabel(mk),
          activeStore?.name ?? "",
          e.employee_name,
          e.total_hours.toFixed(2),
          e.ni_hours.toFixed(2),
          e.cash_hours.toFixed(2),
          formatGBPPlain(e.ni_wages),
          formatGBPPlain(e.cash_wages),
        ]);
      }
    }
    downloadCSV(
      `peckers-ni-monthly-${(activeStore?.name ?? "store").toLowerCase().replace(/\s+/g, "-")}.csv`,
      toCSV(headers, out),
    );
  }

  if (!activeStore) {
    return (
      <Card>
        <p className="text-sm text-text-muted">No stores configured.</p>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      {/* Store toggle (admin) + export actions */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 print:hidden">
        <div className="flex gap-2 flex-wrap">
          {isAdmin && stores.length > 1 ? (
            stores.map((s) => (
              <button
                key={s.id}
                onClick={() => setActiveStoreId(s.id)}
                className={
                  "px-4 h-10 rounded-xl border text-sm font-medium transition-colors " +
                  (s.id === activeStore.id
                    ? "bg-gold text-black border-gold"
                    : "bg-surface text-text-primary border-border hover:bg-surface-hover")
                }
              >
                {s.name}
              </button>
            ))
          ) : (
            <p className="text-sm text-text-muted self-center">{activeStore.name}</p>
          )}
        </div>
        <div className="flex gap-2 flex-wrap">
          <Button
            variant="outline"
            onClick={() => setAdding(true)}
            iconLeft={<PlusIcon size={16} />}
            className="flex-1 sm:flex-none"
          >
            Add manual record
          </Button>
          <Button
            variant="secondary"
            onClick={exportCSV}
            iconLeft={<DownloadIcon size={16} />}
            disabled={months.length === 0}
            className="flex-1 sm:flex-none max-md:hidden"
          >
            CSV
          </Button>
          <Button
            variant="secondary"
            onClick={() => window.print()}
            disabled={months.length === 0}
            className="flex-1 sm:flex-none max-md:hidden"
          >
            PDF
          </Button>
          <ActionMenu
            title="Export"
            className="app-hide"
            actions={[
              {
                label: "Download CSV",
                icon: <DownloadIcon size={18} />,
                disabled: months.length === 0,
                onSelect: exportCSV,
              },
              {
                label: "Print / save as PDF",
                icon: <DownloadIcon size={18} />,
                disabled: months.length === 0,
                onSelect: () => window.print(),
              },
            ]}
          />
        </div>
      </div>

      {loadError ? (
        <Card className="border-danger/40">
          <p className="text-sm text-danger">
            Couldn&apos;t load {activeStore.name}&apos;s NI figures — {loadError}. These
            numbers are incomplete; reload before relying on them.
          </p>
        </Card>
      ) : loading || !activeSlice ? (
        <Card>
          <p className="text-sm text-text-muted">Loading {activeStore.name}…</p>
        </Card>
      ) : months.length === 0 ? (
        <Card>
          <p className="text-sm text-text-muted">
            No approved hours for {activeStore.name} yet. Approve clocked hours on the
            Employees page and they will appear here.
          </p>
        </Card>
      ) : (
        months.map((mk) => {
          const emps = Array.from(byMonth.get(mk)!.values()).sort((a, b) =>
            a.employee_name.localeCompare(b.employee_name),
          );
          const totalHours = emps.reduce((s, e) => s + e.total_hours, 0);
          const hoursTotal = emps.reduce((s, e) => s + e.ni_hours, 0);
          const cashHoursTotal = emps.reduce((s, e) => s + e.cash_hours, 0);
          const niTotal = emps.reduce((s, e) => s + e.ni_wages, 0);
          const cashTotal = emps.reduce((s, e) => s + e.cash_wages, 0);
          return (
            <Card key={mk} className="p-0 max-md:p-0 overflow-hidden">
              <div className="px-4 sm:px-5 py-4 border-b border-border flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <h2 className="text-base sm:text-lg font-semibold text-text-primary break-words">
                  {monthLabel(mk)} — {activeStore.name}
                </h2>
                <div className="flex gap-6 sm:gap-8">
                  <div className="text-left sm:text-right">
                    <p className="text-xs text-text-muted">NI (PAYE) total</p>
                    <p className="text-lg font-semibold text-gold tabular-nums">
                      {formatGBP(niTotal)}
                    </p>
                  </div>
                  <div className="text-left sm:text-right">
                    <p className="text-xs text-text-muted">Cash total</p>
                    <p className="text-lg font-semibold text-text-primary tabular-nums">
                      {formatGBP(cashTotal)}
                    </p>
                  </div>
                </div>
              </div>
              {/* Phones: names only; tap one to open its figures in place. */}
              <ul className="md:hidden print:hidden divide-y divide-border/60">
                {emps.map((e) => {
                  const rowKey = `${mk}:${e.employee_id}`;
                  const open = openRow === rowKey;
                  return (
                    <li key={e.employee_id}>
                      <button
                        type="button"
                        onClick={() => setOpenRow(open ? null : rowKey)}
                        aria-expanded={open}
                        className="w-full flex items-center gap-2 px-4 py-3 text-left"
                      >
                        <span className="min-w-0 flex-1 font-medium text-text-primary truncate">
                          {e.employee_name}
                        </span>
                        {e.manual && (
                          <Badge variant="gold" className="text-[10px] py-0 px-1.5">
                            Manual
                          </Badge>
                        )}
                        <span className="text-sm tabular-nums text-gold">{formatGBP(e.ni_wages)}</span>
                        <ChevronRightIcon
                          size={14}
                          className={"text-text-muted shrink-0 transition-transform " + (open ? "rotate-90" : "")}
                        />
                      </button>
                      {open && (
                        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 px-4 pb-4 text-sm">
                          <dt className="text-text-muted">Total hours</dt>
                          <dd className="text-right tabular-nums"><HoursMinsDisplay hours={e.total_hours} /></dd>
                          <dt className="text-text-muted">NI hours</dt>
                          <dd className="text-right tabular-nums"><HoursMinsDisplay hours={e.ni_hours} /></dd>
                          <dt className="text-text-muted">Cash hours</dt>
                          <dd className="text-right tabular-nums"><HoursMinsDisplay hours={e.cash_hours} /></dd>
                          <dt className="text-text-muted">NI wages</dt>
                          <dd className="text-right tabular-nums text-gold">{formatGBP(e.ni_wages)}</dd>
                          <dt className="text-text-muted">Cash £</dt>
                          <dd className="text-right tabular-nums">{formatGBP(e.cash_wages)}</dd>
                          {e.manual && e.id && (
                            <dd className="col-span-2 text-right">
                              <button
                                onClick={() => removeManualRow(e.id!)}
                                disabled={busy}
                                className="inline-flex items-center gap-1.5 text-xs text-danger disabled:opacity-40"
                              >
                                <TrashIcon size={14} /> Delete manual row
                              </button>
                            </dd>
                          )}
                        </dl>
                      )}
                    </li>
                  );
                })}
                <li className="flex items-center justify-between px-4 py-3 bg-bg/60 text-sm font-semibold">
                  <span>Total hours</span>
                  <HoursMinsDisplay hours={totalHours} />
                </li>
              </ul>
              <div className="overflow-x-auto max-md:hidden print:block">
                <table className="table-stack w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs uppercase tracking-wider text-text-muted bg-bg/50">
                      <th className="px-4 py-2.5 font-medium">Employee</th>
                      <th className="px-4 py-2.5 font-medium text-right">Total hours</th>
                      <th className="px-4 py-2.5 font-medium text-right">NI hours</th>
                      <th className="px-4 py-2.5 font-medium text-right">Cash hours</th>
                      <th className="px-4 py-2.5 font-medium text-right">NI wages</th>
                      <th className="px-4 py-2.5 font-medium text-right">Cash £</th>
                      <th className="px-4 py-2.5 w-10 print:hidden"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {emps.map((e, i) => (
                      <tr
                        key={e.employee_id}
                        className={`${i % 2 === 0 ? "" : "bg-bg/40"} border-t border-border/60`}
                      >
                        <td className="px-4 py-2.5 font-medium" data-label="">
                          {e.employee_name}
                          {e.manual && (
                            <Badge variant="gold" className="ml-2 text-[10px] py-0 px-1.5 print:hidden">
                              Manual
                            </Badge>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums" data-label="Total hours">
                          <HoursMinsDisplay hours={e.total_hours} />
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums" data-label="NI hours">
                          <HoursMinsDisplay hours={e.ni_hours} />
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums" data-label="Cash hours">
                          <HoursMinsDisplay hours={e.cash_hours} />
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums" data-label="NI wages">
                          {formatGBP(e.ni_wages)}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums" data-label="Cash £">
                          {formatGBP(e.cash_wages)}
                        </td>
                        <td className="px-2 py-2.5 text-right print:hidden" data-label="">
                          {e.manual && e.id && (
                            <button
                              onClick={() => removeManualRow(e.id!)}
                              disabled={busy}
                              aria-label="Delete manual row"
                              title="Delete"
                              className="text-text-muted hover:text-danger transition-colors disabled:opacity-40"
                            >
                              <TrashIcon size={15} />
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-border bg-bg/60 font-semibold">
                      <td className="px-4 py-2.5" data-label="">Total</td>
                      <td className="px-4 py-2.5 text-right tabular-nums" data-label="Total hours">
                        <HoursMinsDisplay hours={totalHours} />
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums" data-label="NI hours">
                        <HoursMinsDisplay hours={hoursTotal} />
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums" data-label="Cash hours">
                        <HoursMinsDisplay hours={cashHoursTotal} />
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-gold" data-label="NI wages">
                        {formatGBP(niTotal)}
                      </td>
                      <td className="px-4 py-2.5 text-right tabular-nums" data-label="Cash £">
                        {formatGBP(cashTotal)}
                      </td>
                      <td className="print:hidden"></td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </Card>
          );
        })
      )}

      {adding && (
        <ManualNiModal
          storeName={activeStore.name}
          busy={busy}
          onClose={() => setAdding(false)}
          onAdd={addManualRow}
        />
      )}
    </div>
  );
}

/** Manual NI line — collects a month, name, hours and wages (persisted). */
function ManualNiModal({
  storeName,
  busy,
  onClose,
  onAdd,
}: {
  storeName: string;
  busy: boolean;
  onClose: () => void;
  onAdd: (input: {
    month: string;
    employee_name: string;
    ni_hours: number;
    ni_wages: number;
  }) => void;
}) {
  // Last 12 months (current first) as YYYY-MM options.
  const monthOptions = React.useMemo(() => {
    const now = new Date();
    return Array.from({ length: 12 }, (_, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      return { key, label: monthLabel(key) };
    });
  }, []);

  const [month, setMonth] = React.useState(monthOptions[0].key);
  const [name, setName] = React.useState("");
  const [hours, setHours] = React.useState("");
  const [wages, setWages] = React.useState("");

  const canSave = name.trim() !== "" && wages !== "";

  function save() {
    if (!canSave) return;
    onAdd({
      month,
      employee_name: name.trim(),
      ni_hours: Number(hours) || 0,
      ni_wages: Number(wages) || 0,
    });
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="Add manual NI record"
      description={`Saved to the ${storeName} summary and shared across the admin and manager dashboards.`}
      size="md"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={save} disabled={!canSave || busy} loading={busy}>
            Add row
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Select label="Month" value={month} onChange={(e) => setMonth(e.target.value)}>
          {monthOptions.map((m) => (
            <option key={m.key} value={m.key}>
              {m.label}
            </option>
          ))}
        </Select>
        <Input
          label="Employee name *"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Sandeep Kumar"
        />
        <div className="grid grid-cols-2 gap-3">
          <Input
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0"
            label="NI hours"
            value={hours}
            onChange={(e) => setHours(e.target.value)}
            placeholder="0.0"
          />
          <Input
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0"
            label="NI wages *"
            prefix="£"
            value={wages}
            onChange={(e) => setWages(e.target.value)}
            placeholder="0.00"
          />
        </div>
      </div>
    </Modal>
  );
}
