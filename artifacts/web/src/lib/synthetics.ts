// Synthetic tests: API types, the edit-form model, client-side validation and display helpers.
// Pure module (no React, no fetch) so it stays easy to reason about and to merge with upstream.

// ---------- API contract ----------
export type AssertionType = "statusCode" | "responseTime" | "body" | "header" | "certificate";
export type Subtype = "http" | "ssl";
export type TestStatus = "live" | "paused";
export type MonitorState = "OK" | "Warn" | "Alert" | "No Data";

export interface Assertion {
  type: AssertionType;
  operator: string;
  target: number | string;
  property?: string;
  /** Imported definitions may carry extra keys; they are kept on save. */
  [extra: string]: unknown;
}

export interface AssertionResult extends Assertion {
  actual: number | string | null;
  valid: boolean;
}

export interface SyntheticResult {
  result_id: string;
  check_time: number;
  passed: boolean;
  duration_ms: number | null;
  status_code: number | null;
  error: string | null;
  failure_code: string | null;
  cert_expires_at: number | null;
  attempts: number;
  assertions: AssertionResult[];
  /** "manual" for Run now (does not affect the monitor); absent on older servers. */
  source?: "scheduled" | "manual";
}

export interface SyntheticRequest {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  body?: string;
  timeout?: number;
  host?: string;
  port?: number;
  [extra: string]: unknown;
}

export interface SyntheticOptions {
  tick_every: number;
  min_failure_duration?: number;
  retry?: { count: number; interval: number };
  follow_redirects?: boolean;
  accept_self_signed?: boolean;
  monitor_name?: string;
  monitor_priority?: number | null;
  monitor_options?: { renotify_interval?: number; renotify_occurrences?: number; [extra: string]: unknown };
  [extra: string]: unknown;
}

export interface SyntheticTest {
  public_id: string;
  name: string;
  type: "api";
  subtype: Subtype;
  status: TestStatus;
  config: { request: SyntheticRequest; assertions: Assertion[] };
  options: SyntheticOptions;
  locations: string[];
  message: string;
  tags: string[];
  monitor_id: number | null;
  overall_state: MonitorState | null;
  creator: { name: string | null };
  created_at: string;
  modified_at: string;
  last_result: SyntheticResult | null;
  uptime_24h: number | null;
}

/** Body sent to POST /tests/api and PUT /tests/api/:id (a Test without server-managed fields). */
export interface SyntheticTestPayload {
  name: string;
  type: "api";
  subtype: Subtype;
  status: TestStatus;
  config: { request: SyntheticRequest; assertions: Assertion[] };
  options: SyntheticOptions;
  locations?: string[];
  message: string;
  tags: string[];
}

// ---------- Static option lists ----------
export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export const METHODS_WITHOUT_BODY = new Set<string>(["GET", "HEAD"]);

export const OPERATORS: Record<AssertionType, string[]> = {
  statusCode: ["is", "isNot", "lessThan", "moreThan"],
  responseTime: ["lessThan", "moreThan"],
  body: ["contains", "doesNotContain", "is", "isNot", "matches", "doesNotMatch"],
  header: ["is", "isNot", "contains", "doesNotContain", "matches", "doesNotMatch"],
  certificate: ["isInMoreThan"],
};

export const ASSERTION_TYPES: Record<Subtype, AssertionType[]> = {
  http: ["statusCode", "responseTime", "body", "header"],
  ssl: ["certificate", "responseTime"],
};

export const ASSERTION_LABEL: Record<AssertionType, string> = {
  statusCode: "status code",
  responseTime: "response time",
  body: "body",
  header: "header",
  certificate: "certificate",
};

export const OPERATOR_LABEL: Record<string, string> = {
  is: "is",
  isNot: "is not",
  lessThan: "less than",
  moreThan: "more than",
  contains: "contains",
  doesNotContain: "does not contain",
  matches: "matches",
  doesNotMatch: "does not match",
  isInMoreThan: "expires in more than",
};

