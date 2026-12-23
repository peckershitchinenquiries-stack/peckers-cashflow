"use client";

import * as React from "react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { DatePicker } from "@/components/ui/DatePicker";
import { EmptyState } from "@/components/ui/EmptyState";
import { useToast } from "@/components/ui/Toast";
import { ActionMenu } from "@/components/ui/ActionMenu";
import {
  AlertIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  PencilIcon,
  PlusIcon,
} from "@/components/ui/icons";
import {
  addDays,
  cn,
  formatHoursMins,
  formatHoursMinsWords,
  haversineMeters,
  isWithinGeofence,
  londonHHMM,
  parseHoursMinsInput,
  parseISODate,
  toISODate,
} from "@/lib/utils";
import { HoursMinsDisplay } from "@/components/ui/HoursMinsDisplay";
import { HoursMinsInput } from "@/components/ui/HoursMinsInput";
import { ManualClockEntryModal } from "@/components/clock/ManualClockEntryModal";
import { ManagerDeliveryEntryModal } from "@/components/clock/ManagerDeliveryEntryModal";
import type {
  ClockDailySummary,
  ClockSessionSpan,
  CoverDailyApprovalRow,
  EntryEmployeeDay,
  ManagerDailyApprovalRow,
  Store,
} from "@/lib/types";

const WD = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const MO = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function longDate(iso: string): string {
  const d = parseISODate(iso);
  if (isNaN(d.getTime())) return iso;
  return `${WD[d.getDay()]}, ${d.getDate()} ${MO[d.getMonth()]} ${d.getFullYear()}`;
}

function relLabel(iso: string, todayISO: string): string | null {
  if (iso === todayISO) return "Today";
  if (iso === toISODate(addDays(parseISODate(todayISO), -1))) return "Yesterday";
  return null;
}

/**
 * Employee and cover-driver days share this screen, so both are normalised to
 * one row shape. `kind` is what routes an approval to the right server action —
 * the two are different tables with different pay rules underneath.
 */
type ApprovalRow = {
  kind: "employee" | "cover" | "manager";
  person_id: string;
  name: string;
  store_id: string | null;
  event_date: string;
  clocked_hours: number;
  /**
   * The day's clock-in / clock-out, off the day header — earliest in, latest
   * out. Display only; hours always come from `clocked_hours`, which sums the
   * shifts rather than spanning the gap between them.
   */
  clock_in_at: string | null;
  clock_out_at: string | null;
  /**
   * The day's individual shifts. Approval lives on the SHIFT (migration 035),
   * so on a split day these are what actually get signed off — the row's own
   * Approve button is a shortcut for "all of them". Empty for cover drivers and
   * for days with no session detail.
   */
  shifts: string[];
  /**
   * The same shifts with the detail needed to approve one on its own. Only
   * populated where a day holds more than one — a single-shift day has nothing
   * to choose between, so its row stays exactly as it was.
   */
  shiftRows: ShiftRow[];
  /**
   * The day's shifts as loaded. Kept raw alongside `shiftRows` because the
   * store checks need coordinates and store ids that the display shape drops,
   * and they can only run where the store list is in scope.
   */
  sessions: ClockSessionSpan[];
  approved: boolean;
  approved_hours: number | null;
  /** cover_driver_hours row id — cover rows only, needed to undo. */
  approved_row_id: string | null;
  auto_clocked_out: boolean;
  manual_entry: boolean;
  manual_entry_reason: string | null;
  /** Only drivers earn a per-delivery allowance, so only they get the inputs. */
  is_driver: boolean;
  /** The normal round — editable here; a correction replaces the driver's figure. */
  short_deliveries: number;
  long_deliveries: number;
  /**
   * Beyond the normal round. Editable here, but a count above zero requires
   * a reason — the same rule every other delivery write path enforces.
   */
  extra_short_deliveries: number;
  extra_long_deliveries: number;
  extra_short_reason: string | null;
  extra_long_reason: string | null;
};

/** One shift, as the expandable breakdown renders and approves it. */
type ShiftRow = {
  id: string;
  label: string;
  hours: number;
  approved: boolean;
  approvedHours: number | null;
  open: boolean;
  deliveries: number;
  /** Where this shift was worked — a day's shifts can sit at different stores. */
  storeId: string | null;
  /** Editable per shift, which is the only honest way to fix a cross-store day. */
  short: number;
  long: number;
  extraShort: number;
  extraLong: number;
  extraShortReason: string | null;
  extraLongReason: string | null;
};

/** "09:00–13:00" for one shift; an unfinished one reads "17:00–…". */
function shiftLabels(
  sessions: ClockDailySummary["sessions"] | undefined,
): string[] {
  if (!sessions || sessions.length < 2) return []; // a single shift adds nothing
  return sessions.map((s) => shiftLabel(s));
}

function shiftLabel(s: { clock_in_at: string; clock_out_at: string | null }): string {
  return `${hhmm(s.clock_in_at)}–${s.clock_out_at ? hhmm(s.clock_out_at) : "…"}`;
}

/**
 * The per-shift rows for a day, or [] when there is only one shift. A day with
 * a single shift is approved by its own row's button — showing a breakdown of
 * one would be noise, and every existing day looks unchanged.
 */
function shiftRowsOf(sessions: ClockDailySummary["sessions"] | undefined): ShiftRow[] {
  if (!sessions || sessions.length < 2) return [];
  return sessions
    .filter((s) => s.id)
    .map((s) => {
      const hours = s.clock_out_at
        ? Math.max(
            0,
            (new Date(s.clock_out_at).getTime() - new Date(s.clock_in_at).getTime()) /
              3_600_000,
          )
        : 0;
      return {
        id: s.id!,
        label: shiftLabel(s),
        hours: Math.round(hours * 100) / 100,
        approved: Boolean(s.hours_approved),
        approvedHours: s.approved_hours != null ? Number(s.approved_hours) : null,
        open: !s.clock_out_at,
        deliveries:
          (Number(s.short_deliveries_count) || 0) +
          (Number(s.long_deliveries_count) || 0) +
          (Number(s.extra_short_deliveries) || 0) +
          (Number(s.extra_long_deliveries) || 0),
        storeId: s.store_id ?? null,
        short: Math.max(0, Number(s.short_deliveries_count) || 0),
        long: Math.max(0, Number(s.long_deliveries_count) || 0),
        extraShort: Math.max(0, Number(s.extra_short_deliveries) || 0),
        extraLong: Math.max(0, Number(s.extra_long_deliveries) || 0),
        extraShortReason: s.extra_short_reason ?? null,
        extraLongReason: s.extra_long_reason ?? null,
      };
    });
}

// London wall clock, not the viewer's — a manager reviewing from another
// timezone must read the same times the store worked.
function hhmm(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "—";
  return londonHHMM(d);
}

/** "09:00–17:00" for the whole day; an unfinished day reads "09:00–…". */
function dayWindow(r: ApprovalRow): string | null {
  if (!r.clock_in_at) return null;
  return `${hhmm(r.clock_in_at)}–${r.clock_out_at ? hhmm(r.clock_out_at) : "…"}`;
}

const rowKey = (r: ApprovalRow) => `${r.kind}:${r.person_id}:${r.event_date}`;

/** Delivery boxes are counts: digits only, capped at three so a stray keypress
 *  can't produce a five-figure round. Typed as text rather than number so the
 *  scroll wheel and arrow keys can't silently change a count mid-review. */
const deliveryDigits = (raw: string) => raw.replace(/\D/g, "").slice(0, 3);

type DeliveryField = "short" | "long" | "extraShort" | "extraLong";

/** The four delivery boxes a per-shift row renders, in order. */
const SHIFT_DELIVERY_FIELDS: Array<[DeliveryField, string, string]> = [
  ["short", "sd", "SD — short deliveries, the normal round"],
  ["long", "ld", "LD — long deliveries, the normal round"],
  ["extraShort", "ms", "MS — extra short deliveries, beyond the normal round"],
  ["extraLong", "ml", "ML — extra long deliveries, beyond the normal round"],
];

function fromEmployee(s: ClockDailySummary): ApprovalRow {
  return {
    kind: "employee",
    person_id: s.employee_id,
    name: s.employee_name,
    store_id: s.store_id,
    event_date: s.event_date,
    clocked_hours: s.clocked_hours,
    clock_in_at: s.clock_in_at,
    clock_out_at: s.clock_out_at,
    shifts: shiftLabels(s.sessions),
    shiftRows: shiftRowsOf(s.sessions),
    sessions: s.sessions ?? [],
    approved: s.hours_approved,
    approved_hours: s.approved_hours,
    approved_row_id: null,
    auto_clocked_out: Boolean(s.auto_clocked_out),
    manual_entry: Boolean(s.manual_entry),
    manual_entry_reason: s.manual_entry_reason ?? null,
    is_driver: Boolean(s.is_driver),
    short_deliveries: s.short_deliveries ?? 0,
    long_deliveries: s.long_deliveries ?? 0,
    extra_short_deliveries: s.extra_short_deliveries ?? 0,
    extra_long_deliveries: s.extra_long_deliveries ?? 0,
    extra_short_reason: s.extra_short_reason ?? null,
    extra_long_reason: s.extra_long_reason ?? null,
  };
}

function fromCover(c: CoverDailyApprovalRow): ApprovalRow {
  return {
    kind: "cover",
    person_id: c.cover_driver_id,
    name: c.driver_name,
    store_id: c.store_id,
    event_date: c.work_date,
    clocked_hours: c.clocked_hours,
    clock_in_at: c.clock_in_at,
    clock_out_at: c.clock_out_at,
    // Cover drivers are single-shift: multi-shift days are an employee feature.
    shifts: [],
    shiftRows: [],
    sessions: [],
    approved: c.approved,
    approved_hours: c.approved_hours,
    approved_row_id: c.approved_row_id,
    auto_clocked_out: c.auto_clocked_out,
    manual_entry: c.manual_entry,
    manual_entry_reason: c.manual_entry_reason,
    // Every cover driver drives, and this is the ONLY place their counts can be
    // corrected after clock-out — the correction is written to the clock event
    // and then snapshotted by the approval, so nothing can disagree afterwards.
    is_driver: true,
    short_deliveries: c.short_deliveries,
    long_deliveries: c.long_deliveries,
    extra_short_deliveries: c.extra_short_deliveries,
    extra_long_deliveries: c.extra_long_deliveries,
    extra_short_reason: c.extra_short_reason,
    extra_long_reason: c.extra_long_reason,
  };
}

