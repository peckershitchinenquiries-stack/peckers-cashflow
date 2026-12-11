"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Card, CardHeader, CardTitle, CardDescription } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input, Textarea } from "@/components/ui/Input";
import { useToast } from "@/components/ui/Toast";
import { saveAskSettingsAction } from "@/app/actions/analyst-ask";
import type { AskSettings } from "@/lib/analyst/ask/config";

export type AskSettingsCardData = { state: "ok"; settings: AskSettings } | { state: "error"; message: string };

export function AskSettingsCard({ data }: { data: AskSettingsCardData }) {
  const router = useRouter();
  const toast = useToast();
  const settings = data.state === "ok" ? data.settings : null;
  const [brief, setBrief] = React.useState(settings?.businessBrief ?? "");
  const [hourly, setHourly] = React.useState(String(settings?.perAdminHourlyCap ?? 30));
  const [busy, setBusy] = React.useState(false);

  if (data.state === "error") {
    return (
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <CardTitle>Ask</CardTitle>
            <Badge variant="danger">Error</Badge>
          </div>
          <CardDescription>Limits and business context for Ask, the AI Analyst.</CardDescription>
        </CardHeader>
        <p className="text-sm text-danger break-words">{data.message}</p>
      </Card>
    );
  }

  async function saveSettings() {
    setBusy(true);
    const res = await saveAskSettingsAction({ businessBrief: brief, perAdminHourlyCap: hourly });
    setBusy(false);
    if (!res.ok) return toast.error(res.error);
    toast.success("Ask settings saved");
    router.refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Ask</CardTitle>
        <CardDescription>Limits and business context for Ask, the AI Analyst.</CardDescription>
      </CardHeader>

      <div className="flex flex-col gap-5">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Input
            label="Questions per admin per hour"
            inputMode="numeric"
            value={hourly}
            onChange={(e) => setHourly(e.target.value)}
          />
        </div>

        <Textarea
          label="Business brief"
          rows={6}
          value={brief}
          onChange={(e) => setBrief(e.target.value)}
          placeholder="Context the analyst should always know: opening hours, targets, what good looks like, anything unusual this season…"
          hint="Added to every Ask conversation and weekly brief."
        />

        <div>
          <Button onClick={saveSettings} loading={busy} disabled={busy}>
            Save Ask settings
          </Button>
        </div>
      </div>
    </Card>
  );
}
