import { regexTest } from "./regexWorker";
import { type Assertion, type AssertionResult, type FailureCode, type Subtype } from "./synthetics";

/** What one check observed. `failure` is set when the request itself failed (network, TLS, timeout, refused target). */
export interface Observation {
  durationMs: number | null;
  statusCode: number | null;
  /** Response headers with lower-case names. */
  headers: Record<string, string>;
  /** At most the first 64 KB of the response body; never stored. */
  body: string;
  certExpiresAt: number | null;
  failure: { code: FailureCode; message: string } | null;
}

export interface CheckOutcome {
  passed: boolean;
  duration_ms: number | null;
  status_code: number | null;
  error: string | null;
  failure_code: FailureCode | null;
  cert_expires_at: number | null;
  assertions: AssertionResult[];
}

const PHRASE: Record<string, string> = {
  is: "is",
  isNot: "is not",
  lessThan: "less than",
  moreThan: "more than",
  contains: "contains",
  doesNotContain: "does not contain",
  matches: "matches",
  doesNotMatch: "does not match",
};
const DAY_MS = 86_400_000;

function compareNumber(operator: string, actual: number, target: number): boolean {
  switch (operator) {
    case "is":
      return actual === target;
    case "isNot":
      return actual !== target;
    case "lessThan":
      return actual < target;
    default:
      return actual > target;
  }
}

type Verdict = { valid: boolean; timedOut?: boolean; regexError?: string };

/** Text comparison; regular expressions run in the regex worker with a time limit (a timeout fails the assertion). */
async function compareText(operator: string, actual: string | null, target: string): Promise<Verdict> {
  if (actual === null) return { valid: operator === "isNot" || operator === "doesNotContain" || operator === "doesNotMatch" };
  switch (operator) {
    case "is":
      return { valid: actual === target };
    case "isNot":
      return { valid: actual !== target };
    case "contains":
      return { valid: actual.includes(target) };
    case "doesNotContain":
      return { valid: !actual.includes(target) };
    default:
      return regexVerdict(operator, target, actual);
  }
}

async function regexVerdict(operator: string, pattern: string, input: string): Promise<Verdict> {
  const outcome = await regexTest(pattern, input);
  if ("timedOut" in outcome) return { valid: false, timedOut: true };
  if ("error" in outcome) return { valid: false, regexError: outcome.error };
  return { valid: operator === "matches" ? outcome.matched : !outcome.matched };
}

/** The observed value an assertion is checked against: status code, ms, header value, days until expiry; null for the body. */
function actualOf(a: Assertion, o: Observation, now: number): number | string | null {
  switch (a.type) {
    case "statusCode":
      return o.statusCode;
    case "responseTime":
      return o.durationMs === null ? null : Math.round(o.durationMs);
    case "header":
      return o.headers[String(a.property).toLowerCase()] ?? null;
    case "certificate":
      return o.certExpiresAt === null ? null : Math.round(((o.certExpiresAt - now) / DAY_MS) * 10) / 10;
    default:
      return null;
  }
}

async function verdictOf(a: Assertion, o: Observation, actual: number | string | null): Promise<Verdict> {
  if (a.type === "body") return compareText(a.operator, o.body, String(a.target));
  if (a.type === "header") return compareText(a.operator, actual === null ? null : String(actual), String(a.target));
  if (actual === null) return { valid: false };
  if (a.type === "certificate") return { valid: Number(actual) > Number(a.target) };
  return { valid: compareNumber(a.operator, Number(actual), Number(a.target)) };
}

/** An assertion result, plus whether its regular expression ran out of time or could not run (not stored). */
export type EvaluatedAssertion = AssertionResult & { timedOut?: boolean; regexError?: string };

/** Evaluates every assertion. Without a response (a failed request), no assertion is valid. */
export async function evaluateAssertions(assertions: Assertion[], o: Observation, subtype: Subtype, now = Date.now()): Promise<EvaluatedAssertion[]> {
  const noResponse = o.failure !== null && (subtype === "http" ? o.statusCode === null : o.certExpiresAt === null);
  const out: EvaluatedAssertion[] = [];
  for (const a of assertions) {
    const actual = actualOf(a, o, now);
    const shown = a.type === "header" && typeof actual === "string" ? actual.slice(0, 200) : actual;
    const verdict = noResponse ? { valid: false } : await verdictOf(a, o, actual);
    out.push({ ...a, actual: noResponse ? null : shown, ...verdict });
  }
  return out;
}

