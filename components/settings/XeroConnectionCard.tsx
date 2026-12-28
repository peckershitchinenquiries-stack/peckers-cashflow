"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Card, CardHeader, CardTitle, CardDescription } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import {
  createXeroConnectLinkAction,
  disconnectXeroAction,
  previewXeroDataAction,
  testXeroConnectionAction,
} from "@/app/actions/xero";
import type { XeroStatus } from "@/lib/integrations/xero";
import type { XeroPreview } from "@/lib/integrations/xero-preview";
import type { XeroSyncSummary } from "@/lib/integrations/xero-sync";
import { XeroPreviewPanel } from "@/components/settings/XeroPreviewPanel";

export type XeroCardStatus = XeroStatus | { state: "error"; message: string };
export type XeroCardSync = XeroSyncSummary | { error: string };

const RUN_STATUS: Record<NonNullable<XeroSyncSummary["lastRun"]>["status"], { label: string; variant: "success" | "warning" | "danger" | "neutral" }> = {
  success: { label: "Succeeded", variant: "success" },
  partial: { label: "Partly done", variant: "warning" },
  running: { label: "Running", variant: "neutral" },
  failed: { label: "Failed", variant: "danger" },
};

function formatWhen(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("en-GB", {
    timeZone: "Europe/London",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function XeroConnectionCard({ status, sync }: { status: XeroCardStatus; sync?: XeroCardSync | null }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = React.useState<null | "link" | "test" | "disconnect" | "preview">(null);
  const [link, setLink] = React.useState<{ url: string; expiresAt: string } | null>(null);
  const [preview, setPreview] = React.useState<XeroPreview | null>(null);

  async function createLink() {
    if (status.state === "connected" && !window.confirm("Xero is already connected. If the same Xero login approves this link, the organisation it picks is added. If a different login approves it, that login replaces the current connection. Create a link anyway?")) return;
    setBusy("link");
    const res = await createXeroConnectLinkAction();
    setBusy(null);
    if (!res.ok) return toast.error(res.error);
    setLink({ url: res.url, expiresAt: res.expiresAt });
    router.refresh();
  }

  async function copyLink() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      toast.success("Link copied");
    } catch {
      toast.error("Couldn't copy — select the link and copy it manually");
    }
  }

  async function test() {
    setBusy("test");
    const res = await testXeroConnectionAction();
    setBusy(null);
    if (!res.ok) toast.error(res.error);
    else toast.success(`Xero OK: ${res.tenants.join(", ")}`);
    router.refresh();
  }

  async function loadPreview() {
    setBusy("preview");
    const res = await previewXeroDataAction();
    setBusy(null);
    if (!res.ok) return toast.error(res.error);
    setPreview(res.preview);
  }

  async function disconnect() {
    if (!window.confirm("Disconnect Xero? PMS will stop reading Xero data until the owner approves a new link.")) return;
    setBusy("disconnect");
    const res = await disconnectXeroAction();
    setBusy(null);
    if (!res.ok) return toast.error(res.error);
    setPreview(null);
    toast.success(res.revokedAtXero ? "Xero disconnected" : "Disconnected in PMS. Xero didn't confirm, so also check Connected apps in Xero.");
    router.refresh();
  }

  const badge =
    status.state === "connected"
      ? status.lastError || status.missingTenantIds.length > 0
        ? <Badge variant="warning">Needs attention</Badge>
        : <Badge variant="success">Connected</Badge>
      : status.state === "not_connected"
        ? <Badge variant="neutral">Not connected</Badge>
        : <Badge variant="danger">{status.state === "error" ? "Error" : "Not configured"}</Badge>;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2">
          <CardTitle>Xero</CardTitle>
          {badge}
        </div>
        <CardDescription>
          Read-only access to Peckers&apos; accounts for the AI Analyst. The Xero owner approves it from a one-time link.
        </CardDescription>
      </CardHeader>

      {status.state === "not_configured" && (
        <p className="text-sm text-text-muted">
          Add these server environment variables in Vercel, then redeploy:{" "}
          <span className="font-mono text-text-primary break-all">{status.missing.join(", ")}</span>
        </p>
      )}

      {status.state === "error" && (
        <p className="text-sm text-danger break-words">Couldn&apos;t read the Xero connection: {status.message}</p>
      )}

      {status.state === "connected" && (
        <dl className="grid grid-cols-3 gap-y-2 text-sm mb-4">
          <dt className="text-text-muted">Organisation</dt>
          <dd className="col-span-2 text-text-primary">
            {status.tenants.length === 0 ? "—" : status.tenants.map((t) => (
              <div key={t.tenantId}>
                {t.tenantName} <span className="font-mono text-xs text-text-muted break-all select-all">{t.tenantId}</span>
              </div>
            ))}
          </dd>
          <dt className="text-text-muted">Connected</dt>
          <dd className="col-span-2 text-text-primary">{formatWhen(status.connectedAt)}</dd>
          <dt className="text-text-muted">Last checked</dt>
          <dd className="col-span-2 text-text-primary">{formatWhen(status.lastCheckedAt)}</dd>
          <dt className="text-text-muted">Last synced</dt>
          <dd className="col-span-2 text-text-primary">
            {!sync ? "—" : "error" in sync ? <span className="text-danger break-words">Couldn&apos;t read the sync log: {sync.error}</span> : sync.lastSuccessAt ? formatWhen(sync.lastSuccessAt) : "Never"}
          </dd>
          {sync && !("error" in sync) && sync.lastRun && (
            <>
              <dt className="text-text-muted">Last run</dt>
              <dd className="col-span-2 text-text-primary flex flex-wrap items-center gap-2">
                <Badge variant={RUN_STATUS[sync.lastRun.status].variant}>{RUN_STATUS[sync.lastRun.status].label}</Badge>
                <span>
                  {sync.lastRun.mode === "backfill" ? `Backfill ${sync.lastRun.rangeFrom ?? ""} → ${sync.lastRun.rangeTo ?? ""}` : "Nightly"} · {formatWhen(sync.lastRun.finishedAt ?? sync.lastRun.startedAt)}
                </span>
                {sync.lastRun.resumeFrom && (
                  <span className="text-text-muted">continue from {sync.lastRun.resumeFrom}</span>
                )}
              </dd>
              {sync.lastRun.error && (
                <>
                  <dt className="text-text-muted">Sync error</dt>
                  <dd className="col-span-2 text-danger break-words">{sync.lastRun.error}</dd>
                </>
              )}
            </>
          )}
          {status.lastError && (
            <>
              <dt className="text-text-muted">Last error</dt>
              <dd className="col-span-2 text-danger break-words">{status.lastError}</dd>
            </>
          )}
        </dl>
      )}

      {status.state === "connected" && !status.allowListSet && (
        <p className="text-sm text-text-muted mb-4">
          Syncing is off until <span className="font-mono text-text-primary break-all">XERO_ALLOWED_TENANT_IDS</span> is set in Vercel. Paste in the ids shown above for the real stores only, separated by a comma, then redeploy.
        </p>
      )}

      {status.state === "connected" && status.missingTenantIds.length > 0 && (
        <p className="text-sm text-danger mb-4 break-words">
          Expected but not connected: {status.missingTenantIds.join(", ")}. Create a reconnect link and approve it with the Xero login that can open every store&apos;s organisation.
        </p>
      )}

      {status.state === "not_connected" && status.pendingLinkExpiresAt && !link && (
        <p className="text-sm text-text-muted mb-4">
          A link is waiting to be approved (valid until {formatWhen(status.pendingLinkExpiresAt)}). Creating a new one cancels it.
        </p>
      )}

      {link && (
        <div className="mb-4 rounded-lg border border-border p-3">
          <p className="text-sm text-text-muted mb-2">
            Send this to the Xero owner. It works once and expires {formatWhen(link.expiresAt)}. It won&apos;t be shown again.
          </p>
          <p className="font-mono text-xs break-all text-text-primary select-all mb-3">{link.url}</p>
          <Button size="sm" variant="secondary" onClick={copyLink}>Copy link</Button>
        </div>
      )}

      {(status.state === "connected" || status.state === "not_connected") && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={createLink} disabled={busy !== null}>
            {busy === "link" ? "Creating…" : status.state === "connected" ? "Create reconnect link" : "Create connect link"}
          </Button>
          {status.state === "connected" && (
            <>
              <Button size="sm" variant="secondary" onClick={loadPreview} disabled={busy !== null}>
                {busy === "preview" ? "Loading…" : preview ? "Refresh preview" : "Preview data"}
              </Button>
              <Button size="sm" variant="secondary" onClick={test} disabled={busy !== null}>
                {busy === "test" ? "Testing…" : "Test connection"}
              </Button>
              <Button size="sm" variant="danger" onClick={disconnect} disabled={busy !== null}>
                {busy === "disconnect" ? "Disconnecting…" : "Disconnect"}
              </Button>
            </>
          )}
        </div>
      )}

      {status.state === "connected" && preview && <XeroPreviewPanel preview={preview} />}
    </Card>
  );
}
