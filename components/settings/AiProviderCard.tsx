"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Card, CardHeader, CardTitle, CardDescription } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input, Textarea } from "@/components/ui/Input";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/utils";
import {
  removeProviderKeyAction,
  saveAskSettingsAction,
  saveProviderKeyAction,
  saveProviderModelAction,
  setActiveProviderAction,
  testProviderAction,
} from "@/app/actions/analyst-ask";
import type { AskSettings, ProviderView } from "@/lib/analyst/ask/config";
import { PROVIDER_MODELS } from "@/lib/ai/models";
import type { ProviderId } from "@/lib/ai/types";

export type AiProviderCardData =
  | { state: "ok"; providers: ProviderView[]; settings: AskSettings }
  | { state: "error"; message: string };

const LABEL: Record<ProviderId, string> = { anthropic: "Claude", openai: "OpenAI", gemini: "Gemini" };
const KEY_HINT: Record<ProviderId, string> = {
  anthropic: "From console.anthropic.com → API keys (starts sk-ant-).",
  openai: "From platform.openai.com → API keys (starts sk-).",
  gemini: "From aistudio.google.com → API keys, on a billing-enabled project.",
};

function when(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleString("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

function ProviderRow({ view, active }: { view: ProviderView; active: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [key, setKey] = React.useState("");
  const [model, setModel] = React.useState(view.model);
  const [busy, setBusy] = React.useState<null | "key" | "model" | "remove" | "test">(null);
  const listId = `models-${view.provider}`;

  React.useEffect(() => setModel(view.model), [view.model]);

  async function saveKey() {
    setBusy("key");
    const res = await saveProviderKeyAction(view.provider, key, model);
    setBusy(null);
    if (!res.ok) return toast.error(res.error);
    setKey("");
    toast.success(`${LABEL[view.provider]} key saved`);
    router.refresh();
  }

  async function saveModel() {
    setBusy("model");
    const res = await saveProviderModelAction(view.provider, model);
    setBusy(null);
    if (!res.ok) return toast.error(res.error);
    toast.success(`${LABEL[view.provider]} model set to ${model}`);
    router.refresh();
  }

  async function remove() {
    if (!window.confirm(`Remove the ${LABEL[view.provider]} key? Ask stops working on ${LABEL[view.provider]} until a new key is saved.`)) return;
    setBusy("remove");
    const res = await removeProviderKeyAction(view.provider);
    setBusy(null);
    if (!res.ok) return toast.error(res.error);
    toast.success("Key removed");
    router.refresh();
  }

  async function test() {
    setBusy("test");
    const res = await testProviderAction(view.provider);
    setBusy(null);
    if (!res.ok) toast.error(res.error);
    else toast.success(`${LABEL[view.provider]} OK — ${res.model} answered`);
    router.refresh();
  }

  return (
    <div className={cn("rounded-xl border p-4 flex flex-col gap-3", active ? "border-gold/50 bg-gold/5" : "border-border")}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-text-primary">{LABEL[view.provider]}</span>
        {active && <Badge variant="gold">Active</Badge>}
        {view.hasKey ? <Badge variant="neutral">Key {view.keyMask}</Badge> : <Badge variant="warning">No key</Badge>}
        {view.lastTestedAt && (
          <Badge variant={view.lastTestOk ? "success" : "danger"}>
            {view.lastTestOk ? "Test passed" : "Test failed"} · {when(view.lastTestedAt)}
          </Badge>
        )}
      </div>

      {view.provider === "gemini" && (
        <p className="text-xs text-warning">
          Use a paid, billing-enabled Gemini key only. A free-tier key may let Google train on the data, and must never be used with Xero data.
        </p>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="flex items-end gap-2">
          <Input
            label={view.hasKey ? "Replace API key" : "API key"}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={view.hasKey ? "Paste a new key to replace it" : "Paste the key"}
            hint={KEY_HINT[view.provider]}
            containerClassName="flex-1"
          />
          <Button size="md" onClick={saveKey} loading={busy === "key"} disabled={!key.trim() || busy !== null} className="mb-6">
            Save
          </Button>
        </div>
        <div className="flex items-end gap-2">
          <Input
            label="Model"
            list={listId}
            value={model}
            onChange={(e) => setModel(e.target.value)}
            hint={`Default ${PROVIDER_MODELS[view.provider].default}`}
            containerClassName="flex-1"
          />
          <datalist id={listId}>
            {PROVIDER_MODELS[view.provider].options.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <Button variant="secondary" onClick={saveModel} loading={busy === "model"} disabled={model.trim() === view.model || !model.trim() || busy !== null} className="mb-6">
            Set
          </Button>
        </div>
      </div>

      {view.lastTestOk === false && view.lastTestError && <p className="text-xs text-danger break-words">{view.lastTestError}</p>}

      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={test} loading={busy === "test"} disabled={!view.hasKey || busy !== null}>
          Test
        </Button>
        {view.hasKey && (
          <Button variant="danger" size="sm" onClick={remove} loading={busy === "remove"} disabled={busy !== null}>
            Remove key
          </Button>
        )}
      </div>
    </div>
  );
}

export function AiProviderCard({ data }: { data: AiProviderCardData }) {
  const router = useRouter();
  const toast = useToast();
  const settings = data.state === "ok" ? data.settings : null;
  const [brief, setBrief] = React.useState(settings?.businessBrief ?? "");
  const [cost, setCost] = React.useState(settings?.dailyCostCapUsd == null ? "" : String(settings.dailyCostCapUsd));
  const [tokens, setTokens] = React.useState(settings?.dailyTokenCap == null ? "" : String(settings.dailyTokenCap));
  const [hourly, setHourly] = React.useState(String(settings?.perAdminHourlyCap ?? 30));
  const [busy, setBusy] = React.useState<null | "active" | "save">(null);

  if (data.state === "error") {
    return (
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <CardTitle>AI provider</CardTitle>
            <Badge variant="danger">Error</Badge>
          </div>
          <CardDescription>Keys and settings for Ask, the AI Analyst.</CardDescription>
        </CardHeader>
        <p className="text-sm text-danger break-words">{data.message}</p>
      </Card>
    );
  }

  const active = data.settings.activeProvider;

  async function choose(p: ProviderId | null) {
    setBusy("active");
    const res = await setActiveProviderAction(p);
    setBusy(null);
    if (!res.ok) return toast.error(res.error);
    toast.success(p ? `Ask now uses ${LABEL[p]}` : "Ask is switched off");
    router.refresh();
  }

  async function saveSettings() {
    setBusy("save");
    const res = await saveAskSettingsAction({ businessBrief: brief, dailyCostCapUsd: cost, dailyTokenCap: tokens, perAdminHourlyCap: hourly });
    setBusy(null);
    if (!res.ok) return toast.error(res.error);
    toast.success("Ask settings saved");
    router.refresh();
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2">
          <CardTitle>AI provider</CardTitle>
          {active ? <Badge variant="gold">{LABEL[active]}</Badge> : <Badge variant="neutral">Off</Badge>}
        </div>
        <CardDescription>
          Keys and settings for Ask, the AI Analyst. Keys are stored encrypted and never shown again after saving.
        </CardDescription>
      </CardHeader>

      <div className="flex flex-col gap-5">
        <div>
          <p className="text-sm font-medium text-text-subtle mb-2">Active provider</p>
          <div className="flex flex-wrap gap-2">
            {data.providers.map((p) => (
              <Button
                key={p.provider}
                size="sm"
                variant={active === p.provider ? "primary" : "secondary"}
                disabled={!p.hasKey || busy !== null}
                onClick={() => choose(p.provider)}
                title={p.hasKey ? undefined : "Save a key first"}
              >
                {LABEL[p.provider]}
              </Button>
            ))}
            <Button size="sm" variant={active === null ? "primary" : "ghost"} disabled={busy !== null} onClick={() => choose(null)}>
              Off
            </Button>
          </div>
          <p className="text-xs text-text-muted mt-2">Switching takes effect on the next question, so the same question can be compared across providers.</p>
        </div>

        <div className="flex flex-col gap-3">
          {data.providers.map((p) => (
            <ProviderRow key={p.provider} view={p} active={active === p.provider} />
          ))}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Input
            label="Daily spend cap (USD)"
            inputMode="decimal"
            value={cost}
            onChange={(e) => setCost(e.target.value)}
            hint="Estimated, all admins. Blank = no cap."
          />
          <Input
            label="Daily token cap"
            inputMode="numeric"
            value={tokens}
            onChange={(e) => setTokens(e.target.value)}
            hint="All admins. Blank = no cap."
          />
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
          <Button onClick={saveSettings} loading={busy === "save"} disabled={busy !== null}>
            Save Ask settings
          </Button>
        </div>
      </div>
    </Card>
  );
}
