import { PageHeader } from "@/components/layout/PageHeader";
import { requireRole } from "@/lib/supabase-server";
import { ANALYST_TOOLS } from "@/lib/analyst/data";
import { AnalystDataTester } from "@/components/analyst/AnalystDataTester";

export const dynamic = "force-dynamic";

export default async function AnalystDataPage() {
  await requireRole(["admin"]);
  const tools = ANALYST_TOOLS.map(({ name, description, input }) => ({ name, description, input }));
  return (
    <div>
      <PageHeader
        title="Analyst data"
        description="The read-only figures the AI Analyst will be able to ask for. Check them against the Weekly Report and the VM dashboards."
      />
      <AnalystDataTester tools={tools} />
    </div>
  );
}