function fromManager(m: ManagerDailyApprovalRow): ApprovalRow {
  return {
    kind: "manager",
    person_id: m.manager_id,
    name: m.manager_name,
    store_id: m.store_id,
    event_date: m.event_date,
    clocked_hours: m.worked_hours,
    clock_in_at: m.clock_in_at,
    clock_out_at: m.clock_out_at,
    shifts: [],
    // Per-shift sign-off exists for managers in the database, but their row is
    // approved on the day's drop total, so there is nothing to break out here.
    shiftRows: [],
    sessions: [],
    approved: m.approved,
    // A manager's hours are monitoring only — the badge shows what they worked,
    // never a figure anyone can edit, because none of it is paid from here.
    approved_hours: null,
    approved_row_id: null,
    auto_clocked_out: m.auto_clocked_out,
    manual_entry: m.manual_entry,
    manual_entry_reason: m.manual_entry_reason,
    is_driver: true,
    short_deliveries: m.short_deliveries,
    long_deliveries: m.long_deliveries,
    extra_short_deliveries: m.extra_short_deliveries,
    extra_long_deliveries: m.extra_long_deliveries,
    extra_short_reason: m.extra_short_reason,
    extra_long_reason: m.extra_long_reason,
  };
}

/** The delivery corrections an approval carries. Only changed fields are sent. */
export type DeliveryEdit = {
  short?: number;
  long?: number;
  extraShort?: number;
  extraShortReason?: string;
  extraLong?: number;
  extraLongReason?: string;
};

type Handlers = {
  onApprove: (
    employee_id: string,
    event_date: string,
    override_hours?: number,
    deliveries?: DeliveryEdit,
  ) => Promise<void>;
  onApproveDate: (event_date: string, employee_ids: string[]) => Promise<void>;
  onUnapprove: (employee_id: string, event_date: string) => Promise<void>;
  onCoverApprove?: (
    cover_driver_id: string,
    work_date: string,
    override_hours?: number,
    deliveries?: DeliveryEdit,
  ) => Promise<void>;
  /**
   * Approve or withdraw ONE shift of a split day. This is what lets a day
   * accumulate: approving a second shift adds to what is already approved
   * rather than replacing it, and undoing one leaves the rest of the day paid.
   */
  onShiftApproval?: (
    session_id: string,
    approved: boolean,
    override_hours?: number,
    deliveries?: DeliveryEdit,
  ) => Promise<void>;
  /** Managers are settled on deliveries alone — no hours override. */
  onManagerApprove?: (
    manager_id: string,
    event_date: string,
    deliveries?: DeliveryEdit,
  ) => Promise<void>;
  onManagerUnapprove?: (manager_id: string, event_date: string) => Promise<void>;
  onCoverApproveDate?: (
    work_date: string,
    cover_driver_ids: string[],
  ) => Promise<void>;
  onCoverUnapprove?: (approved_row_id: string) => Promise<void>;
};

