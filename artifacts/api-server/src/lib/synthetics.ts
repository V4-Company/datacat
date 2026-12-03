import net from "node:net";
import { HttpError } from "./http";
import { REGEX_TIMEOUT_MS } from "./regexWorker";
import { checkCustomHeaders, isLocalHostname, isPrivateAddress, type ResolveAll } from "./safeHttp";

// Synthetic API tests (HTTP and SSL), in the shape of Datadog's /api/v1/synthetics API. This module holds the types and
// the validation of a test definition; lib/syntheticsCheck.ts runs a check and lib/syntheticsAssert.ts judges it.

export type Subtype = "http" | "ssl";
export type AssertionType = "statusCode" | "responseTime" | "body" | "header" | "certificate";
export type FailureCode = "ASSERTION_FAILED" | "TIMEOUT" | "DNS" | "CONNREFUSED" | "CONNRESET" | "SSL" | "BLOCKED" | "TOO_MANY_REDIRECTS" | "ERROR";

export interface Assertion {
  type: AssertionType;
  operator: string;
  target: number | string;
  property?: string;
}
export type AssertionResult = Assertion & { actual: number | string | null; valid: boolean };

export interface HttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeout: number;
}
export interface SslRequest {
  host: string;
  port: number;
  timeout: number;
}

export interface TestOptions {
  tick_every: number;
  min_failure_duration: number;
  retry: { count: number; interval: number };
  follow_redirects: boolean;
  accept_self_signed: boolean;
  monitor_name?: string;
  monitor_priority: number | null;
  monitor_options: { renotify_interval?: number; renotify_occurrences?: number };
}

interface TestBase {
  name: string;
  type: "api";
  status: "live" | "paused";
  options: TestOptions;
  locations: string[];
  message: string;
  tags: string[];
}
export type HttpTest = TestBase & { subtype: "http"; config: { request: HttpRequest; assertions: Assertion[] } };
export type SslTest = TestBase & { subtype: "ssl"; config: { request: SslRequest; assertions: Assertion[] } };
export type TestDefinition = HttpTest | SslTest;

/** Checks that can be retried and judged: the parts of a test the runner needs. */
export type CheckSpec = Pick<HttpTest, "subtype" | "config" | "options"> | Pick<SslTest, "subtype" | "config" | "options">;

export const MAX_TESTS_PER_ORG = 500;
/** Longest a single run may take: every attempt's timeout plus the retry waits. */
export const MAX_RUN_SECONDS = 300;
/** What members see instead of request header values (admins and key pairs see them); a PUT keeping it keeps the value. */
export const REDACTED_HEADER_VALUE = "…";
const MAX_ASSERTIONS = 20;
const MAX_REGEX_CHARS = 500;
const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

/** Operators accepted per assertion type, and the subtypes each type applies to. */
export const OPERATORS: Record<AssertionType, { operators: readonly string[]; subtypes: readonly Subtype[] }> = {
  statusCode: { operators: ["is", "isNot", "lessThan", "moreThan"], subtypes: ["http"] },
  responseTime: { operators: ["lessThan", "moreThan"], subtypes: ["http", "ssl"] },
  body: { operators: ["contains", "doesNotContain", "is", "isNot", "matches", "doesNotMatch"], subtypes: ["http"] },
  header: { operators: ["is", "isNot", "contains", "doesNotContain", "matches", "doesNotMatch"], subtypes: ["http"] },
  certificate: { operators: ["isInMoreThan"], subtypes: ["ssl"] },
};

/** Synthetic tests may target private and local addresses only when DATACAT_SYNTHETICS_ALLOW_PRIVATE=true (read on each call). */
export function syntheticsAllowPrivate(env: Record<string, string | undefined> = process.env): boolean {
  return String(env.DATACAT_SYNTHETICS_ALLOW_PRIVATE ?? "false").toLowerCase() === "true";
}

const bad = (message: string) => new HttpError(400, message);
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A number, or a string holding one (Datadog accepts "443" for ports and "200" for status codes). */
function numeric(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) return Number(v);
  return null;
}

function intIn(v: unknown, what: string, min: number, max: number, def: number): number {
  if (v === undefined || v === null || v === "") return def;
  const n = numeric(v);
  if (n === null || !Number.isInteger(n) || n < min || n > max) throw bad(`${what} must be an integer between ${min} and ${max}`);
  return n;
}

