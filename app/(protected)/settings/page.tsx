import { PageHeader } from "@/components/layout/PageHeader";
import { Card, CardHeader, CardTitle, CardDescription } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { LogoutIcon } from "@/components/ui/icons";
import { createServerSupabase, requireRole } from "@/lib/supabase-server";
import { signOutAction } from "@/app/actions/auth";
import { AllowedUsersAdmin } from "@/components/settings/AllowedUsersAdmin";
import { AppearanceCard } from "@/components/settings/AppearanceCard";
import { StoresAdmin } from "@/components/settings/StoresAdmin";
import { AuditLogList } from "@/components/settings/AuditLogList";
import { GeofenceFailuresList } from "@/components/settings/GeofenceFailuresList";
import { CashFlowSettingsCard } from "@/components/settings/CashFlowSettingsCard";
import { ShiftTimesSettingsCard } from "@/components/settings/ShiftTimesSettingsCard";
import { WeeklyReportSettingsCard } from "@/components/settings/WeeklyReportSettingsCard";
import { ChangePasswordCard } from "@/components/employee/ChangePasswordCard";
import { getAppSettings } from "@/app/actions/settings";
import { XeroConnectionCard, type XeroCardStatus, type XeroCardSync } from "@/components/settings/XeroConnectionCard";
import { getXeroStatus } from "@/lib/integrations/xero";
import { getXeroSyncSummary } from "@/lib/integrations/xero-sync";
import { AskSettingsCard, type AskSettingsCardData } from "@/components/settings/AskSettingsCard";
import { getAskSettings } from "@/lib/analyst/ask/config";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const user = await requireRole(["admin"]);
  const supabase = createServerSupabase();
  const settings = await getAppSettings();
  // The Xero card reads the Pro project; a failure there must not take Settings down.
  const xeroStatus: XeroCardStatus = await getXeroStatus().catch((err: unknown) => ({
    state: "error" as const,
    message: err instanceof Error ? err.message : String(err),
  }));
  const xeroSync: XeroCardSync | null =
    xeroStatus.state === "connected"
      ? await getXeroSyncSummary().catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }))
      : null;

  // Same rule as the Xero card: the Pro project being unreachable must not take Settings down.
  const askSettings: AskSettingsCardData = await getAskSettings()
    .then((loaded) => ({ state: "ok" as const, settings: loaded }))
    .catch((err: unknown) => ({ state: "error" as const, message: err instanceof Error ? err.message : String(err) }));

  const [storesRes, adminsRes, auditRes, geofenceFailuresRes] = await Promise.all([
    supabase.from("stores").select("*").order("name"),
    supabase
      .from("allowed_users")
      .select("*")
      .eq("role", "admin")
      .order("created_at"),
    supabase
      .from("audit_log")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(50),
    supabase
      .from("geofence_failures")
      .select("*")
      .order("occurred_at", { ascending: false })
      .limit(50),
  ]);

  return (
    <>
      <PageHeader title="Settings" description="Account, stores, admin users, and audit log." />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <AppearanceCard />

        <Card>
          <CardHeader>
            <CardTitle>Your Account</CardTitle>
            <CardDescription>Signed-in details</CardDescription>
          </CardHeader>
          <dl className="grid grid-cols-3 gap-y-3 text-sm">
            <dt className="text-text-muted">Name</dt>
            <dd className="col-span-2 text-text-primary">
              {user.allowed?.name || "—"}
            </dd>
            <dt className="text-text-muted">Email</dt>
            <dd className="col-span-2 text-text-primary break-all">{user.email}</dd>
            <dt className="text-text-muted">Role</dt>
            <dd className="col-span-2">
              <Badge variant="gold">{user.allowed?.role || "—"}</Badge>
            </dd>
          </dl>

          <form action={signOutAction} className="mt-6 flex flex-col sm:flex-row gap-3">
            <input type="hidden" name="portal" value="admin" />
            <Button
              type="submit"
              variant="danger"
              iconLeft={<LogoutIcon size={16} />}
              className="w-full sm:w-auto"
            >
              Sign Out
            </Button>
            <Button
              type="submit"
              name="scope"
              value="global"
              variant="outline"
              className="w-full sm:w-auto"
            >
              Sign out of all devices
            </Button>
          </form>
        </Card>
      </div>

      <div className="mt-6">
        <ChangePasswordCard />
      </div>

      <div className="mt-6 flex flex-col gap-5">
        <CashFlowSettingsCard initial={settings} />
        <WeeklyReportSettingsCard initial={settings} />
        <XeroConnectionCard status={xeroStatus} sync={xeroSync} />
        <AskSettingsCard data={askSettings} />
        <ShiftTimesSettingsCard stores={storesRes.data ?? []} />
        <StoresAdmin stores={storesRes.data ?? []} />
        <GeofenceFailuresList entries={geofenceFailuresRes.data ?? []} />
        <AllowedUsersAdmin
          initialUsers={adminsRes.data ?? []}
          currentUserEmail={user.email}
        />
        <AuditLogList entries={auditRes.data ?? []} />
      </div>
    </>
  );
}
