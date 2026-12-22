// Which hosts a browser push subscription may point at. The endpoint comes from
// the client and the server then POSTs to it, so without this any signed-in user
// could aim the server at a host of their choosing.
//
// Google and Apple are the hosts production uses today; Firefox and Edge are the
// other two browsers' published push services, so their users aren't cut off.
const PUSH_HOSTS = new Set([
  "fcm.googleapis.com",
  "web.push.apple.com",
  "updates.push.services.mozilla.com",
]);
const PUSH_HOST_SUFFIXES = [".push.apple.com", ".notify.windows.com"];

export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  const host = url.hostname;
  if (!PUSH_HOSTS.has(host) && !PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s))) return false;
  // web-push re-parses the raw string with Node's older URL parser, so the text
  // itself must be plain https://host/… — no port, credentials or odd slashes.
  return endpoint.startsWith(`https://${host}/`);
}

/**
 * False when the endpoint must not be used. Until PUSH_ENDPOINT_ENFORCE=true an
 * unlisted host is only logged: a wrong list would silently cut off a browser.
 */
export function pushEndpointPasses(endpoint: string, where: string): boolean {
  if (isAllowedPushEndpoint(endpoint)) return true;
  const enforce = process.env.PUSH_ENDPOINT_ENFORCE === "true";
  // Host only: the path is the device's push address.
  let host = "unparseable";
  try {
    host = new URL(endpoint).host;
  } catch {}
  console.warn(`[push] endpoint host not on the allow-list (${where}, ${enforce ? "refused" : "log only"}):`, host);
  return !enforce;
}
