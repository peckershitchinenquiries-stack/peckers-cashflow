import { PageHeader } from "@/components/layout/PageHeader";
import { AskView } from "@/components/ask/AskView";
import { requireRole } from "@/lib/supabase-server";
import { listBriefs, type BriefSummary } from "@/lib/analyst/ask/chats";
import { analystModelLabel } from "@/lib/analyst/ask/config";
import { quickMenu } from "@/lib/analyst/ask/quick-answers";
import { weekContext } from "@/lib/analyst/ask/prompts";

export const dynamic = "force-dynamic";

export default async function AskPage() {
  await requireRole(["admin"]);
  let briefs: BriefSummary[] = [];
  const providerLabel = analystModelLabel();
  let loadError: string | null = null;
  try {
    briefs = await listBriefs();
  } catch (err) {
    loadError = err instanceof Error ? err.message : String(err);
  }
  return (
    <div>
      <PageHeader title="Ask" description="The AI Analyst: chat about the business, and saved weekly briefs." />
      <AskView initialBriefs={briefs} briefWeek={weekContext().lastWorkWeek.start} loadError={loadError} providerLabel={providerLabel} quickQuestions={quickMenu()} />
    </div>
  );
}