/** Unit shown next to numeric targets. */
export const TARGET_UNIT: Partial<Record<AssertionType, string>> = { responseTime: "ms", certificate: "days" };

/** Server-side limit on assertions per test. */
export const MAX_ASSERTIONS = 20;
const NUMERIC_TYPES = new Set<AssertionType>(["statusCode", "responseTime", "certificate"]);
const REGEX_OPERATORS = new Set(["matches", "doesNotMatch"]);

export const FREQUENCIES: { seconds: number; label: string }[] = [
  { seconds: 60, label: "1m" },
  { seconds: 300, label: "5m" },
  { seconds: 900, label: "15m" },
  { seconds: 1800, label: "30m" },
  { seconds: 3600, label: "1h" },
  { seconds: 21600, label: "6h" },
  { seconds: 43200, label: "12h" },
  { seconds: 86400, label: "1d" },
];

export const MIN_FAILURE_DURATIONS: { seconds: number; label: string }[] = [
  { seconds: 0, label: "immediately" },
  { seconds: 60, label: "1 minute" },
  { seconds: 300, label: "5 minutes" },
  { seconds: 600, label: "10 minutes" },
  { seconds: 900, label: "15 minutes" },
  { seconds: 1800, label: "30 minutes" },
];

export const DEFAULT_FREQUENCY: Record<Subtype, number> = { http: 300, ssl: 21600 };

export const FAILURE_MESSAGE_VAR = "{{{synthetics.attributes.result.failure.message}}}";

export const RESULT_RANGES = [
  { key: "1h", label: "1h", ms: 3600_000 },
  { key: "24h", label: "24h", ms: 86400_000 },
  { key: "7d", label: "7d", ms: 7 * 86400_000 },
] as const;
export type ResultRangeKey = (typeof RESULT_RANGES)[number]["key"];
/** Upper bound accepted by GET /tests/:id/results. */
export const RESULTS_LIMIT = 1000;

/**
 * Placeholder the API returns instead of a header value for users who may not read secrets (U+2026). Sending it back
 * unchanged keeps the stored value. Mirrors REDACTED_HEADER_VALUE in artifacts/api-server/src/lib/synthetics.ts.
 */
export const REDACTED_HEADER_VALUE = "\u2026";
export const isRedactedHeaderValue = (v: unknown) => v === REDACTED_HEADER_VALUE;

/** Retry interval bounds in milliseconds (options.retry.interval). */
export const RETRY_INTERVAL_MAX_MS = 60_000;
export const DEFAULT_RETRY_INTERVAL_MS = 300;
/** Longest a run may take: timeout × (retries + 1) + retry interval × retries (server rule). */
export const MAX_RUN_SECONDS = 300;

// ---------- Form model ----------
export interface HeaderRow {
  id: number;
  key: string;
  /** What the user typed. For a hidden (redacted) header, "" means "keep the stored value". */
  value: string;
  /** Set when the API returned this header's value redacted: the name it had and the exact placeholder to send back. */
  hidden?: { key: string; placeholder: string };
}
export interface AssertionRow {
  id: number;
  type: AssertionType;
  operator: string;
  target: string;
  property: string;
  /** The assertion this row was loaded from, so keys the form does not edit survive a save. */
  base?: Assertion;
}

export interface TestForm {
  name: string;
  subtype: Subtype;
  method: string;
  url: string;
  headers: HeaderRow[];
  body: string;
  timeout: string;
  followRedirects: boolean;
  host: string;
  port: string;
  acceptSelfSigned: boolean;
  assertions: AssertionRow[];
  tickEvery: string;
  minFailureDuration: string;
  retryCount: string;
  /** Milliseconds, as stored in options.retry.interval (exact round trip). */
  retryInterval: string;
  monitorName: string;
  priority: string;
  renotify: string;
  message: string;
  tags: string;
}

let rowSeq = 0;
/** Stable React keys for header/assertion rows. */
export const nextRowId = () => ++rowSeq;

