import { PageHeader } from "@/components/layout/PageHeader";
import { Card, CardHeader, CardTitle, CardDescription } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { LogoutIcon } from "@/components/ui/icons";
import { requireRole } from "@/lib/supabase-server";
import { signOutAction } from "@/app/actions/auth";
import { NativeSignOutToken } from "@/components/auth/NativeSignOutToken";
import { AppearanceCard } from "@/components/settings/AppearanceCard";
import { ChangePasswordCard } from "@/components/employee/ChangePasswordCard";

export const dynamic = "force-dynamic";

export default async function EmployeeSettingsPage() {
  const user = await requireRole(["employee"]);

  return (
    <>
      <PageHeader title="Settings" description="Your password and preferences." />
      <div className="flex flex-col gap-5">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <AppearanceCard />
          <Card>
            <CardHeader>
              <CardTitle>Your Account</CardTitle>
              <CardDescription>Signed-in as</CardDescription>
            </CardHeader>
            <dl className="grid grid-cols-3 gap-y-3 text-sm">
              <dt className="text-text-muted">Name</dt>
              <dd className="col-span-2 text-text-primary">{user.allowed?.name || "—"}</dd>
              <dt className="text-text-muted">Username</dt>
              <dd className="col-span-2 text-text-primary">{user.allowed?.username || "—"}</dd>
            </dl>
            <form action={signOutAction} className="mt-6 flex flex-col sm:flex-row gap-3">
              <input type="hidden" name="portal" value="employee" />
              <NativeSignOutToken portal="employee" />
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
        <ChangePasswordCard />
      </div>
    </>
  );
}