export function DailyHoursApproval({
  summaries,
  coverSummaries = [],
  managerSummaries = [],
  stores,
  todayISO,
  showStore,
  employees = [],
  entryEmployees = [],
  entryEmployeeDays = [],
  entryStores,
  entryStoreId = null,
  canChooseStore = false,
  coverDrivers = [],
  managers = [],
  onManualSaved,
  onApprove,
  onApproveDate,
  onUnapprove,
  onCoverApprove,
  onCoverApproveDate,
  onCoverUnapprove,
  onManagerApprove,
  onManagerUnapprove,
  onShiftApproval,
}: {
  summaries: ClockDailySummary[];
  /** Cover driver days, shown alongside employees on the same date. */
  coverSummaries?: CoverDailyApprovalRow[];
  stores: Store[];
  todayISO: string;
  showStore: boolean;
  /** Active roster, for the "someone forgot to clock in" picker. */
  employees?: Array<{
    id: string;
    name: string;
    is_driver?: boolean;
    /** Home store — the missed-entry store picker defaults to it. */
    store_id?: string | null;
  }>;
  /**
   * Extra people the missed-entry picker may reach who are NOT on this screen's
   * roster — the other store's active staff. Staff cross-cover, so the person
   * who forgot to clock here may well be based elsewhere; approval rows stay
   * scoped to this store, only the picker widens.
   */
  entryEmployees?: Array<{
    id: string;
    name: string;
    is_driver?: boolean;
    store_id?: string | null;
  }>;
  /**
   * The days those extra people already have recorded AT ANOTHER STORE. This
   * screen's `summaries` stop at its own store, so without these a visiting
   * employee reads as having no shifts that day and neither the "already has N
   * shifts" nor the "this moves the WHOLE day" warning could ever fire — for
   * exactly the people the picker was widened to reach.
   */
  entryEmployeeDays?: EntryEmployeeDay[];
  /**
   * Every store's name, for the covering warnings in the missed-entry modal.
   * Defaults to `stores`, which on a manager's screen holds their store only.
   */
  entryStores?: Array<{
    id: string;
    name: string;
    latitude?: number | null;
    longitude?: number | null;
    geofence_radius_m?: number | null;
  }>;
  /**
   * Fixes the store a missed entry is recorded against, replacing the picker —
   * the store a manager is running. Without it the modal would default a
   * visiting employee to their HOME store, which the server then refuses.
   */
  entryStoreId?: string | null;
  /**
   * Lets a missed entry be booked to a store other than the employee's own —
   * admins only. A manager is held to their own store server-side either way.
   */
  canChooseStore?: boolean;
  coverDrivers?: Array<{ id: string; name: string }>;
  /** Manager accounts, for recording drops a manager covered off the clock. */
  managers?: Array<{ id: string; name: string }>;
  /** Managers who clocked in on a listed day, for delivery sign-off. */
  managerSummaries?: ManagerDailyApprovalRow[];
  onManualSaved?: () => void;
} & Handlers) {
  const toast = useToast();
  const [selectedDate, setSelectedDate] = React.useState(todayISO);
  const [showAddMissed, setShowAddMissed] = React.useState<
    "employee" | "cover_driver" | "manager" | null
  >(null);
  const [edited, setEdited] = React.useState<Record<string, string>>({});
  // Corrected delivery counts, keyed `<rowKey>:short` / `<rowKey>:long`. Kept
  // separate from `edited` (hours) so an untouched field stays undefined and is
  // never sent — the server only writes a count it was actually given.
  const [editedDeliv, setEditedDeliv] = React.useState<Record<string, string>>({});
  // Reason text for a corrected extra count, keyed `<rowKey>:extraShort` /
  // `<rowKey>:extraLong`. Only rendered (and only required) once the matching
  // extra count has actually been changed to something above zero.
  const [editedExtraReason, setEditedExtraReason] = React.useState<
    Record<string, string>
  >({});
  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const [busyDate, setBusyDate] = React.useState<string | null>(null);
  const [hideApproved, setHideApproved] = React.useState(false);
  /** Rows whose per-shift breakdown is open, by rowKey. */
  const [openShifts, setOpenShifts] = React.useState<string[]>([]);
  const [busyShift, setBusyShift] = React.useState<string | null>(null);

  /** Phone rows whose correction boxes are open, by rowKey. Closed rows show a one-line summary. */
  const [mobileEditing, setMobileEditing] = React.useState<string[]>([]);

  function toggleShifts(key: string) {
    setOpenShifts((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  }

  // Per-shift corrections reuse the row edit maps under a `sh:<id>` key. A
  // cross-store day can only be corrected here — a day total would settle onto
  // one store's till — so the shift rows need the same hours and delivery
  // boxes the day row has.
  const shiftKey = (sh: ShiftRow) => `sh:${sh.id}`;

  function effShiftHours(sh: ShiftRow): number {
    const raw = edited[shiftKey(sh)];
    const parsed = raw !== undefined ? parseHoursMinsInput(raw) : null;
    if (raw !== undefined && parsed !== null && parsed > 0) return parsed;
    if (sh.approvedHours != null) return sh.approvedHours;
    return sh.hours;
  }

  function invalidShiftHoursEdit(sh: ShiftRow): boolean {
    const raw = edited[shiftKey(sh)];
    return raw !== undefined && raw.trim() !== "" && parseHoursMinsInput(raw) === null;
  }

  function storedShiftDelivery(sh: ShiftRow, which: DeliveryField): number {
    switch (which) {
      case "short":
        return sh.short;
      case "long":
        return sh.long;
      case "extraShort":
        return sh.extraShort;
      case "extraLong":
        return sh.extraLong;
    }
  }

  function effShiftDelivery(sh: ShiftRow, which: DeliveryField): number {
    const raw = editedDeliv[`${shiftKey(sh)}:${which}`];
    const parsed = raw !== undefined ? parseInt(raw, 10) : NaN;
    if (raw !== undefined && !isNaN(parsed) && parsed >= 0) return parsed;
    return storedShiftDelivery(sh, which);
  }

  function shiftDeliveryChanged(sh: ShiftRow, which: DeliveryField): boolean {
    return effShiftDelivery(sh, which) !== storedShiftDelivery(sh, which);
  }

  function effShiftExtraReason(sh: ShiftRow, which: "extraShort" | "extraLong"): string {
    const raw = editedExtraReason[`${shiftKey(sh)}:${which}`];
    if (raw !== undefined) return raw;
    return (which === "extraShort" ? sh.extraShortReason : sh.extraLongReason) ?? "";
  }

  function shiftExtraNeedsReason(
    sh: ShiftRow,
    which: "extraShort" | "extraLong",
  ): boolean {
    return (
      effShiftDelivery(sh, which) > 0 && !effShiftExtraReason(sh, which).trim()
    );
  }

  function clearShiftEdits(sh: ShiftRow) {
    const k = shiftKey(sh);
    setEdited((p) => {
      const n = { ...p };
      delete n[k];
      return n;
    });
    setEditedDeliv((p) => {
      const n = { ...p };
      for (const w of ["short", "long", "extraShort", "extraLong"]) delete n[`${k}:${w}`];
      return n;
    });
    setEditedExtraReason((p) => {
      const n = { ...p };
      delete n[`${k}:extraShort`];
      delete n[`${k}:extraLong`];
      return n;
    });
  }

  async function doShift(row: ApprovalRow, shift: ShiftRow, approve: boolean) {
    if (!onShiftApproval) return;
    const eff = effShiftHours(shift);
    const override =
      approve && Math.abs(eff - shift.hours) > 0.01 ? eff : undefined;

    if (approve && row.is_driver) {
      if (shiftExtraNeedsReason(shift, "extraShort")) {
        toast.error("Give a reason for the extra short deliveries on this shift.");
        return;
      }
      if (shiftExtraNeedsReason(shift, "extraLong")) {
        toast.error("Give a reason for the extra long deliveries on this shift.");
        return;
      }
    }

    // A shift's counts are settled whole, not field by field: the server
    // rewrites the row from what it is given, so a partial patch would read an
    // unsent field as zero.
    const anyChanged =
      row.is_driver &&
      (["short", "long", "extraShort", "extraLong"] as DeliveryField[]).some((w) =>
        shiftDeliveryChanged(shift, w),
      );
    const deliveries: DeliveryEdit | undefined =
      approve && anyChanged
        ? {
            short: effShiftDelivery(shift, "short"),
            long: effShiftDelivery(shift, "long"),
            extraShort: effShiftDelivery(shift, "extraShort"),
            extraShortReason: effShiftExtraReason(shift, "extraShort").trim(),
            extraLong: effShiftDelivery(shift, "extraLong"),
            extraLongReason: effShiftExtraReason(shift, "extraLong").trim(),
          }
        : undefined;

    setBusyShift(shift.id);
    try {
      await onShiftApproval(shift.id, approve, override, deliveries);
      const where = storeName(shift.storeId);
      toast.success(
        approve
          ? `Approved ${row.name}'s ${shift.label} shift${where ? ` at ${where}` : ""} — ${formatHoursMinsWords(eff)}`
          : `Took ${row.name}'s ${shift.label} shift off the payout`,
      );
      clearShiftEdits(shift);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed");
    } finally {
      setBusyShift(null);
    }
  }

  // Managers, then employees, then cover drivers — the Live board's ordering.
  // Manager rows only appear once there are drops to sign off: a manager who
  // did none has nothing on this screen to approve, and listing every clocked
  // manager day would bury the rows that need attention.
  const allRows = React.useMemo<ApprovalRow[]>(
    () => [
      ...managerSummaries
        .filter(
          (m) =>
            m.short_deliveries > 0 ||
            m.long_deliveries > 0 ||
            m.extra_short_deliveries > 0 ||
            m.extra_long_deliveries > 0,
        )
        .map(fromManager),
      ...summaries.map(fromEmployee),
      ...coverSummaries.map(fromCover),
    ],
    [managerSummaries, summaries, coverSummaries],
  );

  // Every store this screen may have to NAME, not just the ones it scopes to.
  // A manager's `stores` holds their own store alone, and a cross-store day
  // puts the other store's shift right in front of them.
  const knownStores = React.useMemo(
    () => [
      ...stores,
      ...(entryStores ?? []).filter((e) => !stores.some((s) => s.id === e.id)),
    ],
    [stores, entryStores],
  );

  const storeName = React.useMemo(() => {
    const m = new Map(knownStores.map((s) => [s.id, s.name]));
    return (id: string | null) => (id ? m.get(id) ?? null : null);
  }, [knownStores]);

  /** The distinct stores a day's shifts were worked at, in order of first use. */
  function storesOfDay(s: ApprovalRow): string[] {
    const seen: string[] = [];
    for (const sess of s.sessions) {
      const id = sess.store_id ?? null;
      if (id && !seen.includes(id)) seen.push(id);
    }
    return seen;
  }

  /**
   * A day worked at more than one store. Its hours and drops belong to
   * different tills, so nothing about it can be settled as a day total — the
   * server refuses one outright (Update 224) and the row offers per-shift
   * controls instead.
   */
  function isCrossStore(s: ApprovalRow): boolean {
    return storesOfDay(s).length > 1;
  }

  /**
   * A shift worked at another store than the one this screen is being run for
   * (Update 225). Approval releases money and each store pays from its own till,
   * so its own manager signs it off — the server refuses it either way. The shift
   * is still SHOWN, because "which half was Hitchin, and has it been paid" is a
   * question the manager holding the other half needs answered.
   *
   * `entryStoreId` is the manager's active store and is unset for an admin, who
   * signs off across the estate.
   */
  function isForeignShift(sh: ShiftRow): boolean {
    return !!entryStoreId && !!sh.storeId && sh.storeId !== entryStoreId;
  }

  /**
   * Someone is still ON that day — a shift is running. The day total is a
   * figure nobody can type yet, so the server refuses a day-level sign-off and
   * the finished shifts are approved one at a time instead.
   *
   * Managers are exempt: they are signed off on DROPS, not hours, and a peer
   * may confirm a round mid-shift — the one case where the day being open
   * changes nothing about what is being approved.
   */
  function isOnShift(row: ApprovalRow): boolean {
    return row.kind !== "manager" && row.clock_out_at == null;
  }

  /**
   * Can this row be settled as a WHOLE DAY? Everything else on it is approved
   * shift by shift, which is what the bulk button must not promise.
   */
  function isDayApprovable(row: ApprovalRow): boolean {
    return (
      isApprovable(row) &&
      !isOnShift(row) &&
      !isCrossStore(row) &&
      !isForeignDay(row)
    );
  }

  /** A whole day worked at a single store that isn't this manager's. */
  function isForeignDay(row: ApprovalRow): boolean {
    const dayStores = storesOfDay(row);
    return !!entryStoreId && dayStores.length === 1 && dayStores[0] !== entryStoreId;
  }

  /** Which store a set of coordinates falls inside, if any. */
  function storeAtPosition(lat: number, lng: number): string | null {
    for (const st of knownStores) {
      if (st.latitude == null || st.longitude == null) continue;
      const distance = haversineMeters(lat, lng, st.latitude, st.longitude);
      if (isWithinGeofence(distance, st.geofence_radius_m ?? 150)) return st.id;
    }
    return null;
  }

  /**
   * Shifts that ENDED at another store the day has no shift for.
   *
   * Clocking out is deliberately allowed anywhere (Update 96) so a shift
   * recorded against the wrong store can't strand someone. The cost, now that
   * a day can span stores, is that someone who drives to the second store and
   * never clocks out and back in leaves ONE session covering both — billed
   * whole to where it started, and indistinguishable on this screen from an
   * ordinary shift.
   *
   * Ending at another store is only suspicious when nothing was clocked THERE.
   * Someone who drives over, closes their morning shift on arrival and opens an
   * evening one did exactly the right thing, and must not be nagged for it.
   */
  function shiftsClockedOutElsewhere(s: ApprovalRow): ClockSessionSpan[] {
    const worked = new Set(storesOfDay(s));
    return s.sessions.filter((sess) => {
      if (sess.clock_out_lat == null || sess.clock_out_lng == null) return false;
      const endedAt = storeAtPosition(sess.clock_out_lat, sess.clock_out_lng);
      return endedAt != null && endedAt !== sess.store_id && !worked.has(endedAt);
    });
  }

  // Manager-confirmed hours for a row: the edited value if valid, else the value
  // approved earlier, else the raw clocked total. The box is typed as H.MM
  // (minutes, not a decimal fraction — "4.32" means 4h 32m), so it's parsed
  // with parseHoursMinsInput, not a plain float; the real decimal hours this
  // resolves to is what still goes to the (unchanged) approval action.
  function effHours(s: ApprovalRow): number {
    const raw = edited[rowKey(s)];
    const parsed = raw !== undefined ? parseHoursMinsInput(raw) : null;
    if (raw !== undefined && parsed !== null && parsed > 0) return parsed;
    if (s.approved_hours != null) return s.approved_hours;
    return s.clocked_hours;
  }

  /** True when the manager has typed something in the hours box that isn't a
   *  valid H.MM value (e.g. minutes above 59) — used to flag the box rather
   *  than silently falling back to the clocked hours with no explanation. */
  function invalidHoursEdit(s: ApprovalRow): boolean {
    const raw = edited[rowKey(s)];
    return raw !== undefined && raw.trim() !== "" && parseHoursMinsInput(raw) === null;
  }

  function storedDeliveryValue(s: ApprovalRow, which: DeliveryField): number {
    switch (which) {
      case "short":
        return s.short_deliveries;
      case "long":
        return s.long_deliveries;
      case "extraShort":
        return s.extra_short_deliveries;
      case "extraLong":
        return s.extra_long_deliveries;
    }
  }

  /** Manager-confirmed delivery count for a row: the edit if valid, else the
   *  count the driver entered (or, for the extras, the count already on
   *  record). Zero is legitimate, so the guard is on the parse succeeding,
   *  not on the number being truthy. */
  function effDeliveries(s: ApprovalRow, which: DeliveryField): number {
    const raw = editedDeliv[`${rowKey(s)}:${which}`];
    const parsed = raw !== undefined ? parseInt(raw, 10) : NaN;
    if (raw !== undefined && !isNaN(parsed) && parsed >= 0) return parsed;
    return storedDeliveryValue(s, which);
  }

  function deliveryChanged(s: ApprovalRow, which: DeliveryField): boolean {
    return effDeliveries(s, which) !== storedDeliveryValue(s, which);
  }

  function effExtraReason(s: ApprovalRow, which: "extraShort" | "extraLong"): string {
    const raw = editedExtraReason[`${rowKey(s)}:${which}`];
    if (raw !== undefined) return raw;
    return (which === "extraShort" ? s.extra_short_reason : s.extra_long_reason) ?? "";
  }

  /** An extra count the manager raised above zero, with nothing explaining it
   *  yet — mirrors the rule setClockDeliveries and DeliveryEditModal already
   *  enforce, surfaced here before the write is attempted rather than after. */
  function extraNeedsReason(s: ApprovalRow, which: "extraShort" | "extraLong"): boolean {
    return (
      deliveryChanged(s, which) &&
      effDeliveries(s, which) > 0 &&
      !effExtraReason(s, which).trim()
    );
  }

  /** A driver day with nothing recorded — flagged, never blocked. A real
   *  zero-delivery shift happens, and refusing would strand the day's hours. */
  function missingDeliveries(s: ApprovalRow): boolean {
    return (
      s.is_driver &&
      !s.approved &&
      s.short_deliveries === 0 &&
      s.long_deliveries === 0 &&
      s.extra_short_deliveries === 0 &&
      s.extra_long_deliveries === 0
    );
  }

  /**
   * A row that can be signed off. Employees and cover drivers are approved on
   * their HOURS, so a day with none has nothing to confirm. A manager is
   * approved on DELIVERIES alone — their hours pay nothing — so a manager row
   * that reached this list (it only does when drops exist) is always approvable,
   * including one still on shift whose worked hours read zero.
   */
  function isApprovable(s: ApprovalRow): boolean {
    return s.kind === "manager" ? true : s.clocked_hours > 0;
  }

  /**
   * `isApprovable`, plus the day whose clocked total rounds to zero — a
   * clock-in and clock-out seconds apart — which ONLY a typed correction can
   * settle. Without this the hours box sat next to a permanently dead Approve
   * button: `effHours` honoured the edit, `isApprovable` never saw it.
   *
   * The counts and "Approve all" deliberately keep to `isApprovable`: a bulk
   * approve carries no typed figure, and `approveDailyHoursForDate` skips a
   * zero-hour day outright, so promising it there would approve nothing.
   */
  function canSignOff(s: ApprovalRow): boolean {
    return isApprovable(s) || effHours(s) > 0;
  }

  // One pass for the day's rows and both counts, rather than four sequential
  // filters over allRows on every keystroke into the edit maps.
  const selectedRows = React.useMemo(
    () => allRows.filter((s) => s.event_date === selectedDate),
    [allRows, selectedDate],
  );
  // `bulkCount` is what "Approve all" will actually sign off; `pendingCount` is
  // everything still outstanding. They differ on a day that must be approved
  // shift by shift — the button used to promise those too and skip them in
  // silence, which read as a half-failed click.
  const { approvedCount, pendingCount, bulkCount } = React.useMemo(() => {
    let approved = 0;
    let pending = 0;
    let bulk = 0;
    for (const s of selectedRows) {
      if (s.approved) approved += 1;
      else if (isApprovable(s)) {
        pending += 1;
        if (isDayApprovable(s)) bulk += 1;
      }
    }
    return { approvedCount: approved, pendingCount: pending, bulkCount: bulk };
  }, [selectedRows]);
  const visibleSelected = React.useMemo(
    () => (hideApproved ? selectedRows.filter((s) => !s.approved) : selectedRows),
    [selectedRows, hideApproved],
  );

  // Every OTHER date that still has unapproved clocked days, newest first.
  const otherPendingByDate = React.useMemo(() => {
    const map = new Map<string, ApprovalRow[]>();
    for (const s of allRows) {
      if (s.event_date === selectedDate) continue;
      if (s.approved || !isApprovable(s)) continue;
      const arr = map.get(s.event_date) ?? [];
      arr.push(s);
      map.set(s.event_date, arr);
    }
    return Array.from(map.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  }, [allRows, selectedDate]);

  const totalOtherPending = otherPendingByDate.reduce(
    (n, [, rows]) => n + rows.length,
    0,
  );

  // Who can still be added for the selected day: anyone on the roster without a
  // clock record. Deliberately the whole roster rather than "expected today" —
  // the rota isn't loaded here, and someone who picked up an unscheduled shift
  // is exactly the person most likely to have forgotten to clock in.
  // Everyone active stays pickable, including those who already worked that
  // day: a day can hold several shifts, so "already has a record" is no longer
  // a reason to hide someone — it's just something to label. The server rejects
  // a window overlapping one already recorded.
  const manualCandidates = React.useMemo(() => {
    const shiftsThatDay = new Map<string, number>();
    const storeThatDay = new Map<string, string | null>();
    for (const s of summaries) {
      if (s.event_date !== selectedDate) continue;
      shiftsThatDay.set(s.employee_id, Math.max(1, s.sessions.length));
      storeThatDay.set(s.employee_id, s.store_id);
    }
    // A day recorded at another store. There is one clock_events row per person
    // per date, so this can never contradict the loop above — it only fills in
    // the days this store never sees.
    for (const d of entryEmployeeDays) {
      if (d.event_date !== selectedDate) continue;
      if (shiftsThatDay.has(d.employee_id)) continue;
      shiftsThatDay.set(d.employee_id, d.session_count ?? (d.clock_in_at ? 1 : 0));
      storeThatDay.set(d.employee_id, d.store_id);
    }
    // The other store's staff sit behind this screen's own roster, so the
    // everyday pick stays at the top and a visitor is a deliberate choice.
    const here = new Set(employees.map((e) => e.id));
    return [...employees, ...entryEmployees.filter((e) => !here.has(e.id))]
      .map((e) => ({
        id: e.id,
        name: e.name,
        is_driver: e.is_driver,
        existing_shifts: shiftsThatDay.get(e.id) ?? 0,
        store_id: e.store_id ?? null,
        existing_store_id: storeThatDay.get(e.id) ?? null,
      }))
      .sort((a, b) => {
        const aHere = here.has(a.id);
        const bHere = here.has(b.id);
        if (aHere !== bHere) return aHere ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }, [employees, entryEmployees, entryEmployeeDays, summaries, selectedDate]);

  // Every manager stays pickable, unlike cover drivers: a manager row only
  // exists on this screen once drops have been logged, so "already has a
  // record" is exactly the person whose count may still need correcting. What
  // they already have that day is labelled instead.
  const managerManualCandidates = React.useMemo(() => {
    const byManager = new Map(
      managerSummaries
        .filter((m) => m.event_date === selectedDate)
        .map((m) => [
          m.manager_id,
          {
            drops:
              m.short_deliveries +
              m.long_deliveries +
              m.extra_short_deliveries +
              m.extra_long_deliveries,
            approved: m.approved,
            store_id: m.store_id,
          },
        ]),
    );
    return managers
      .map((m) => ({
        id: m.id,
        name: m.name,
        existing_drops: byManager.get(m.id)?.drops ?? 0,
        approved: byManager.get(m.id)?.approved ?? false,
        existing_store_id: byManager.get(m.id)?.store_id ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [managers, managerSummaries, selectedDate]);

  const coverManualCandidates = React.useMemo(() => {
    const withRecord = new Set(
      coverSummaries
        .filter((s) => s.work_date === selectedDate)
        .map((s) => s.cover_driver_id),
    );
    return coverDrivers
      .filter((d) => !withRecord.has(d.id))
      .map((d) => ({ id: d.id, name: d.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [coverDrivers, coverSummaries, selectedDate]);

  function shiftDay(delta: number) {
    const next = toISODate(addDays(parseISODate(selectedDate), delta));
    if (delta > 0 && next > todayISO) return;
    setSelectedDate(next);
  }

  async function doApprove(s: ApprovalRow) {
    const key = rowKey(s);
    const eff = effHours(s);
    if (!canSignOff(s)) return;
    // A manager's hours are never sent — nothing pays from them, and there is
    // no hours box on their row to have changed.
    const override =
      s.kind !== "manager" && Math.abs(eff - s.clocked_hours) > 0.01 ? eff : undefined;

    // An extra raised above zero with nothing explaining it is refused before
    // the request is even sent — the server enforces the same rule, but there
    // is no reason to make a round trip for it.
    if (s.is_driver && extraNeedsReason(s, "extraShort")) {
      toast.error("Give a reason for the extra short deliveries.");
      return;
    }
    if (s.is_driver && extraNeedsReason(s, "extraLong")) {
      toast.error("Give a reason for the extra long deliveries.");
      return;
    }

    // Only send a field the manager actually changed. Sending the unchanged
    // value would be harmless but makes every approval look like a correction
    // in the audit log.
    const short = effDeliveries(s, "short");
    const long = effDeliveries(s, "long");
    const extraShort = effDeliveries(s, "extraShort");
    const extraLong = effDeliveries(s, "extraLong");
    const shortChanged = deliveryChanged(s, "short");
    const longChanged = deliveryChanged(s, "long");
    const extraShortChanged = deliveryChanged(s, "extraShort");
    const extraLongChanged = deliveryChanged(s, "extraLong");
    const anyDeliveryChanged =
      shortChanged || longChanged || extraShortChanged || extraLongChanged;

    const deliveries =
      s.is_driver && anyDeliveryChanged
        ? {
            ...(shortChanged ? { short } : {}),
            ...(longChanged ? { long } : {}),
            ...(extraShortChanged
              ? {
                  extraShort,
                  extraShortReason: effExtraReason(s, "extraShort").trim(),
                }
              : {}),
            ...(extraLongChanged
              ? {
                  extraLong,
                  extraLongReason: effExtraReason(s, "extraLong").trim(),
                }
              : {}),
          }
        : undefined;

    // Cover driver and manager corrections are settled as a WHOLE-DAY total
    // (the server rewrites the row from what it's given), so a partial patch
    // would read an unsent field as zero and wipe it. Employee approval merges
    // field by field, so there only the changed ones go.
    const fullDeliveries: DeliveryEdit | undefined = anyDeliveryChanged
      ? {
          short,
          long,
          extraShort,
          extraShortReason: effExtraReason(s, "extraShort").trim(),
          extraLong,
          extraLongReason: effExtraReason(s, "extraLong").trim(),
        }
      : undefined;

    setBusyKey(key);
    try {
      if (s.kind === "manager") {
        if (!onManagerApprove) return;
        await onManagerApprove(s.person_id, s.event_date, fullDeliveries);
      } else if (s.kind === "cover") {
        if (!onCoverApprove) return;
        await onCoverApprove(s.person_id, s.event_date, override, fullDeliveries);
      } else {
        await onApprove(s.person_id, s.event_date, override, deliveries);
      }
      const drops = short + long + extraShort + extraLong;
      toast.success(
        s.kind === "manager"
          ? `Approved ${s.name} — ${drops} deliveries`
          : deliveries
            ? `Approved ${s.name} — ${formatHoursMinsWords(eff)}, ${drops} deliveries`
            : `Approved ${s.name} — ${formatHoursMinsWords(eff)}`,
      );
      setEdited((p) => {
        const n = { ...p };
        delete n[key];
        return n;
      });
      setEditedDeliv((p) => {
        const n = { ...p };
        delete n[`${key}:short`];
        delete n[`${key}:long`];
        delete n[`${key}:extraShort`];
        delete n[`${key}:extraLong`];
        return n;
      });
      setEditedExtraReason((p) => {
        const n = { ...p };
        delete n[`${key}:extraShort`];
        delete n[`${key}:extraLong`];
        return n;
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to approve");
    } finally {
      setBusyKey(null);
    }
  }

  async function doUnapprove(s: ApprovalRow) {
    const key = rowKey(s);
    setBusyKey(key);
    try {
      if (s.kind === "manager") {
        if (!onManagerUnapprove) return;
        await onManagerUnapprove(s.person_id, s.event_date);
      } else if (s.kind === "cover") {
        if (!onCoverUnapprove || !s.approved_row_id) return;
        await onCoverUnapprove(s.approved_row_id);
      } else {
        await onUnapprove(s.person_id, s.event_date);
      }
      toast.success(`Reverted ${s.name}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed");
    } finally {
      setBusyKey(null);
    }
  }

  async function doApproveDate(date: string, rows: ApprovalRow[]) {
    const pending = rows.filter((r) => !r.approved && isDayApprovable(r));
    // The server skips a day it can't settle whole rather than failing the
    // batch, so the count has to be said out loud here or the rows left behind
    // look like a bug.
    const perShift = rows.filter(
      (r) => !r.approved && isApprovable(r) && !isDayApprovable(r),
    ).length;
    const empIds = pending.filter((r) => r.kind === "employee").map((r) => r.person_id);
    const covIds = pending.filter((r) => r.kind === "cover").map((r) => r.person_id);
    const mgrIds = pending.filter((r) => r.kind === "manager").map((r) => r.person_id);
    if (empIds.length === 0 && covIds.length === 0 && mgrIds.length === 0) {
      if (perShift > 0) {
        toast.error(
          `${perShift === 1 ? "That day has" : `Those ${perShift} days have`} to be approved shift by shift — open the row.`,
        );
      }
      return;
    }
    setBusyDate(date);
    try {
      // Sequential, not parallel: two writes to the same day's rollup.
      if (empIds.length > 0) await onApproveDate(date, empIds);
      if (covIds.length > 0 && onCoverApproveDate) {
        await onCoverApproveDate(date, covIds);
      }
      // No bulk manager action: there are at most a couple a day, and each is a
      // separate row write with no shared rollup to batch.
      if (onManagerApprove) {
        for (const id of mgrIds) await onManagerApprove(id, date);
      }
      const n = empIds.length + covIds.length + (onManagerApprove ? mgrIds.length : 0);
      toast.success(
        `Approved ${n} ${n === 1 ? "person" : "people"}` +
          (perShift > 0
            ? ` · ${perShift} still to approve shift by shift`
            : ""),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed");
    } finally {
      setBusyDate(null);
    }
  }

  // A plain render function, NOT a nested component. Declaring a component
  // inside the body gives it a new identity on every keystroke, which remounts
  // the row and throws focus out of whatever input is being typed in.
  function renderRow(s: ApprovalRow) {
    const key = rowKey(s);
    const busy = busyKey === key;
    const store = showStore ? storeName(s.store_id) : null;
    const clockWindow = dayWindow(s);
    const adjusted =
      s.approved &&
      s.approved_hours != null &&
      Math.abs(s.approved_hours - s.clocked_hours) > 0.01;
    // A cross-store day is ALWAYS open: the per-shift controls are the only
    // ones it has, so collapsing them would leave the row with no way to
    // approve at all.
    const crossStore = isCrossStore(s);
    const onShift = isOnShift(s);
    const dayStores = storesOfDay(s);
    const strayOuts = shiftsClockedOutElsewhere(s);
    const expanded = openShifts.includes(key) || crossStore || onShift;
    // Only finished shifts can be signed off — one still running isn't
    // outstanding work, it's work happening.
    const pendingShifts = s.shiftRows.filter((r) => !r.approved && !r.open).length;
    // Boxes open themselves whenever approving needs typing first.
    const mobileMustEdit =
      !canSignOff(s) ||
      invalidHoursEdit(s) ||
      (s.is_driver && (extraNeedsReason(s, "extraShort") || extraNeedsReason(s, "extraLong")));
    const mobileOpenBoxes = mobileEditing.includes(key) || mobileMustEdit;
    // Done folds the boxes back; typed corrections stay and show in the summary.
    const canFoldBoxes = mobileEditing.includes(key) && !mobileMustEdit;

    return (
      <div
        key={key}
        className={cn(
          "flex flex-wrap items-center gap-x-3 gap-y-2 py-3",
          s.approved && "opacity-75",
        )}
      >
        <div className="flex-1 min-w-[8rem] basis-full sm:basis-auto">
          <p className="font-medium truncate max-sm:whitespace-normal max-sm:flex max-sm:flex-wrap max-sm:items-center max-sm:gap-x-2 max-sm:gap-y-1">
            {s.name}
            {s.kind === "cover" && (
              <span
                className="ml-2 max-sm:ml-0 align-middle text-[10px] uppercase tracking-wide rounded px-1.5 py-0.5 border border-gold/40 bg-gold/10 text-gold font-medium"
                title="Cover driver — paid cash only, with no NI or bank split."
              >
                Cover
              </span>
            )}
            {s.kind === "manager" && (
              <span
                className="ml-2 max-sm:ml-0 align-middle text-[10px] uppercase tracking-wide rounded px-1.5 py-0.5 border border-gold/40 bg-gold/10 text-gold font-medium"
                title="Manager — only the deliveries they covered are settled here. Their salary is unaffected."
              >
                Manager
              </span>
            )}
            {s.auto_clocked_out && (
              <span
                className="ml-2 max-sm:ml-0 align-middle text-[10px] uppercase tracking-wide rounded px-1.5 py-0.5 border border-warning/40 bg-warning/10 text-warning font-medium"
                title="No clock-out was recorded — the scheduled shift end was used. Check the hours before approving."
              >
                Auto out
              </span>
            )}
            {s.manual_entry && (
              <span
                className="ml-2 max-sm:ml-0 align-middle text-[10px] uppercase tracking-wide rounded px-1.5 py-0.5 border border-warning/40 bg-warning/10 text-warning font-medium"
                title={
                  (s.kind === "manager"
                    ? "Deliveries entered by hand for a day with no clock record"
                    : "Times entered by a manager (no location check)") +
                  (s.manual_entry_reason
                    ? ` — ${s.manual_entry_reason}`
                    : " — this day was not location-verified.")
                }
              >
                Manual
              </span>
            )}
            {s.shifts.length > 1 && (
              <button
                type="button"
                onClick={() => toggleShifts(key)}
                className="ml-2 max-sm:ml-0 align-middle text-[10px] uppercase tracking-wide rounded px-1.5 py-0.5 border border-border bg-surface-hover text-text-subtle font-medium hover:text-text-primary hover:border-gold/40"
                title={`Worked in ${s.shifts.length} separate shifts — ${s.shifts.join(", ")}. Each is approved on its own.`}
              >
                {s.shifts.length} shifts
                {pendingShifts > 0 && (
                  <span className="text-warning"> · {pendingShifts} to approve</span>
                )}
                <span className="ml-1">{expanded ? "▾" : "▸"}</span>
              </button>
            )}
            {crossStore && (
              <span
                className="ml-2 max-sm:ml-0 align-middle text-[10px] uppercase tracking-wide rounded px-1.5 py-0.5 border border-gold/40 bg-gold/10 text-gold font-medium"
                title={`Worked at ${dayStores.map((id) => storeName(id) ?? "another store").join(" and ")}. Each store pays its own shift from its own till, so this day is approved shift by shift.`}
              >
                {dayStores.length} stores
              </span>
            )}
            {strayOuts.length > 0 && (
              <span
                className="ml-2 max-sm:ml-0 align-middle text-[10px] uppercase tracking-wide rounded px-1.5 py-0.5 border border-warning/40 bg-warning/10 text-warning font-medium"
                title={`Clocked out at a store this day has no shift for. If they moved mid-shift and never clocked out and back in, the whole span is billed to ${strayOuts.map((o) => storeName(o.store_id ?? null) ?? "where it started").join(", ")} — split it with a manual clock entry before approving, or the other store pays nothing.`}
              >
                Clocked out elsewhere
              </span>
            )}
            {missingDeliveries(s) && (
              <span
                className="ml-2 max-sm:ml-0 align-middle text-[10px] uppercase tracking-wide rounded px-1.5 py-0.5 border border-warning/40 bg-warning/10 text-warning font-medium"
                title="This driver recorded no deliveries for the day. If that's wrong, correct it before approving — deliveries are paid per drop."
              >
                No deliveries
              </span>
            )}
          </p>
          <p className="text-xs text-text-muted">
            {/* A hand-entered manager day has no clock record at all, so
                "Clocked 0h" would read as a shift that paid nothing rather
                than as a round recorded after the fact. */}
            {s.kind === "manager" && s.manual_entry && s.clocked_hours === 0 ? (
              <>No clock record</>
            ) : (
              <>
                {s.auto_clocked_out ? "Assumed" : "Clocked"}{" "}
                <HoursMinsDisplay hours={s.clocked_hours} />
                {clockWindow && (
                  <span
                    className="tabular-nums"
                    title={
                      s.shifts.length > 1
                        ? `First clock-in to last clock-out across ${s.shifts.length} shifts — the gap between them is not worked time.`
                        : "Clock-in and clock-out times"
                    }
                  >
                    {" · "}
                    {clockWindow}
                  </span>
                )}
              </>
            )}
            {crossStore ? (
              <> · {dayStores.map((id) => storeName(id) ?? "—").join(" → ")}</>
            ) : (
              store && <> · {store}</>
            )}
            {s.kind === "cover" && <> · cash</>}
            {s.kind === "manager" && <> · deliveries only</>}
          </p>
          {/* The total above is the SUM of these, never last-out minus
              first-in — the gap between shifts isn't worked time. */}
          {s.shifts.length > 1 && !expanded && (
            <p className="text-[11px] text-text-subtle">{s.shifts.join(" · ")}</p>
          )}

          {/* Per-shift sign-off. This is what makes a day accumulate: approving
              the evening shift adds its hours and drops to the morning's rather
              than replacing them, and withdrawing it leaves the morning paid. */}
          {expanded && s.shiftRows.length > 0 && (
            <div className="mt-2 rounded-lg border border-border bg-bg/40 divide-y divide-border/60">
              {s.shiftRows.map((sh) => (
                <div key={sh.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                  <div className="flex-1 min-w-[10rem]">
                    <p className="text-xs text-text-primary tabular-nums">
                      {sh.label}
                      <span className="text-text-muted">
                        {" "}
                        · {formatHoursMinsWords(sh.approvedHours ?? sh.hours)}
                      </span>
                      {/* Named on every shift of a cross-store day, not only
                          where it differs from the row — "which half was
                          Hitchin" is the whole question being answered. */}
                      {crossStore && storeName(sh.storeId) && (
                        <span className="text-gold"> · {storeName(sh.storeId)}</span>
                      )}
                      {sh.approvedHours != null &&
                        Math.abs(sh.approvedHours - sh.hours) > 0.01 && (
                          <span
                            className="text-warning"
                            title={`Corrected from the clocked ${formatHoursMinsWords(sh.hours)}`}
                          >
                            {" "}
                            (adjusted)
                          </span>
                        )}
                      {sh.deliveries > 0 && (
                        <span className="text-text-muted"> · {sh.deliveries} drops</span>
                      )}
                    </p>
                  </div>
                  {sh.open ? (
                    <span className="text-[11px] text-text-subtle">On shift</span>
                  ) : isForeignShift(sh) ? (
                    <span
                      className="text-[11px] text-text-subtle"
                      title={`This shift was worked at ${storeName(sh.storeId) ?? "another store"}, which pays it from its own till. Its manager signs it off.`}
                    >
                      {sh.approved ? "Paid by " : "For "}
                      {storeName(sh.storeId) ?? "another store"}
                    </span>
                  ) : sh.approved ? (
                    <>
                      <Badge variant="success">
                        <CheckIcon size={11} />
                        Paid
                      </Badge>
                      <button
                        onClick={() => doShift(s, sh, false)}
                        disabled={busyShift === sh.id}
                        className="text-[11px] text-text-muted hover:text-danger underline-offset-2 hover:underline disabled:opacity-50"
                        title="Take this shift back off the Tuesday payout. The rest of the day stays approved."
                      >
                        {busyShift === sh.id ? "…" : "Undo"}
                      </button>
                    </>
                  ) : (
                    <>
                      <div className="flex flex-col items-end gap-0.5">
                        <HoursMinsInput
                          value={edited[shiftKey(sh)] ?? formatHoursMins(sh.hours)}
                          onChange={(next) =>
                            setEdited((p) => ({ ...p, [shiftKey(sh)]: next }))
                          }
                          invalid={invalidShiftHoursEdit(sh)}
                          hourAriaLabel={`Hours for ${s.name} on the ${sh.label} shift`}
                          minAriaLabel={`Minutes for ${s.name} on the ${sh.label} shift`}
                        />
                        {invalidShiftHoursEdit(sh) && (
                          <span className="text-[10px] text-danger">
                            Invalid — minutes above 59
                          </span>
                        )}
                      </div>
                      {s.is_driver && (
                        <div className="flex flex-wrap items-center gap-1">
                          {SHIFT_DELIVERY_FIELDS.map(([which, label, title]) => (
                            <React.Fragment key={which}>
                              <input
                                type="text"
                                inputMode="numeric"
                                value={
                                  editedDeliv[`${shiftKey(sh)}:${which}`] ??
                                  String(storedShiftDelivery(sh, which))
                                }
                                onChange={(e) =>
                                  setEditedDeliv((p) => ({
                                    ...p,
                                    [`${shiftKey(sh)}:${which}`]: deliveryDigits(
                                      e.target.value,
                                    ),
                                  }))
                                }
                                aria-label={`${title} for ${s.name} on the ${sh.label} shift`}
                                title={title}
                                className="w-12 rounded-lg border border-border bg-surface px-1.5 py-1 text-right text-xs tabular-nums outline-none focus:border-gold/60 focus:ring-2 focus:ring-gold/30"
                              />
                              <span className="text-[11px] text-text-muted">{label}</span>
                            </React.Fragment>
                          ))}
                          {(["extraShort", "extraLong"] as const)
                            .filter((w) => shiftExtraNeedsReason(sh, w))
                            .map((w) => (
                              <input
                                key={w}
                                type="text"
                                value={editedExtraReason[`${shiftKey(sh)}:${w}`] ?? ""}
                                onChange={(e) =>
                                  setEditedExtraReason((p) => ({
                                    ...p,
                                    [`${shiftKey(sh)}:${w}`]: e.target.value,
                                  }))
                                }
                                placeholder={
                                  w === "extraShort"
                                    ? "Reason for extra SD"
                                    : "Reason for extra LD"
                                }
                                aria-label={`Reason for ${
                                  w === "extraShort" ? "extra short" : "extra long"
                                } deliveries for ${s.name} on the ${sh.label} shift`}
                                className="w-full sm:w-36 rounded-lg border border-warning/50 bg-surface px-2 py-1 text-xs outline-none focus:border-gold/60 focus:ring-2 focus:ring-gold/30"
                              />
                            ))}
                        </div>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        loading={busyShift === sh.id}
                        disabled={
                          !(effShiftHours(sh) > 0) ||
                          invalidShiftHoursEdit(sh) ||
                          (s.is_driver &&
                            (shiftExtraNeedsReason(sh, "extraShort") ||
                              shiftExtraNeedsReason(sh, "extraLong")))
                        }
                        onClick={() => doShift(s, sh, true)}
                        title="Approve this shift on its own — it is added to whatever is already approved for the day, and paid by the store it was worked at."
                      >
                        Approve shift
                      </Button>
                    </>
                  )}
                </div>
              ))}
              <p className="px-3 py-2 text-[11px] text-text-subtle max-md:hidden">
                {crossStore
                  ? "This day was worked at more than one store. Each shift is approved on its own and paid by the store it was worked at — there is no whole-day figure to set."
                  : "Each shift is paid only once approved. Approving the whole day above signs off every outstanding shift at once."}
              </p>
            </div>
          )}
        </div>

        {s.approved ? (
          <div className="flex w-full sm:w-auto items-center gap-2 flex-wrap justify-start sm:justify-end [&>button:last-child]:max-sm:ml-auto">
            <Badge variant="success">
              <CheckIcon size={12} />
              {s.kind === "manager"
                ? "Deliveries approved"
                : `${formatHoursMinsWords(s.approved_hours ?? s.clocked_hours)} approved`}
            </Badge>
            {s.is_driver && (
              <span
                className="text-[11px] text-text-muted tabular-nums"
                title="Confirmed deliveries for this day — normal round, plus any extras."
              >
                {s.short_deliveries} SD · {s.long_deliveries} LD
                {(s.extra_short_deliveries > 0 || s.extra_long_deliveries > 0) && (
                  <>
                    {" "}
                    · {s.extra_short_deliveries} MS · {s.extra_long_deliveries} ML
                  </>
                )}
              </span>
            )}
            {adjusted && (
              <span
                className="text-[11px] text-warning"
                title={`Adjusted from clocked ${formatHoursMinsWords(s.clocked_hours)}`}
              >
                adj
              </span>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => doUnapprove(s)}
              loading={busy}
              className="text-text-muted hover:text-danger"
            >
              Undo
            </Button>
          </div>
        ) : onShift ? (
          /* Still working. The day's total isn't a figure anyone can type yet,
             so the finished shifts are signed off one at a time above and the
             running one waits for its clock-out. */
          <p className="w-full sm:w-52 text-[11px] text-text-subtle sm:text-right">
            {pendingShifts > 0
              ? `Still on shift — approve the ${pendingShifts === 1 ? "finished shift" : `${pendingShifts} finished shifts`} above.`
              : "Still on shift — the running shift can be approved once it ends."}
          </p>
        ) : crossStore ? (
          /* Hours and drops belong to two different tills, and there is no way
             to guess the split — the server refuses a day total outright
             (Update 224). The shift rows above carry the real controls. */
          <p className="w-full sm:w-52 text-[11px] text-text-subtle sm:text-right">
            Worked at {dayStores.length} stores — approve each shift above, so every
            store pays its own.
          </p>
        ) : isForeignDay(s) ? (
          /* Worked wholly at the other store. Shown so a manager can see it has
             been dealt with, but it is that store's money (Update 225). */
          <p className="w-full sm:w-52 text-[11px] text-text-subtle sm:text-right">
            Worked at {storeName(dayStores[0]) ?? "another store"} — its manager signs
            this day off.
          </p>
        ) : (
          <div
            className={cn(
              "flex w-full sm:w-auto items-center gap-2 flex-wrap justify-start sm:justify-end",
              mobileOpenBoxes
                ? "max-sm:grid max-sm:grid-cols-2 max-sm:rounded-xl max-sm:border max-sm:border-border max-sm:bg-bg/40 max-sm:p-2.5"
                : "max-sm:flex-nowrap",
            )}
          >
            {/* Phones: one line until a correction is needed; Edit opens the boxes. */}
            {!mobileOpenBoxes && (
              <button
                type="button"
                onClick={() => setMobileEditing((p) => [...p, key])}
                aria-label={`Edit hours${s.is_driver ? " and deliveries" : ""} for ${s.name}`}
                className="sm:hidden min-w-0 flex-1 h-10 px-3 inline-flex items-center gap-1.5 rounded-xl border border-border bg-surface text-xs text-text-subtle tabular-nums active:bg-surface-hover"
              >
                <PencilIcon size={13} className="shrink-0 text-text-muted" />
                <span className="truncate">
                  {s.kind !== "manager" && formatHoursMinsWords(effHours(s))}
                  {s.kind !== "manager" && s.is_driver && " · "}
                  {s.is_driver && (
                    <>
                      {effDeliveries(s, "short")} SD · {effDeliveries(s, "long")} LD
                      {(effDeliveries(s, "extraShort") > 0 || effDeliveries(s, "extraLong") > 0) &&
                        ` · +${effDeliveries(s, "extraShort") + effDeliveries(s, "extraLong")}`}
                    </>
                  )}
                </span>
              </button>
            )}
            {/* No hours box on a manager row: their pay is a fixed daily wage
                that this app never touches, so an editable figure here would
                imply a correction that changes nothing. */}
            {s.kind !== "manager" && (
            <div className={cn("flex flex-col items-end gap-0.5 max-sm:col-span-2 max-sm:flex-row max-sm:flex-wrap max-sm:items-center max-sm:justify-between", !mobileOpenBoxes && "max-sm:hidden")}>
              <span className="sm:hidden text-[10px] uppercase tracking-wider text-text-muted">Hours</span>
              <HoursMinsInput
                value={edited[key] ?? formatHoursMins(s.clocked_hours)}
                onChange={(next) => setEdited((p) => ({ ...p, [key]: next }))}
                invalid={invalidHoursEdit(s)}
                hourAriaLabel={`Hours for ${s.name} on ${longDate(s.event_date)}`}
                minAriaLabel={`Minutes for ${s.name} on ${longDate(s.event_date)}`}
              />
              {invalidHoursEdit(s) && (
                <span className="text-[10px] text-danger max-sm:basis-full max-sm:text-right">Invalid — minutes above 59</span>
              )}
              {!invalidHoursEdit(s) && !canSignOff(s) && (
                <span className="text-[10px] text-text-muted max-sm:basis-full max-sm:text-right">
                  Clocked under a minute — type the hours worked
                </span>
              )}
            </div>
            )}

            {/* Drivers only — everyone else is paid on hours alone, and empty
                delivery boxes on a kitchen shift are just noise. */}
            {s.is_driver && (
              <>
                <div className={cn("flex items-center gap-1 max-sm:min-w-0 [&>input]:max-sm:min-w-0 [&>input]:max-sm:flex-1 [&>input]:max-sm:h-10 [&>input]:max-sm:text-base", !mobileOpenBoxes && "max-sm:hidden")}>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={editedDeliv[`${key}:short`] ?? String(s.short_deliveries)}
                    onChange={(e) =>
                      setEditedDeliv((p) => ({
                        ...p,
                        [`${key}:short`]: deliveryDigits(e.target.value),
                      }))
                    }
                    aria-label={`Short deliveries for ${s.name} on ${longDate(s.event_date)}`}
                    title="SD — short deliveries, the normal round"
                    className={cn(
                      "w-14 rounded-lg border bg-surface px-2 py-1 text-right text-sm tabular-nums outline-none focus:border-gold/60 focus:ring-2 focus:ring-gold/30",
                      missingDeliveries(s) ? "border-warning/50" : "border-border",
                    )}
                  />
                  <span className="text-xs text-text-muted">sd</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={editedDeliv[`${key}:long`] ?? String(s.long_deliveries)}
                    onChange={(e) =>
                      setEditedDeliv((p) => ({
                        ...p,
                        [`${key}:long`]: deliveryDigits(e.target.value),
                      }))
                    }
                    aria-label={`Long deliveries for ${s.name} on ${longDate(s.event_date)}`}
                    title="LD — long deliveries, the normal round"
                    className={cn(
                      "w-14 rounded-lg border bg-surface px-2 py-1 text-right text-sm tabular-nums outline-none focus:border-gold/60 focus:ring-2 focus:ring-gold/30",
                      missingDeliveries(s) ? "border-warning/50" : "border-border",
                    )}
                  />
                  <span className="text-xs text-text-muted">ld</span>
                </div>

                {/* Extras — beyond the normal round, paid at the same per-drop
                    rate. Raising either above zero requires a reason, exactly
                    like the Rota's delivery modal, so a reason box appears
                    inline the moment that becomes true rather than after the
                    server rejects the approval. */}
                <div className={cn("flex items-center gap-1 max-sm:min-w-0 [&>input]:max-sm:min-w-0 [&>input]:max-sm:flex-1 [&>input]:max-sm:h-10 [&>input]:max-sm:text-base", !mobileOpenBoxes && "max-sm:hidden")}>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={
                      editedDeliv[`${key}:extraShort`] ?? String(s.extra_short_deliveries)
                    }
                    onChange={(e) =>
                      setEditedDeliv((p) => ({
                        ...p,
                        [`${key}:extraShort`]: deliveryDigits(e.target.value),
                      }))
                    }
                    aria-label={`Extra short deliveries for ${s.name} on ${longDate(s.event_date)}`}
                    title="MS — miscellaneous (extra) short deliveries, beyond the normal round"
                    className="w-14 rounded-lg border border-border bg-surface px-2 py-1 text-right text-sm tabular-nums outline-none focus:border-gold/60 focus:ring-2 focus:ring-gold/30"
                  />
                  <span className="text-xs text-text-muted">ms</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={
                      editedDeliv[`${key}:extraLong`] ?? String(s.extra_long_deliveries)
                    }
                    onChange={(e) =>
                      setEditedDeliv((p) => ({
                        ...p,
                        [`${key}:extraLong`]: deliveryDigits(e.target.value),
                      }))
                    }
                    aria-label={`Extra long deliveries for ${s.name} on ${longDate(s.event_date)}`}
                    title="ML — miscellaneous (extra) long deliveries, beyond the normal round"
                    className="w-14 rounded-lg border border-border bg-surface px-2 py-1 text-right text-sm tabular-nums outline-none focus:border-gold/60 focus:ring-2 focus:ring-gold/30"
                  />
                  <span className="text-xs text-text-muted">ml</span>
                </div>

                {/* Two independent boxes, not one shared one — extra short and
                    extra long can each be raised with a DIFFERENT reason, and
                    a single box could only ever satisfy one of them, leaving
                    Approve stuck disabled if both were raised at once. */}
                {extraNeedsReason(s, "extraShort") && (
                  <input
                    type="text"
                    value={editedExtraReason[`${key}:extraShort`] ?? ""}
                    onChange={(e) =>
                      setEditedExtraReason((p) => ({
                        ...p,
                        [`${key}:extraShort`]: e.target.value,
                      }))
                    }
                    placeholder="Reason for extra SD"
                    aria-label={`Reason for extra short deliveries for ${s.name} on ${longDate(s.event_date)}`}
                    className="w-full sm:w-36 max-sm:col-span-2 max-sm:h-10 max-sm:text-sm rounded-lg border border-warning/50 bg-surface px-2 py-1 text-xs outline-none focus:border-gold/60 focus:ring-2 focus:ring-gold/30"
                  />
                )}
                {extraNeedsReason(s, "extraLong") && (
                  <input
                    type="text"
                    value={editedExtraReason[`${key}:extraLong`] ?? ""}
                    onChange={(e) =>
                      setEditedExtraReason((p) => ({
                        ...p,
                        [`${key}:extraLong`]: e.target.value,
                      }))
                    }
                    placeholder="Reason for extra LD"
                    aria-label={`Reason for extra long deliveries for ${s.name} on ${longDate(s.event_date)}`}
                    className="w-full sm:w-36 max-sm:col-span-2 max-sm:h-10 max-sm:text-sm rounded-lg border border-warning/50 bg-surface px-2 py-1 text-xs outline-none focus:border-gold/60 focus:ring-2 focus:ring-gold/30"
                  />
                )}
              </>
            )}

            {canFoldBoxes && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setMobileEditing((p) => p.filter((k) => k !== key))}
                className="sm:hidden max-sm:min-h-11"
              >
                Done
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              onClick={() => doApprove(s)}
              loading={busy}
              className={
                !mobileOpenBoxes
                  ? "max-sm:shrink-0 max-sm:h-10 max-sm:px-5"
                  : canFoldBoxes
                    ? "max-sm:min-h-11"
                    : "max-sm:col-span-2 max-sm:min-h-11"
              }
              disabled={
                !canSignOff(s) ||
                (s.kind !== "manager" && !(effHours(s) > 0)) ||
                (s.is_driver &&
                  (extraNeedsReason(s, "extraShort") || extraNeedsReason(s, "extraLong")))
              }
            >
              Approve
            </Button>
          </div>
        )}
      </div>
    );
  }

  const selRel = relLabel(selectedDate, todayISO);

  return (
    <div className="flex flex-col gap-5">
      {/* Controls */}
      <div className="flex flex-col lg:flex-row lg:flex-wrap lg:items-end lg:justify-between gap-3">
        <div className="flex items-end gap-2 min-w-0">
          <DatePicker
            label="Approve day"
            value={selectedDate}
            onChange={(v) => setSelectedDate(v || todayISO)}
            max={todayISO}
            containerClassName="flex-1 min-w-0 sm:flex-none sm:w-44"
          />
          <div className="flex items-center gap-1 pb-0.5">
            <Button
              variant="secondary"
              size="icon"
              onClick={() => shiftDay(-1)}
              aria-label="Previous day"
            >
              <ChevronLeftIcon size={16} />
            </Button>
            <Button
              variant="secondary"
              size="icon"
              onClick={() => shiftDay(1)}
              disabled={selectedDate >= todayISO}
              aria-label="Next day"
            >
              <ChevronRightIcon size={16} />
            </Button>
            {selectedDate !== todayISO && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setSelectedDate(todayISO)}
              >
                Today
              </Button>
            )}
          </div>
        </div>

        <div className="md:hidden flex items-center gap-2">
          <button
            type="button"
            aria-pressed={hideApproved}
            onClick={() => setHideApproved(!hideApproved)}
            className={
              "h-9 px-3 rounded-full border text-sm font-medium inline-flex items-center gap-1.5 transition-colors " +
              (hideApproved
                ? "border-gold/50 bg-gold/15 text-gold"
                : "border-border bg-surface text-text-subtle")
            }
          >
            {hideApproved && <CheckIcon size={14} />}
            Hide approved
          </button>
          <span className="flex-1" />
          <ActionMenu
            title={`Add an entry for ${longDate(selectedDate)}`}
            label="Add entry"
            actions={[
              {
                label: "Missed employee entry",
                description: "A shift someone forgot to clock",
                icon: <PlusIcon size={18} />,
                hidden: manualCandidates.length === 0,
                onSelect: () => setShowAddMissed("employee"),
              },
              {
                label: "Cover driver entry",
                description: "A day a cover driver forgot to clock",
                icon: <PlusIcon size={18} />,
                hidden: !(coverManualCandidates.length > 0 && onCoverApprove),
                onSelect: () => setShowAddMissed("cover_driver"),
              },
              {
                label: "Manager deliveries",
                description: "Drops a manager covered, no clock times",
                icon: <PlusIcon size={18} />,
                hidden: !(managerManualCandidates.length > 0 && onManagerApprove),
                onSelect: () => setShowAddMissed("manager"),
              },
            ]}
          >
            <PlusIcon size={16} />
            Add entry
          </ActionMenu>
        </div>

        <div className="max-md:hidden flex flex-wrap items-center gap-2 sm:gap-3 lg:pb-2">
          <label className="flex items-center gap-2 text-sm text-text-subtle cursor-pointer select-none w-full sm:w-auto">
            <input
              type="checkbox"
              checked={hideApproved}
              onChange={(e) => setHideApproved(e.target.checked)}
              className="h-4 w-4 rounded border-border accent-gold"
            />
            Hide approved
          </label>
          {manualCandidates.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              className="flex-1 min-w-[9.5rem] sm:flex-none"
              onClick={() => setShowAddMissed("employee")}
              title="Record a shift an employee forgot to clock in for — a second shift on a day they already worked, or the clock-out for one still running"
            >
              Add missed entry
            </Button>
          )}
          {coverManualCandidates.length > 0 && onCoverApprove && (
            <Button
              size="sm"
              variant="outline"
              className="flex-1 min-w-[9.5rem] sm:flex-none"
              onClick={() => setShowAddMissed("cover_driver")}
              title="Record a day for a cover driver who forgot to clock in"
            >
              Add cover entry
            </Button>
          )}
          {managerManualCandidates.length > 0 && onManagerApprove && (
            <Button
              size="sm"
              variant="outline"
              className="flex-1 min-w-[9.5rem] sm:flex-none"
              onClick={() => setShowAddMissed("manager")}
              title="Record deliveries a manager covered — no clock times, only the drops they're paid for"
            >
              Add manager entry
            </Button>
          )}
        </div>
      </div>

      {/* Selected day */}
      <section id="approval-selected-day" className="rounded-xl border border-border bg-surface scroll-mt-20">
        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-3 px-4 py-3 border-b border-border">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-text-primary break-words">
              {selRel ? `${selRel} · ` : ""}
              {longDate(selectedDate)}
            </h3>
            <p className="text-xs text-text-muted mt-0.5">
              {selectedRows.length === 0 ? (
                "No one clocked in"
              ) : pendingCount === 0 ? (
                <span className="text-success">All {approvedCount} approved ✓</span>
              ) : (
                <>
                  {approvedCount} approved · {pendingCount} pending
                </>
              )}
            </p>
          </div>
          {bulkCount > 0 && (
            <div className="flex flex-col items-stretch sm:items-end gap-1 w-full sm:w-auto">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => doApproveDate(selectedDate, selectedRows)}
                loading={busyDate === selectedDate}
                iconLeft={<CheckIcon size={16} />}
                className="w-full sm:w-auto"
              >
                Approve all {bulkCount}
              </Button>
              {pendingCount > bulkCount && (
                <span className="text-[11px] text-text-subtle sm:text-right">
                  {pendingCount - bulkCount} more to approve shift by shift
                </span>
              )}
            </div>
          )}
        </div>

        {selectedRows.length === 0 ? (
          <div className="p-4">
            <EmptyState
              icon={<ClockIcon />}
              title="No clocked hours"
              description="No completed clock-in/out sessions for this day. Try another date."
            />
          </div>
        ) : visibleSelected.length === 0 ? (
          <p className="px-4 py-6 text-sm text-text-muted text-center">
            All hours for this day are approved. Un-tick “Hide approved” to review them.
          </p>
        ) : (
          <div className="px-3 sm:px-4 divide-y divide-border/60">
            {visibleSelected.map((s) => renderRow(s))}
          </div>
        )}
      </section>

      {/* Other dates still needing approval */}
      {otherPendingByDate.length > 0 && (
        <section className="rounded-xl border border-warning/30 bg-warning/5 p-3 sm:p-4 flex flex-col gap-3">
          <div className="flex items-center gap-2 text-warning">
            <AlertIcon size={16} />
            <p className="text-sm font-medium">
              {totalOtherPending} clocked day
              {totalOtherPending === 1 ? "" : "s"} on{" "}
              {otherPendingByDate.length} other date
              {otherPendingByDate.length === 1 ? "" : "s"} still need approval
            </p>
          </div>

          {otherPendingByDate.map(([date, rows]) => {
            const rel = relLabel(date, todayISO);
            return (
              <div
                key={date}
                className="rounded-lg border border-border bg-surface"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-border">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedDate(date);
                      // Phones list these dates without their rows, so opening one jumps up to it.
                      if (window.matchMedia("(max-width: 767px)").matches) {
                        document
                          .getElementById("approval-selected-day")
                          ?.scrollIntoView({ behavior: "smooth", block: "start" });
                      }
                    }}
                    className="text-left text-sm font-medium text-text-primary hover:text-gold transition-colors"
                    title="Open this day"
                  >
                    {rel ? `${rel} · ` : ""}
                    {longDate(date)}{" "}
                    <span className="text-text-muted font-normal">
                      ({rows.length})
                    </span>
                  </button>
                  {rows.filter((r) => isDayApprovable(r)).length > 0 && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => doApproveDate(date, rows)}
                      loading={busyDate === date}
                      iconLeft={<CheckIcon size={16} />}
                      className="w-full sm:w-auto"
                    >
                      Approve all {rows.filter((r) => isDayApprovable(r)).length}
                    </Button>
                  )}
                </div>
                <p className="md:hidden px-3 py-2 text-xs text-text-muted truncate">
                  {rows.map((r) => r.name).join(", ")}
                </p>
                <div className="px-3 divide-y divide-border/60 max-md:hidden">
                  {rows.map((s) => renderRow(s))}
                </div>
              </div>
            );
          })}
        </section>
      )}

      {showAddMissed === "manager" && (
        <ManagerDeliveryEntryModal
          eventDate={selectedDate}
          candidates={managerManualCandidates}
          stores={canChooseStore || entryStoreId ? entryStores ?? stores : undefined}
          defaultStoreId={entryStoreId}
          onClose={() => setShowAddMissed(null)}
          onSaved={() => {
            setShowAddMissed(null);
            onManualSaved?.();
          }}
        />
      )}

      {(showAddMissed === "employee" || showAddMissed === "cover_driver") && (
        <ManualClockEntryModal
          mode={showAddMissed}
          eventDate={selectedDate}
          candidates={
            showAddMissed === "cover_driver" ? coverManualCandidates : manualCandidates
          }
          stores={canChooseStore || entryStoreId ? entryStores ?? stores : undefined}
          defaultStoreId={entryStoreId}
          requireClockOut
          title={
            showAddMissed === "cover_driver"
              ? "Add missed cover driver entry"
              : "Add missed entry"
          }
          onClose={() => setShowAddMissed(null)}
          onSaved={() => {
            setShowAddMissed(null);
            onManualSaved?.();
          }}
        />
      )}
    </div>
  );
}