export function newAssertionRow(type: AssertionType, operator?: string, target = "", property = "", base?: Assertion): AssertionRow {
  return { id: nextRowId(), type, operator: operator ?? OPERATORS[type][0], target, property, ...(base ? { base } : {}) };
}

export function defaultAssertions(subtype: Subtype): AssertionRow[] {
  return subtype === "http"
    ? [newAssertionRow("statusCode", "is", "200"), newAssertionRow("responseTime", "lessThan", "5000")]
    : [newAssertionRow("certificate", "isInMoreThan", "14")];
}

export const DEFAULT_MESSAGE = `{{#is_alert}}\n${FAILURE_MESSAGE_VAR}\n{{/is_alert}}\n{{#is_recovery}}\nBack to normal.\n{{/is_recovery}}\n`;

export function emptyForm(subtype: Subtype = "http"): TestForm {
  return {
    name: "",
    subtype,
    method: "GET",
    url: "",
    headers: [],
    body: "",
    timeout: "30",
    followRedirects: true,
    host: "",
    port: "443",
    acceptSelfSigned: false,
    assertions: defaultAssertions(subtype),
    tickEvery: String(DEFAULT_FREQUENCY[subtype]),
    minFailureDuration: "0",
    retryCount: "0",
    retryInterval: String(DEFAULT_RETRY_INTERVAL_MS),
    monitorName: "",
    priority: "",
    renotify: "",
    message: DEFAULT_MESSAGE,
    tags: "",
  };
}

export function formFromTest(t: SyntheticTest): TestForm {
  const req = t.config.request ?? {};
  const o = t.options ?? { tick_every: DEFAULT_FREQUENCY[t.subtype] };
  return {
    name: t.name,
    subtype: t.subtype,
    method: req.method ?? "GET",
    url: req.url ?? "",
    headers: Object.entries(req.headers ?? {}).map(([key, value]) =>
      isRedactedHeaderValue(value)
        ? { id: nextRowId(), key, value: "", hidden: { key, placeholder: String(value) } }
        : { id: nextRowId(), key, value: String(value) },
    ),
    body: req.body ?? "",
    timeout: req.timeout !== undefined ? String(req.timeout) : "30",
    followRedirects: o.follow_redirects ?? true,
    host: req.host ?? "",
    port: req.port !== undefined ? String(req.port) : "443",
    acceptSelfSigned: o.accept_self_signed ?? false,
    assertions: (t.config.assertions ?? []).map((a) => newAssertionRow(a.type, a.operator, String(a.target), a.property ?? "", a)),
    tickEvery: String(o.tick_every),
    minFailureDuration: String(o.min_failure_duration ?? 0),
    retryCount: String(o.retry?.count ?? 0),
    retryInterval: String(o.retry?.interval ?? DEFAULT_RETRY_INTERVAL_MS),
    monitorName: o.monitor_name ?? "",
    priority: o.monitor_priority ? String(o.monitor_priority) : "",
    // 0 means "never", shown as an empty field.
    renotify: o.monitor_options?.renotify_interval ? String(o.monitor_options.renotify_interval) : "",
    message: t.message ?? "",
    tags: (t.tags ?? []).join(", "),
  };
}

// ---------- Validation (mirrors the API rules; the API stays the source of truth) ----------
export type FormErrors = Partial<Record<string, string>>;

const isInt = (s: string) => /^-?\d+$/.test(s.trim());
const inRange = (s: string, min: number, max: number) => isInt(s) && Number(s) >= min && Number(s) <= max;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HOSTNAME = /^[A-Za-z0-9.-]+$|^\[[0-9A-Fa-f:.]+\]$/;

function validRegex(s: string): boolean {
  try {
    new RegExp(s);
    return true;
  } catch {
    return false;
  }
}

