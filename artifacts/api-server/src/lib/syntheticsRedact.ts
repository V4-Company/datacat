import { HttpError } from "./http";
import { REDACTED_HEADER_VALUE as HIDDEN, type TestDefinition } from "./synthetics";

// Request header values and URL query values can carry credentials. Only admins see them; everyone else gets HIDDEN in
// their place. A full update may send HIDDEN back to keep a stored value, but only while the test still targets the
// same origin, so a hidden credential can never be redirected to another server.

const field = (v: unknown, k: string): unknown => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined);

/** The URL with every query parameter value hidden (scheme, host, path and parameter names are kept). */
export function redactUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw;
  }
  if (!u.search && !u.username && !u.password) return raw;
  const query = [...u.searchParams.keys()].map((k) => `${encodeURIComponent(k)}=${HIDDEN}`).join("&");
  return `${u.protocol}//${u.host}${u.pathname}${query ? `?${query}` : ""}${u.hash}`;
}

/** A stored test config as non-admins see it: header values and URL query values hidden. */
export function redactConfig(config: unknown): unknown {
  const request = field(config, "request");
  if (!request || typeof request !== "object") return config;
  const out: Record<string, unknown> = { ...(request as Record<string, unknown>) };
  const headers = field(request, "headers");
  if (headers && typeof headers === "object") out.headers = Object.fromEntries(Object.keys(headers).map((k) => [k, HIDDEN]));
  const url = field(request, "url");
  if (typeof url === "string") out.url = redactUrl(url);
  return { ...(config as Record<string, unknown>), request: out };
}

const bad = (message: string) => new HttpError(400, message);

/** The submitted URL, or the stored one when the submitted URL is exactly its hidden form. */
function restoreUrl(url: string, storedUrl: string | null): string {
  if (storedUrl !== null && url === redactUrl(storedUrl)) return storedUrl;
  if (url.includes(HIDDEN)) throw bad(`config.request.url: re-enter the hidden query parameter values (${HIDDEN}); the URL does not match the stored one`);
  return url;
}

/**
 * Puts stored values back where a full update sent HIDDEN: the URL (when it is the stored URL's hidden form) and header
 * values (by name, only when the URL's origin is unchanged). Throws HttpError(400) otherwise.
 */
export function restoreHidden(def: TestDefinition, stored: { subtype: string; config: unknown }): TestDefinition {
  if (def.subtype !== "http") return def;
  const request = field(stored.config, "request");
  const rawStoredUrl = field(request, "url");
  const storedUrl = stored.subtype === "http" && typeof rawStoredUrl === "string" ? rawStoredUrl : null;
  const url = restoreUrl(def.config.request.url, storedUrl);

  const sameOrigin = storedUrl !== null && new URL(url).origin === new URL(storedUrl).origin;
  const storedHeaders = field(request, "headers");
  const byName = new Map(Object.entries(storedHeaders && typeof storedHeaders === "object" ? storedHeaders : {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(def.config.request.headers)) {
    if (value !== HIDDEN) {
      headers[name] = value;
      continue;
    }
    if (!sameOrigin) throw bad(`Re-enter the value of header ${name}: the test's URL changed`);
    const kept = byName.get(name.toLowerCase());
    if (kept === undefined) throw bad(`config.request.headers.${name}: send the header's value (it is not stored yet)`);
    headers[name] = kept;
  }
  return { ...def, config: { ...def.config, request: { ...def.config.request, url, headers } } };
}