/** Human-readable reason an assertion failed, as used in notifications. */
export function assertionMessage(r: EvaluatedAssertion): string {
  const phrase = PHRASE[r.operator] ?? r.operator;
  const subject = r.type === "header" ? `header ${r.property}` : r.type;
  if (r.timedOut) return `Assertion failed: ${subject} ${phrase} /${r.target}/ timed out`;
  if (r.regexError) return `Assertion failed: ${subject} ${phrase} /${r.target}/ could not be evaluated (${r.regexError})`;
  switch (r.type) {
    case "statusCode":
      return `Assertion failed: status code ${phrase} ${r.target}, got ${r.actual ?? "no response"}`;
    case "responseTime":
      return `Assertion failed: response time ${phrase} ${r.target} ms, got ${r.actual === null ? "no response" : `${r.actual} ms`}`;
    case "body":
      return `Assertion failed: body ${phrase} "${r.target}"`;
    case "header":
      return `Assertion failed: header ${r.property} ${phrase} "${r.target}", got ${r.actual === null ? "no such header" : `"${r.actual}"`}`;
    default:
      return certificateMessage(r);
  }
}

function certificateMessage(r: AssertionResult): string {
  if (r.actual === null) return `Assertion failed: no certificate (expected expiry in more than ${r.target} days)`;
  const days = Number(r.actual);
  if (days < 0) return `Certificate expired ${Math.abs(days)} days ago (expected more than ${r.target} days left)`;
  return `Certificate expires in ${days} days (expected more than ${r.target})`;
}

/** A check passes only when the request succeeded and every assertion is valid. */
export async function judge(assertions: Assertion[], o: Observation, subtype: Subtype, now = Date.now()): Promise<CheckOutcome> {
  const results = await evaluateAssertions(assertions, o, subtype, now);
  const failed = results.filter((r) => !r.valid);
  const error = o.failure ? o.failure.message : failed.length ? failed.map(assertionMessage).join("; ").slice(0, 1000) : null;
  const failureCode: FailureCode | null = o.failure ? o.failure.code : failed.length ? "ASSERTION_FAILED" : null;
  return {
    passed: error === null,
    duration_ms: o.durationMs === null ? null : Math.round(o.durationMs * 10) / 10,
    status_code: o.statusCode,
    error,
    failure_code: failureCode,
    cert_expires_at: o.certExpiresAt,
    assertions: results.map(({ timedOut: _timedOut, regexError: _regexError, ...r }) => r),
  };
}

export interface AlertInput {
  paused: boolean;
  tickEvery: number;
  minFailureDuration: number;
  /** Longest a run can take (timeouts of every attempt plus retry waits), in ms. */
  maxRunMs: number;
  /** Latest scheduled result: check time, finish time and outcome. */
  latest: { ts: number; finishedAt: number; passed: boolean } | null;
  /** Check time of the oldest failed result in the current run of consecutive failures (null when the latest passed). */
  streakStart: number | null;
  now: number;
}

/**
 * Value of a `synthetics alert` monitor: 1 when the test has been failing for at least min_failure_duration seconds
 * (0 alerts on the first failed result), 0 when it passes, fails for less long or is paused, and null (no data) when
 * no run finished within max(3 intervals, 1 interval + the longest run).
 */
export function syntheticAlertValue(s: AlertInput): 0 | 1 | null {
  if (s.paused) return 0;
  const staleAfterMs = Math.max(3 * s.tickEvery * 1000, s.tickEvery * 1000 + s.maxRunMs);
  if (!s.latest || s.now - s.latest.finishedAt > staleAfterMs) return null;
  if (s.latest.passed || s.streakStart === null) return 0;
  return s.now - s.streakStart >= s.minFailureDuration * 1000 ? 1 : 0;
}