function bool(v: unknown, what: string): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v !== "boolean") throw bad(`${what} must be true or false`);
  return v;
}

function strList(v: unknown, what: string, maxItems: number, maxLen: number): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x || x.length > maxLen))
    throw bad(`${what} must be a list of non-empty strings of at most ${maxLen} characters`);
  if (v.length > maxItems) throw bad(`${what} takes at most ${maxItems} entries`);
  return v as string[];
}

/** Regular expressions with nested quantifiers or back-references can take exponential time; they are refused. */
export function compileSafeRegex(pattern: string, what: string): RegExp {
  if (pattern.length > MAX_REGEX_CHARS) throw bad(`${what}: regular expression must be at most ${MAX_REGEX_CHARS} characters`);
  const nestedQuantifier = /\((?:[^()\\]|\\.)*[*+}](?:[^()\\]|\\.)*\)\s*[*+{]/.test(pattern);
  if (nestedQuantifier || /\\[1-9]/.test(pattern)) throw bad(`${what}: nested quantifiers and back-references are not supported in regular expressions`);
  try {
    return new RegExp(pattern);
  } catch {
    throw bad(`${what}: invalid regular expression`);
  }
}

function normalizeAssertion(raw: unknown, i: number, subtype: Subtype): Assertion {
  const what = `config.assertions[${i}]`;
  if (!isRecord(raw)) throw bad(`${what} must be an object`);
  const type = raw.type as AssertionType;
  const spec = OPERATORS[type];
  if (typeof raw.type !== "string" || !spec) throw bad(`${what}.type must be one of: ${Object.keys(OPERATORS).join(", ")}`);
  if (!spec.subtypes.includes(subtype)) throw bad(`${what}: ${type} assertions are not supported on ${subtype} tests`);
  const operator = raw.operator;
  if (typeof operator !== "string" || !spec.operators.includes(operator))
    throw bad(`${what}.operator for ${type} must be one of: ${spec.operators.join(", ")}`);
  const out: Assertion = { type, operator, target: assertionTarget(raw.target, type, what) };
  if (type === "header") {
    if (typeof raw.property !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,200}$/.test(raw.property)) throw bad(`${what}.property must be a header name`);
    out.property = raw.property;
  }
  if (operator === "matches" || operator === "doesNotMatch") compileSafeRegex(String(out.target), what);
  return out;
}

function assertionTarget(v: unknown, type: AssertionType, what: string): number | string {
  if (type === "body" || type === "header") {
    if (typeof v !== "string" && typeof v !== "number") throw bad(`${what}.target must be a string`);
    if (String(v).length > 10_000) throw bad(`${what}.target must be at most 10000 characters`);
    return String(v);
  }
  const n = numeric(v);
  const ranges: Record<"statusCode" | "responseTime" | "certificate", [number, number]> = {
    statusCode: [100, 599],
    responseTime: [1, 600_000],
    certificate: [0, 3650],
  };
  const [min, max] = ranges[type];
  if (n === null || n < min || n > max || (type === "statusCode" && !Number.isInteger(n)))
    throw bad(`${what}.target for ${type} must be a number between ${min} and ${max}`);
  return n;
}

