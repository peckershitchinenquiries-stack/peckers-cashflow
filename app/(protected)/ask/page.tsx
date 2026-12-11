import { PageHeader } from "@/components/layout/PageHeader";
import { AskView } from "@/components/ask/AskView";
import { requireRole } from "@/lib/supabase-server";
import { listBriefs, type BriefSummary } from "@/lib/analyst/ask/chats";
import { getAskSettings, getProviderModel } from "@/lib/analyst/ask/config";
import { PROVIDER_LABEL } from "@/lib/ai/errors";
import { quickMenu } from "@/lib/analyst/ask/quick-answers";
import { weekContext } from "@/lib/analyst/ask/prompts";

export const dynamic = "force-dynamic";

export default async function AskPage() {
  await requireRole(["admin"]);
  let briefs: BriefSummary[] = [];
  let providerLabel: string | null = null;
  let loadError: string | null = null;
  try {
    const [b, settings] = await Promise.all([listBriefs(), getAskSettings()]);
    briefs = b;
    if (settings.activeProvider) {
      const model = await getProviderModel(settings.activeProvider);
      providerLabel = `${PROVIDER_LABEL[settings.activeProvider]} · ${model}`;
    }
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
