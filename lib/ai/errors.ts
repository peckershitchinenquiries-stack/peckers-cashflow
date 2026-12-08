import type { ProviderId } from "./types";

export type ProviderErrorKind = "auth" | "rate_limit" | "overloaded" | "bad_request" | "not_found" | "network" | "other";

export const PROVIDER_LABEL: Record<ProviderId, string> = {
  anthropic: "Claude (Anthropic)",
  openai: "OpenAI",
  gemini: "Gemini (Google)",
};

export class ProviderError extends Error {
  constructor(
    readonly provider: ProviderId,
    readonly kind: ProviderErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

function detailFrom(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    const e = j.error;
    const msg = typeof e === "string" ? e : e?.message ?? j.message;
    if (msg) return String(msg).slice(0, 300);
  } catch {
    // not JSON
  }
  return body.replace(/\s+/g, " ").trim().slice(0, 300);
}

// The plain-English message an admin sees. The provider's own detail is kept
// (it names a wrong model id, a quota, a bad parameter); keys are never in it,
// because every adapter sends the key in a header, not the URL.
export async function errorFromResponse(provider: ProviderId, res: Response): Promise<ProviderError> {
  const body = await res.text().catch(() => "");
  const detail = detailFrom(body);
  const who = PROVIDER_LABEL[provider];
  const s = res.status;
  if (s === 401 || s === 403) return new ProviderError(provider, "auth", `${who} rejected the API key (${s}). Check the key in Settings → AI provider. ${detail}`.trim(), s);
  if (s === 429) return new ProviderError(provider, "rate_limit", `${who} rate limit or quota reached (429). Wait a minute, or check the account's billing and limits. ${detail}`.trim(), s);
  if (s === 404) return new ProviderError(provider, "not_found", `${who} doesn't recognise that model or endpoint (404). Check the model id in Settings. ${detail}`.trim(), s);
  if (s === 529 || s === 503 || s === 502) return new ProviderError(provider, "overloaded", `${who} is overloaded or unavailable right now (${s}), even after retrying. Try again shortly or switch model/provider. ${detail}`.trim(), s);
  if (s === 400 || s === 422) return new ProviderError(provider, "bad_request", `${who} refused the request (${s}): ${detail}`, s);
  return new ProviderError(provider, "other", `${who} returned an error (${s}): ${detail}`, s);
}

const TRANSIENT = new Set([500, 502, 503, 529]);
const RETRY_DELAYS_MS = [1500, 4000];

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
    }, { once: true });
  });
}

// Provider overloads (Gemini 503, Claude 529) are usually gone within seconds,
// so a couple of short retries turn most of them into an answer instead of an error.
export async function withRetry(send: () => Promise<Response>, signal?: AbortSignal): Promise<Response> {
  let res = await send();
  for (const base of RETRY_DELAYS_MS) {
    if (!TRANSIENT.has(res.status)) return res;
    const after = Number(res.headers.get("retry-after"));
    await res.body?.cancel().catch(() => undefined);
    await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 10_000) : base, signal);
    res = await send();
  }
  return res;
}

export function networkError(provider: ProviderId, err: unknown): ProviderError {
  const msg = err instanceof Error ? err.message : String(err);
  return new ProviderError(provider, "network", `Couldn't reach ${PROVIDER_LABEL[provider]}: ${msg}`);
}

export function isAbort(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}