function normalizeHttpRequest(r: Record<string, unknown>): HttpRequest {
  const method = String(r.method ?? "GET").toUpperCase();
  if (!HTTP_METHODS.includes(method)) throw bad(`config.request.method must be one of: ${HTTP_METHODS.join(", ")}`);
  if (typeof r.url !== "string") throw bad("config.request.url is required for http tests");
  let u: URL;
  try {
    u = new URL(r.url);
  } catch {
    throw bad("config.request.url must be an absolute http(s) URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw bad("config.request.url must be an absolute http(s) URL");
  if (u.username || u.password) throw bad("config.request.url: put credentials in headers, not in the URL");
  if (r.url.length > 4096) throw bad("config.request.url must be at most 4096 characters");
  const headers = headerMap(r.headers);
  if (r.body !== undefined && r.body !== null && typeof r.body !== "string") throw bad("config.request.body must be a string");
  if (typeof r.body === "string" && r.body.length > 100_000) throw bad("config.request.body must be at most 100000 characters");
  const out: HttpRequest = { method, url: r.url, headers, timeout: intIn(r.timeout, "config.request.timeout", 1, 60, 30) };
  if (typeof r.body === "string" && r.body) out.body = r.body;
  return out;
}

function headerMap(raw: unknown): Record<string, string> {
  if (isRecord(raw) && Object.keys(raw).length > 50) throw bad("config.request.headers takes at most 50 headers");
  let checked: Record<string, string>;
  try {
    checked = checkCustomHeaders(raw, "a synthetic test") ?? {};
  } catch (e) {
    throw bad(`config.request.headers: ${e instanceof Error ? e.message : String(e)}`);
  }
  return Object.fromEntries(Object.entries(checked).map(([k, v]) => [k, String(v)]));
}

function normalizeSslRequest(r: Record<string, unknown>): SslRequest {
  const host = typeof r.host === "string" ? r.host.trim().replace(/^\[|\]$/g, "") : "";
  const isHostname = /^[A-Za-z0-9]([A-Za-z0-9-]{0,62}\.)*[A-Za-z0-9-]{1,63}\.?$/.test(host) && host.length <= 253;
  if (!isHostname && !net.isIP(host)) throw bad("config.request.host must be a hostname or IP address (without scheme, port or path)");
  return { host, port: intIn(r.port, "config.request.port", 1, 65535, 443), timeout: intIn(r.timeout, "config.request.timeout", 1, 60, 30) };
}

function normalizeOptions(raw: unknown): TestOptions {
  const o = raw === undefined || raw === null ? {} : raw;
  if (!isRecord(o)) throw bad("options must be an object");
  const retry = o.retry === undefined || o.retry === null ? {} : o.retry;
  if (!isRecord(retry)) throw bad("options.retry must be an object");
  const mo = o.monitor_options === undefined || o.monitor_options === null ? {} : o.monitor_options;
  if (!isRecord(mo)) throw bad("options.monitor_options must be an object");
  if (o.monitor_name !== undefined && o.monitor_name !== null && (typeof o.monitor_name !== "string" || o.monitor_name.length > 500))
    throw bad("options.monitor_name must be a string of at most 500 characters");
  const priority = o.monitor_priority === undefined || o.monitor_priority === null ? null : intIn(o.monitor_priority, "options.monitor_priority", 1, 5, 0);
  const renotify = mo.renotify_interval ?? mo.renotifyInterval;
  const occurrences = mo.renotify_occurrences ?? mo.renotifyOccurrences;
  const monitorOptions: TestOptions["monitor_options"] = {};
  if (renotify !== undefined && renotify !== null) monitorOptions.renotify_interval = intIn(renotify, "options.monitor_options.renotify_interval", 0, 10080, 0);
  if (occurrences !== undefined && occurrences !== null)
    monitorOptions.renotify_occurrences = intIn(occurrences, "options.monitor_options.renotify_occurrences", 0, 1000, 0);
  const out: TestOptions = {
    tick_every: intIn(o.tick_every, "options.tick_every", 60, 604800, 300),
    min_failure_duration: intIn(o.min_failure_duration, "options.min_failure_duration", 0, 7200, 0),
    retry: { count: intIn(retry.count, "options.retry.count", 0, 3, 0), interval: intIn(retry.interval, "options.retry.interval", 0, 60_000, 300) },
    follow_redirects: bool(o.follow_redirects, "options.follow_redirects"),
    accept_self_signed: bool(o.accept_self_signed, "options.accept_self_signed"),
    monitor_priority: priority,
    monitor_options: monitorOptions,
  };
  if (typeof o.monitor_name === "string" && o.monitor_name.trim()) out.monitor_name = o.monitor_name;
  return out;
}

/**
 * A test definition from a create or full-update request (Datadog field names), with defaults filled in. Unknown
 * fields are ignored. Throws HttpError(400) naming the first invalid field.
 */
export function normalizeTest(body: unknown): TestDefinition {
  if (!isRecord(body)) throw bad("request body must be a JSON object");
  if (typeof body.name !== "string" || !body.name.trim()) throw bad("name is required");
  if (body.name.length > 500) throw bad("name must be at most 500 characters");
  if (body.type !== undefined && body.type !== "api") throw bad('type must be "api" (only API tests are supported)');
  const subtype = body.subtype ?? "http";
  if (subtype !== "http" && subtype !== "ssl") throw bad('subtype must be "http" or "ssl"');
  const status = body.status ?? "live";
  if (status !== "live" && status !== "paused") throw bad('status must be "live" or "paused"');
  if (body.message !== undefined && body.message !== null && typeof body.message !== "string") throw bad("message must be a string");
  if (typeof body.message === "string" && body.message.length > 10_000) throw bad("message must be at most 10000 characters");
  const config = body.config;
  if (!isRecord(config) || !isRecord(config.request)) throw bad("config.request is required");
  if (!Array.isArray(config.assertions) || !config.assertions.length) throw bad("config.assertions must contain at least one assertion");
  if (config.assertions.length > MAX_ASSERTIONS) throw bad(`config.assertions takes at most ${MAX_ASSERTIONS} assertions`);
  const assertions = config.assertions.map((a, i) => normalizeAssertion(a, i, subtype));
  const base: TestBase = {
    name: body.name,
    type: "api",
    status,
    options: normalizeOptions(body.options),
    locations: strList(body.locations, "locations", 20, 100),
    message: typeof body.message === "string" ? body.message : "",
    tags: strList(body.tags, "tags", 50, 200),
  };
  const def: TestDefinition =
    subtype === "ssl"
      ? { ...base, subtype, config: { request: normalizeSslRequest(config.request), assertions } }
      : { ...base, subtype, config: { request: normalizeHttpRequest(config.request), assertions } };
  if (maxRunMs(def) > MAX_RUN_SECONDS * 1000)
    throw bad(
      `config.request.timeout × (options.retry.count + 1) + options.retry.interval × options.retry.count allows a run of ${Math.ceil(maxRunMs(def) / 1000)} s; at most ${MAX_RUN_SECONDS} s`,
    );
  return def;
}

/** Time a regular expression assertion can take: the worker's time limit plus a margin for a respawn and queueing. */
export const REGEX_BUDGET_MS = REGEX_TIMEOUT_MS + 800;

/**
 * Longest a run of the test can take, in ms: for every attempt, the request timeout plus the time limit of each
 * regular expression assertion, and the waits between retries.
 */
export function maxRunMs(spec: {
  options: { retry: { count: number; interval: number } };
  config: { request: { timeout: number }; assertions: { operator: string }[] };
}): number {
  const { count, interval } = spec.options.retry;
  const regexes = spec.config.assertions.filter((a) => a.operator === "matches" || a.operator === "doesNotMatch").length;
  return (spec.config.request.timeout * 1000 + regexes * REGEX_BUDGET_MS) * (count + 1) + interval * count;
}

/** The host a test connects to first (URL host for http, host for ssl). */
export function testHost(spec: CheckSpec): string {
  if (spec.subtype === "ssl") return spec.config.request.host;
  return new URL(spec.config.request.url).hostname.replace(/^\[|\]$/g, "");
}

/** Which targets a check may connect to: `refuse` judges IP addresses (literals and every resolved address). */
export interface TargetGuard {
  allowPrivate: boolean;
  refuse: (ip: string) => boolean;
  /** DNS resolution used at connect time (the system resolver unless replaced in tests). */
  resolveAll?: ResolveAll;
}

export function targetGuard(allowPrivate = syntheticsAllowPrivate(), refuse?: (ip: string) => boolean, resolveAll?: ResolveAll): TargetGuard {
  return { allowPrivate, refuse: refuse ?? (allowPrivate ? () => false : isPrivateAddress), resolveAll };
}

/**
 * Refuses a host that is a refused address literal, or a local name while private targets are not allowed. Names that
 * resolve to refused addresses are caught when the check connects (lib/syntheticsCheck.ts).
 */
export function hostRefusal(host: string, guard: TargetGuard): string | null {
  const refusedLiteral = !!net.isIP(host) && guard.refuse(host);
  const localName = !guard.allowPrivate && isLocalHostname(host);
  return refusedLiteral || localName ? `refused: ${host} is a private or local address (DATACAT_SYNTHETICS_ALLOW_PRIVATE)` : null;
}

/** Throws HttpError(400) when a test targets a private or local address that is not allowed. */
export function checkTestTarget(spec: CheckSpec, guard = targetGuard()): void {
  if (hostRefusal(testHost(spec), guard))
    throw bad(`Synthetic tests on private or local addresses are disabled (DATACAT_SYNTHETICS_ALLOW_PRIVATE): ${testHost(spec)}`);
}

/** Datadog-style public id, e.g. abc-def-ghi. */
export const PUBLIC_ID_RE = /^[a-z0-9]{3}-[a-z0-9]{3}-[a-z0-9]{3}$/;