/** Keys: field names, `header-<rowId>`, `assertion-<rowId>`, `assertions`. */
export function validateForm(f: TestForm): FormErrors {
  const e: FormErrors = {};
  if (!f.name.trim()) e.name = "Name is required.";
  else if (f.name.trim().length > 500) e.name = "Name must be at most 500 characters.";

  if (f.subtype === "http") {
    if (!HTTP_METHODS.includes(f.method as (typeof HTTP_METHODS)[number])) e.method = "Pick an HTTP method.";
    const url = f.url.trim();
    if (!url) e.url = "URL is required.";
    else {
      try {
        const u = new URL(url);
        if (u.protocol !== "http:" && u.protocol !== "https:") e.url = "URL must start with http:// or https://.";
        else if (u.username || u.password) e.url = "Put credentials in a header, not in the URL.";
        else if (url.length > 4096) e.url = "URL must be at most 4096 characters.";
      } catch {
        e.url = "Enter a valid URL, e.g. https://example.com/health.";
      }
    }
    if (f.headers.filter((h) => h.key.trim()).length > 50) e.headers = "At most 50 headers.";
    if (!METHODS_WITHOUT_BODY.has(f.method) && f.body.length > 100_000) e.body = "Body must be at most 100000 characters.";
    const seen = new Set<string>();
    for (const h of f.headers) {
      const k = h.key.trim();
      if (!k && !h.value.trim() && !h.hidden) continue;
      if (!k) e[`header-${h.id}`] = "Header name is required.";
      else if (!HEADER_NAME.test(k)) e[`header-${h.id}`] = "Header name contains invalid characters.";
      else if (seen.has(k.toLowerCase())) e[`header-${h.id}`] = `Duplicate header "${k}".`;
      else if (isRedactedHeaderValue(h.value)) e[`header-${h.id}`] = "This value is reserved for hidden headers. Enter the real value.";
      else if (h.hidden && !h.value && k !== h.hidden.key)
        e[`header-${h.id}`] = `The hidden value belongs to "${h.hidden.key}". Enter the value again to rename the header.`;
      else if (/[\r\n]/.test(h.value)) e[`header-${h.id}`] = "Header values must be a single line.";
      seen.add(k.toLowerCase());
    }
  } else {
    const host = f.host.trim();
    if (!host) e.host = "Host is required.";
    else if (host.includes("://") || host.includes("/")) e.host = "Enter only the host name, without scheme or path (e.g. example.com).";
    else if (!HOSTNAME.test(host)) e.host = "Host contains invalid characters.";
    if (!inRange(f.port, 1, 65535)) e.port = "Port must be between 1 and 65535.";
  }
  if (!inRange(f.timeout, 1, 60)) e.timeout = "Timeout must be a whole number of seconds between 1 and 60.";

  if (!f.assertions.length) e.assertions = "Add at least one assertion.";
  else if (f.assertions.length > MAX_ASSERTIONS) e.assertions = `At most ${MAX_ASSERTIONS} assertions.`;
  for (const a of f.assertions) {
    const key = `assertion-${a.id}`;
    const target = a.target.trim();
    if (!ASSERTION_TYPES[f.subtype].includes(a.type)) e[key] = `${ASSERTION_LABEL[a.type]} assertions are not available for ${f.subtype.toUpperCase()} tests.`;
    else if (!OPERATORS[a.type].includes(a.operator)) e[key] = "Pick an operator.";
    else if (a.type === "header" && !a.property.trim()) e[key] = "Header name is required.";
    else if (a.type === "header" && !HEADER_NAME.test(a.property.trim())) e[key] = "Header name contains invalid characters.";
    else if (!target) e[key] = "Target is required.";
    else if (a.type === "statusCode" && !inRange(target, 100, 599)) e[key] = "Status code must be between 100 and 599.";
    else if (a.type === "responseTime" && !inRange(target, 1, 600_000)) e[key] = "Response time must be between 1 and 600000 ms.";
    else if (a.type === "certificate" && !inRange(target, 0, 3650)) e[key] = "Days must be between 0 and 3650.";
    else if (!NUMERIC_TYPES.has(a.type) && target.length > 10_000) e[key] = "Target must be at most 10000 characters.";
    else if (REGEX_OPERATORS.has(a.operator) && target.length > 500) e[key] = "Regular expressions must be at most 500 characters.";
    else if (REGEX_OPERATORS.has(a.operator) && /\\[1-9]/.test(target)) e[key] = "Back-references are not supported in regular expressions.";
    else if (REGEX_OPERATORS.has(a.operator) && !validRegex(target)) e[key] = "Target is not a valid regular expression.";
  }

  if (!FREQUENCIES.some((x) => String(x.seconds) === f.tickEvery) && !inRange(f.tickEvery, 60, 604800)) e.tickEvery = "Pick a frequency.";
  if (!inRange(f.minFailureDuration, 0, 7200)) e.minFailureDuration = "Pick a duration.";
  if (!inRange(f.retryCount, 0, 3)) e.retryCount = "Retries must be between 0 and 3.";
  if (Number(f.retryCount) > 0 && !inRange(f.retryInterval, 0, RETRY_INTERVAL_MAX_MS))
    e.retryInterval = `Retry interval must be a whole number of milliseconds between 0 and ${RETRY_INTERVAL_MAX_MS}.`;
  if (!e.timeout && !e.retryCount && !e.retryInterval && inRange(f.retryInterval, 0, RETRY_INTERVAL_MAX_MS)) {
    const count = Number(f.retryCount);
    const runMs = Number(f.timeout) * 1000 * (count + 1) + Number(f.retryInterval) * count;
    if (runMs > MAX_RUN_SECONDS * 1000)
      e.retryCount = `With these retries a run can take ${Math.ceil(runMs / 1000)} s; at most ${MAX_RUN_SECONDS} s. Lower the timeout, retries or retry interval.`;
  }
  if (f.priority && !inRange(f.priority, 1, 5)) e.priority = "Priority must be P1 to P5.";
  if (f.renotify.trim() && !inRange(f.renotify, 1, 10080)) e.renotify = "Re-notify interval must be between 1 and 10080 minutes (7 days).";
  if (f.monitorName.length > 500) e.monitorName = "Monitor name must be at most 500 characters.";
  if (f.message.length > 10_000) e.message = "Message must be at most 10000 characters.";
  const tags = splitTags(f.tags);
  if (tags.length > 50) e.tags = "At most 50 tags.";
  else if (tags.some((t) => t.length > 200)) e.tags = "Each tag must be at most 200 characters.";
  return e;
}

