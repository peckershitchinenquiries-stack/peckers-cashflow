"use client";

// =============================================================
// Native fake-location check, Peckers app only.
//
// A WebView's navigator.geolocation cannot tell a real position from one fed by
// a fake-GPS app. The phone's OS can: Android marks mock locations, iOS 15+
// marks locations simulated by software. The pms-mobile shell exposes that as
// the PeckersLocation plugin, reached through the bridge Capacitor injects into
// this page (the same route lib/native-push.ts uses), with no @capacitor import.
//
// Returns null whenever the answer is unknown: a browser, an app build that
// predates the plugin, no permission, or no answer in time. Only `true` is ever
// acted on, so an older app keeps clocking exactly as before.
// =============================================================

type SimulatedResult = { simulated?: boolean | null };

type CapacitorGlobal = {
  isNativePlatform?: () => boolean;
  Plugins?: { PeckersLocation?: { checkSimulated?: () => Promise<SimulatedResult> } };
  nativePromise?: (plugin: string, method: string, options?: object) => Promise<SimulatedResult>;
};

const CHECK_TIMEOUT_MS = 6_000;

function capacitor(): CapacitorGlobal | null {
  if (typeof window === "undefined") return null;
  return (window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor ?? null;
}

function ask(cap: CapacitorGlobal): Promise<SimulatedResult> | null {
  const direct = cap.Plugins?.PeckersLocation?.checkSimulated;
  if (direct) return direct();
  if (cap.nativePromise) return cap.nativePromise("PeckersLocation", "checkSimulated", {});
  return null;
}

/** True only when the phone itself says the current location is faked. */
export async function checkSimulatedLocation(): Promise<boolean | null> {
  const cap = capacitor();
  if (!cap?.isNativePlatform?.()) return null;
  let request: Promise<SimulatedResult> | null;
  try {
    request = ask(cap);
  } catch {
    return null;
  }
  if (!request) return null;
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), CHECK_TIMEOUT_MS));
  try {
    const result = await Promise.race([request, timeout]);
    return typeof result?.simulated === "boolean" ? result.simulated : null;
  } catch {
    // An app build without the plugin rejects with "not implemented".
    return null;
  }
}
