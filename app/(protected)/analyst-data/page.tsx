import { PageHeader } from "@/components/layout/PageHeader";
import { requireRole } from "@/lib/supabase-server";
import { ANALYST_TOOLS } from "@/lib/analyst/data";
import { AnalystDataTester } from "@/components/analyst/AnalystDataTester";
import { AnalystSqlConsole } from "@/components/analyst/AnalystSqlConsole";

export const dynamic = "force-dynamic";

export default async function AnalystDataPage() {
  await requireRole(["admin"]);
  const tools = ANALYST_TOOLS.flatMap(({ name, description, input }) =>
    input === "range" || input === "week" || input === "store" ? [{ name, description, input }] : [],
  );
  return (
    <div>
      <PageHeader
        title="Analyst data"
        description="The read-only figures the AI Analyst will be able to ask for. Check them against the Weekly Report and the VM dashboards."
      />
      <div className="space-y-8">
        <AnalystDataTester tools={tools} />
        <AnalystSqlConsole />
      </div>
    </div>
  );
}