// ---------- Serialization ----------
export const splitTags = (s: string) => [
  ...new Set(
    s
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
  ),
];

const omit = <T extends object>(o: T, key: string): T => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key)) as T;

/** The value to send for a header row: a hidden header left empty sends the API's placeholder back unchanged. */
const headerValue = (h: HeaderRow) => (h.hidden && !h.value && h.key.trim() === h.hidden.key ? h.hidden.placeholder : h.value);

/**
 * Builds the create / full-update body. PUT replaces the whole test, so when editing, the form's edits are merged onto
 * the original test: keys of config.request, options, options.monitor_options and assertions that the form does not
 * edit (e.g. an imported renotify_occurrences) are sent back unchanged.
 */
export function toPayload(f: TestForm, existing?: SyntheticTest | null): SyntheticTestPayload {
  const assertions: Assertion[] = f.assertions.map((a) => {
    const base = a.base && a.base.type === a.type ? omit(a.base, "property") : {};
    return {
      ...base,
      type: a.type,
      operator: a.operator,
      target: NUMERIC_TYPES.has(a.type) ? Number(a.target.trim()) : a.target,
      ...(a.type === "header" ? { property: a.property.trim() } : {}),
    };
  });

  const origReq: SyntheticRequest = existing?.config.request ?? {};
  let request: SyntheticRequest;
  if (f.subtype === "http") {
    const rows = f.headers.filter((h) => h.key.trim());
    const headers = Object.fromEntries(rows.map((h) => [h.key.trim(), headerValue(h)]));
    request = { ...omit(origReq, "body"), method: f.method, url: f.url.trim(), timeout: Number(f.timeout) };
    if (rows.length || "headers" in origReq) request.headers = headers;
    else request = omit(request, "headers");
    if (!METHODS_WITHOUT_BODY.has(f.method) && f.body) request.body = f.body;
  } else {
    request = { ...origReq, host: f.host.trim(), port: Number(f.port), timeout: Number(f.timeout) };
  }

  const orig: Partial<SyntheticOptions> = existing?.options ?? {};
  const retryCount = Number(f.retryCount);
  let options: SyntheticOptions = {
    ...orig,
    tick_every: Number(f.tickEvery),
    min_failure_duration: Number(f.minFailureDuration),
    retry: { ...orig.retry, count: retryCount, interval: Number(f.retryInterval) },
    accept_self_signed: f.acceptSelfSigned,
  };
  if (f.subtype === "http") options.follow_redirects = f.followRedirects;
  if (f.monitorName.trim()) options.monitor_name = f.monitorName.trim();
  else options = omit(options, "monitor_name");
  if (f.priority) options.monitor_priority = Number(f.priority);
  else if (!existing || "monitor_priority" in orig) options.monitor_priority = null;
  let monitorOptions = { ...orig.monitor_options };
  // An empty field means "never": keep a stored 0 (or no key) as it was, drop a stored interval.
  if (f.renotify.trim()) monitorOptions.renotify_interval = Number(f.renotify);
  else if (monitorOptions.renotify_interval) monitorOptions = omit(monitorOptions, "renotify_interval");
  options.monitor_options = monitorOptions;

  return {
    name: f.name.trim(),
    type: "api",
    subtype: f.subtype,
    status: existing?.status ?? "live",
    config: { request, assertions },
    options,
    ...(existing ? { locations: existing.locations } : {}),
    message: f.message,
    tags: splitTags(f.tags),
  };
}

// ---------- Display helpers ----------
export function testTarget(t: Pick<SyntheticTest, "subtype" | "config">): string {
  const r = t.config.request ?? {};
  return t.subtype === "ssl" ? `${r.host ?? ""}:${r.port ?? 443}` : (r.url ?? "");
}

export function fmtFrequency(seconds: number): string {
  const known = FREQUENCIES.find((x) => x.seconds === seconds);
  if (known) return known.label;
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

/** Whole days until `ms`; negative once expired. */
export const daysUntil = (ms: number, now = Date.now()) => Math.floor((ms - now) / 86400_000);

export function fmtCertExpiry(ms: number, now = Date.now()): string {
  const d = daysUntil(ms, now);
  if (d < 0) return `cert expired ${-d} day${d === -1 ? "" : "s"} ago`;
  return `cert expires in ${d} day${d === 1 ? "" : "s"}`;
}

export function fmtAssertion(a: Assertion): string {
  const unit = TARGET_UNIT[a.type];
  const prop = a.type === "header" && a.property ? ` ${a.property}` : "";
  return `${ASSERTION_LABEL[a.type]}${prop} ${OPERATOR_LABEL[a.operator] ?? a.operator} ${a.target}${unit ? ` ${unit}` : ""}`;
}

export function fmtActual(a: AssertionResult): string {
  if (a.actual === null || a.actual === undefined) return "—";
  const unit = TARGET_UNIT[a.type];
  return `${a.actual}${unit ? ` ${unit}` : ""}`;
}

/** Percentage of passed runs, or null when there are none. */
export function uptimeOf(results: Pick<SyntheticResult, "passed">[]): number | null {
  if (!results.length) return null;
  return (results.filter((r) => r.passed).length / results.length) * 100;
}

export function failureText(r: Pick<SyntheticResult, "error" | "failure_code" | "assertions">): string {
  if (r.error) return r.error;
  const failed = r.assertions.filter((a) => !a.valid);
  if (failed.length) return `Assertion failed: ${fmtAssertion(failed[0])} (got ${fmtActual(failed[0])})`;
  return r.failure_code ?? "";
}
