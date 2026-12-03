import { test } from "node:test";
import assert from "node:assert/strict";
import { HttpError } from "../src/lib/http";
import { checkTestTarget, compileSafeRegex, maxRunMs, normalizeTest, syntheticsAllowPrivate, targetGuard } from "../src/lib/synthetics";
import { createRegexRunner, regexTest, REGEX_TIMEOUT_MS, type WorkerLike } from "../src/lib/regexWorker";
import { redactConfig, redactUrl, restoreHidden } from "../src/lib/syntheticsRedact";
import { REDACTED_HEADER_VALUE, REGEX_BUDGET_MS } from "../src/lib/synthetics";
import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";
import { assertionMessage, evaluateAssertions, judge, syntheticAlertValue, type Observation } from "../src/lib/syntheticsAssert";
import { messageHandles, parseMonitorQuery, render, validateMonitorQuery } from "../src/jobs/monitors";

// The real definitions the team runs in Datadog, as the Datadog API returns them.
const HTTP_DD = {
  type: "api",
  subtype: "http",
  name: "creator-studio health",
  config: {
    request: { method: "GET", url: "https://v1.creator.v4mos.ai/health/ready", timeout: 30, headers: {} },
    assertions: [
      { type: "statusCode", operator: "is", target: 200 },
      { type: "responseTime", operator: "lessThan", target: 5000 },
    ],
  },
  options: {
    tick_every: 300,
    min_failure_duration: 300,
    min_location_failed: 1,
    retry: { count: 1, interval: 30000 },
    monitor_name: "[creator-studio] api fora do ar",
    monitor_priority: 1,
    monitor_options: { renotify_interval: 30, renotify_occurrences: 4 },
  },
  locations: ["aws:us-east-1"],
  status: "live",
  tags: ["team:creator", "service:creator-studio"],
  message: "{{#is_alert}}down{{/is_alert}}",
};
const SSL_DD = {
  name: "creator-studio cert",
  subtype: "ssl",
  config: { request: { host: "v1.creator.v4mos.ai", port: "443" }, assertions: [{ type: "certificate", operator: "isInMoreThan", target: 14 }] },
  options: { tick_every: 21600, retry: { count: 1, interval: 60000 }, monitor_name: "cert", monitor_priority: 3 },
};

const fails = (body: unknown, re: RegExp) =>
  assert.throws(
    () => normalizeTest(body),
    (e: unknown) => e instanceof HttpError && e.status === 400 && re.test(e.message),
    JSON.stringify(body).slice(0, 200),
  );
const withHttp = (patch: Record<string, unknown>) => ({ ...HTTP_DD, ...patch });
const withRequest = (patch: Record<string, unknown>) => withHttp({ config: { ...HTTP_DD.config, request: { ...HTTP_DD.config.request, ...patch } } });
const withAssertions = (assertions: unknown[]) => withHttp({ config: { ...HTTP_DD.config, assertions } });
const withOptions = (patch: Record<string, unknown>) => withHttp({ options: { ...HTTP_DD.options, ...patch } });

test("validation: the team's Datadog HTTP and SSL tests are accepted, with defaults and unknown fields ignored", () => {
  const h = normalizeTest(HTTP_DD);
  assert.equal(h.subtype, "http");
  assert.equal(h.config.request.url, "https://v1.creator.v4mos.ai/health/ready");
  assert.deepEqual(h.options.retry, { count: 1, interval: 30000 });
  assert.deepEqual(h.options.monitor_options, { renotify_interval: 30, renotify_occurrences: 4 });
  assert.equal(h.options.monitor_priority, 1);
  assert.equal(h.options.follow_redirects, false);
  assert.deepEqual(h.locations, ["aws:us-east-1"]);
  assert.equal("min_location_failed" in h.options, false);
  const s = normalizeTest(SSL_DD);
  assert.equal(s.subtype, "ssl");
  assert.deepEqual(s.config.request, { host: "v1.creator.v4mos.ai", port: 443, timeout: 30 });
  assert.equal(s.options.tick_every, 21600);
  assert.equal(s.status, "live");
  assert.deepEqual(s.tags, []);
  const minimal = normalizeTest({
    name: "x",
    config: { request: { url: "http://example.com" }, assertions: [{ type: "statusCode", operator: "is", target: "200" }] },
  });
  assert.equal(minimal.options.tick_every, 300);
  assert.equal(minimal.config.request.method, "GET");
  assert.equal(minimal.config.request.timeout, 30);
  assert.equal(minimal.config.assertions[0].target, 200);
  assert.equal(normalizeTest(withOptions({ monitor_options: { renotifyInterval: 15 } })).options.monitor_options.renotify_interval, 15);
});

test("validation: bad bodies are refused with a message naming the field", () => {
  fails(null, /JSON object/);
  fails(withHttp({ name: "" }), /name is required/);
  fails(withHttp({ name: "x".repeat(501) }), /name must be at most/);
  fails(withHttp({ type: "browser" }), /type must be "api"/);
  fails(withHttp({ subtype: "dns" }), /subtype must be/);
  fails(withHttp({ status: "on" }), /status must be/);
  fails(withHttp({ config: { assertions: [] } }), /config.request is required/);
  fails(withAssertions([]), /at least one assertion/);
  fails(withRequest({ url: "ftp://x" }), /absolute http\(s\) URL/);
  fails(withRequest({ url: "/health" }), /absolute http\(s\) URL/);
  fails(withRequest({ url: "https://user:pw@example.com/" }), /credentials in headers/);
  fails(withRequest({ method: "TRACE" }), /method must be one of/);
  fails(withRequest({ timeout: 0 }), /timeout must be an integer between 1 and 60/);
  fails(withRequest({ timeout: 61 }), /timeout/);
  fails(withRequest({ headers: { Host: "x" } }), /cannot be set on a synthetic test/);
  fails(withRequest({ headers: { "X-A": "a\r\nB: c" } }), /single-line/);
  fails(withRequest({ headers: "x" }), /headers must be a JSON object/);
  fails(withOptions({ tick_every: 30 }), /tick_every must be an integer between 60 and 604800/);
  fails(withOptions({ tick_every: 604801 }), /tick_every/);
  fails(withOptions({ min_failure_duration: 7201 }), /min_failure_duration/);
  fails(withOptions({ retry: { count: 4 } }), /retry.count must be an integer between 0 and 3/);
  fails(withOptions({ retry: { count: 1, interval: 60001 } }), /retry.interval/);
  fails(withOptions({ monitor_priority: 6 }), /monitor_priority/);
  fails(withOptions({ follow_redirects: "yes" }), /true or false/);
  fails(withHttp({ tags: ["ok", 3] }), /tags must be a list/);
  fails(withAssertions([{ type: "jsonpath", operator: "is", target: 1 }]), /type must be one of/);
  fails(withAssertions([{ type: "statusCode", operator: "contains", target: 200 }]), /operator for statusCode must be one of/);
  fails(withAssertions([{ type: "statusCode", operator: "is", target: 99 }]), /target for statusCode/);
  fails(withAssertions([{ type: "certificate", operator: "isInMoreThan", target: 14 }]), /not supported on http tests/);
  fails(withAssertions([{ type: "header", operator: "is", target: "x" }]), /property must be a header name/);
  fails(withAssertions([{ type: "body", operator: "matches", target: "(" }]), /invalid regular expression/);
  fails(withAssertions([{ type: "body", operator: "matches", target: "(a+)+$" }]), /nested quantifiers/);
  fails(withAssertions([{ type: "body", operator: "matches", target: "(a)\\1" }]), /back-references/);
  const ssl = (request: Record<string, unknown>) => ({ ...SSL_DD, config: { ...SSL_DD.config, request } });
  fails(ssl({}), /host must be a hostname/);
  fails(ssl({ host: "https://example.com" }), /host must be a hostname/);
  fails(ssl({ host: "example.com", port: 70000 }), /port must be an integer between 1 and 65535/);
  fails(ssl({ host: "example.com", port: "abc" }), /port/);
  fails({ ...SSL_DD, config: { ...SSL_DD.config, assertions: [{ type: "statusCode", operator: "is", target: 200 }] } }, /not supported on ssl tests/);
});

test("validation: private and local targets are refused unless DATACAT_SYNTHETICS_ALLOW_PRIVATE", () => {
  assert.equal(syntheticsAllowPrivate({}), false);
  assert.equal(syntheticsAllowPrivate({ DATACAT_SYNTHETICS_ALLOW_PRIVATE: "TRUE" }), true);
  assert.equal(syntheticsAllowPrivate({ DATACAT_ALLOW_PRIVATE_WEBHOOKS: "true" }), false, "independent of the webhook flag");
  const at = (url: string) => normalizeTest(withRequest({ url }));
  for (const url of [
    "http://127.0.0.1/",
    "http://169.254.169.254/",
    "http://10.1.2.3/",
    "http://[::1]/",
    "http://localhost:3000/",
    "http://api.internal/",
    "http://box.local/",
  ])
    assert.throws(() => checkTestTarget(at(url), targetGuard(false)), /DATACAT_SYNTHETICS_ALLOW_PRIVATE/, url);
  checkTestTarget(at("http://127.0.0.1/"), targetGuard(true));
  checkTestTarget(at("https://example.com/"), targetGuard(false));
});

test("regular expressions: safe patterns compile, catastrophic ones are refused", () => {
  assert.ok(compileSafeRegex("^ok \\d+$", "t").test("ok 12"));
  for (const p of ["(a+)+", "(a*)*b", "(x+){2,}", "(.*a){3}"]) assert.throws(() => compileSafeRegex(p, "t"), /nested quantifiers/, p);
  assert.throws(() => compileSafeRegex("a".repeat(501), "t"), /at most 500/);
});

const obs = (o: Partial<Observation> = {}): Observation => ({
  durationMs: 120,
  statusCode: 200,
  headers: { "content-type": "application/json", "x-build": "abc-123" },
  body: '{"status":"ready"}',
  certExpiresAt: null,
  failure: null,
  ...o,
});
const one = async (type: string, operator: string, target: number | string, o: Partial<Observation> = {}, property?: string) =>
  (
    await evaluateAssertions(
      [{ type: type as "statusCode", operator, target, ...(property ? { property } : {}) }],
      obs(o),
      type === "certificate" ? "ssl" : "http",
      0,
    )
  )[0];

test("assertions: status code and response time operators", async () => {
  assert.equal((await one("statusCode", "is", 200)).valid, true);
  assert.equal((await one("statusCode", "is", 200, { statusCode: 503 })).valid, false);
  assert.equal((await one("statusCode", "isNot", 500)).valid, true);
  assert.equal((await one("statusCode", "isNot", 200)).valid, false);
  assert.equal((await one("statusCode", "lessThan", 400)).valid, true);
  assert.equal((await one("statusCode", "lessThan", 200)).valid, false);
  assert.equal((await one("statusCode", "moreThan", 199)).valid, true);
  assert.equal((await one("statusCode", "moreThan", 200)).valid, false);
  assert.equal((await one("responseTime", "lessThan", 5000)).valid, true);
  assert.equal((await one("responseTime", "lessThan", 100)).valid, false);
  assert.equal((await one("responseTime", "moreThan", 100)).valid, true);
  assert.equal((await one("responseTime", "moreThan", 500)).valid, false);
  assert.equal((await one("responseTime", "lessThan", 5000, { durationMs: 7341.6 })).actual, 7342);
});

test("assertions: body operators", async () => {
  for (const [op, target, valid] of [
    ["contains", "ready", true],
    ["contains", "down", false],
    ["doesNotContain", "down", true],
    ["doesNotContain", "ready", false],
    ["is", '{"status":"ready"}', true],
    ["is", "ready", false],
    ["isNot", "ready", true],
    ["isNot", '{"status":"ready"}', false],
    ["matches", '"status":"r\\w+"', true],
    ["matches", "^down", false],
    ["doesNotMatch", "^down", true],
    ["doesNotMatch", "ready", false],
  ] as const) {
    const r = await one("body", op, target);
    assert.equal(r.valid, valid, `${op} ${target}`);
    assert.equal(r.actual, null, "bodies are never stored");
  }
});

test("assertions: header operators, case-insensitive names, missing headers", async () => {
  assert.equal((await one("header", "is", "abc-123", {}, "X-Build")).valid, true);
  assert.equal((await one("header", "is", "abc", {}, "x-build")).valid, false);
  assert.equal((await one("header", "isNot", "abc", {}, "x-build")).valid, true);
  assert.equal((await one("header", "contains", "json", {}, "content-type")).valid, true);
  assert.equal((await one("header", "doesNotContain", "json", {}, "content-type")).valid, false);
  assert.equal((await one("header", "matches", "^abc-\\d+$", {}, "x-build")).valid, true);
  assert.equal((await one("header", "doesNotMatch", "^abc", {}, "x-build")).valid, false);
  const missing = await one("header", "contains", "x", {}, "x-none");
  assert.deepEqual([missing.valid, missing.actual], [false, null]);
  assert.equal((await one("header", "doesNotContain", "x", {}, "x-none")).valid, true);
  assert.equal(assertionMessage(missing), 'Assertion failed: header x-none contains "x", got no such header');
});

test("assertions: certificate days left, and messages", async () => {
  const day = 86_400_000;
  const ok = await one("certificate", "isInMoreThan", 14, { certExpiresAt: 30 * day, statusCode: null });
  assert.deepEqual([ok.valid, ok.actual], [true, 30]);
  const soon = await one("certificate", "isInMoreThan", 14, { certExpiresAt: 10 * day, statusCode: null });
  assert.equal(soon.valid, false);
  assert.equal(assertionMessage(soon), "Certificate expires in 10 days (expected more than 14)");
  const expired = await one("certificate", "isInMoreThan", 14, { certExpiresAt: -2 * day, statusCode: null });
  assert.equal(assertionMessage(expired), "Certificate expired 2 days ago (expected more than 14 days left)");
  assert.equal(assertionMessage(await one("statusCode", "is", 200, { statusCode: 503 })), "Assertion failed: status code is 200, got 503");
  assert.equal(assertionMessage(await one("statusCode", "lessThan", 400, { statusCode: 503 })), "Assertion failed: status code less than 400, got 503");
  assert.equal(
    assertionMessage(await one("responseTime", "lessThan", 5000, { durationMs: 7342 })),
    "Assertion failed: response time less than 5000 ms, got 7342 ms",
  );
  assert.equal(assertionMessage(await one("body", "doesNotContain", "ready")), 'Assertion failed: body does not contain "ready"');
});

test("judge: a request failure fails every assertion and wins the message; a pass has no error", async () => {
  const assertions = normalizeTest(HTTP_DD).config.assertions;
  const down = await judge(
    assertions,
    obs({ statusCode: null, durationMs: null, failure: { code: "TIMEOUT", message: "Error: connect ETIMEDOUT v1.creator.v4mos.ai:443" } }),
    "http",
  );
  assert.deepEqual([down.passed, down.failure_code, down.error], [false, "TIMEOUT", "Error: connect ETIMEDOUT v1.creator.v4mos.ai:443"]);
  assert.ok(down.assertions.every((a) => !a.valid && a.actual === null));
  const slow = await judge(assertions, obs({ durationMs: 7342 }), "http");
  assert.deepEqual([slow.passed, slow.failure_code, slow.error], [false, "ASSERTION_FAILED", "Assertion failed: response time less than 5000 ms, got 7342 ms"]);
  const ok = await judge(assertions, obs(), "http");
  assert.deepEqual([ok.passed, ok.error, ok.failure_code], [true, null, null]);
});

test("monitor value: min_failure_duration, recovery, pause and missing data", () => {
  const now = 1_000_000_000;
  const base = { paused: false, tickEvery: 300, minFailureDuration: 300, maxRunMs: 60_000, now };
  const result = (ago: number, passed: boolean) => ({ ts: now - ago, finishedAt: now - ago + 500, passed });
  const failingSince = (ms: number) => ({ ...base, latest: result(1000, false), streakStart: now - ms });
  assert.equal(syntheticAlertValue(failingSince(299_000)), 0, "failing for less than min_failure_duration");
  assert.equal(syntheticAlertValue(failingSince(300_000)), 1, "failing for min_failure_duration");
  assert.equal(syntheticAlertValue({ ...failingSince(0), minFailureDuration: 0 }), 1, "0 alerts on the first failed result");
  assert.equal(syntheticAlertValue({ ...base, latest: result(1000, true), streakStart: null }), 0, "latest passed");
  assert.equal(syntheticAlertValue({ ...failingSince(900_000), paused: true }), 0, "paused");
  assert.equal(syntheticAlertValue({ ...base, latest: null, streakStart: null }), null, "no result yet");
  const finishedAgo = (ms: number) => ({ ...base, latest: { ts: now - ms - 1000, finishedAt: now - ms, passed: false }, streakStart: now - 2_000_000 });
  assert.equal(syntheticAlertValue(finishedAgo(900_001)), null, "no run finished within 3 intervals");
  assert.equal(syntheticAlertValue(finishedAgo(900_000)), 1);
});

test("monitor value: runs longer than the interval still alert (staleness counts from the finish, and allows the longest run)", () => {
  const now = 1_000_000_000;
  // tick 60 s, timeout 60 s, 2 retries of 30 s: a run against a hanging host takes ~240 s
  const maxRunMs = 60_000 * 3 + 30_000 * 2;
  const s = { paused: false, tickEvery: 60, minFailureDuration: 0, maxRunMs, now };
  const latest = { ts: now - 250_000, finishedAt: now - 10_000, passed: false };
  assert.equal(syntheticAlertValue({ ...s, latest, streakStart: latest.ts }), 1, "check time 250 s ago, older than 3 intervals, still alerts");
  const waiting = { ts: now - 290_000, finishedAt: now - 290_000 + maxRunMs, passed: false };
  assert.equal(syntheticAlertValue({ ...s, latest: waiting, streakStart: waiting.ts }), 1, "next run still in progress");
  const silent = { ts: now - 600_000, finishedAt: now - 300_001, passed: false };
  assert.equal(syntheticAlertValue({ ...s, latest: silent, streakStart: silent.ts }), null, "nothing finished within interval + longest run");
});

test("monitor query: synthetics alert", () => {
  const p = parseMonitorQuery("synthetics alert", 'synthetics("abc-def-ghi") > 0');
  assert.deepEqual([p.kind, p.testId, p.op, p.threshold], ["synthetics", "abc-def-ghi", ">", 0]);
  assert.equal(parseMonitorQuery("metric alert", 'synthetics("abc-def-ghi") >= 1').kind, "synthetics");
  assert.throws(() => validateMonitorQuery("synthetics alert", 'synthetics("abc-def-ghi")'), /must end with a comparison/);
  assert.throws(() => validateMonitorQuery("synthetics alert", 'synthetics("../x") > 0'), /synthetics\("abc-def-ghi"\) > 0/);
  assert.throws(() => validateMonitorQuery("synthetics alert", "avg(last_5m):cpu{*} > 1"), /Synthetics monitor query/);
});

const ctx = (state: "OK" | "Alert" | "Warn" | "No Data", prev: "OK" | "Alert" | "Warn" | "No Data", vars?: Record<string, string>) => ({
  state,
  prev,
  value: 1,
  threshold: 0,
  tags: ["test_id:abc-def-ghi", "service:creator-studio"],
  name: "m",
  id: 1,
  vars,
});
const MESSAGE = [
  "{{#is_alert}}{{^is_renotify}}API fora do ar: {{{synthetics.attributes.result.failure.message}}} @webhook-gchat-creator-studio{{/is_renotify}}",
  "{{#is_renotify}}Ainda fora do ar desde {{local_time 'last_triggered_at' 'America/Sao_Paulo'}} @webhook-gchat-creator-studio-lembrete{{/is_renotify}}{{/is_alert}}",
  '{{#is_recovery}}Voltou {{eval "last_triggered_at_epoch/1000"}}@webhook-gchat-creator-studio{{/is_recovery}}',
  "{{#is_warning}}warn{{/is_warning}}{{#is_no_data}}sem dados{{/is_no_data}}",
].join("\n");

test("render: is_renotify keeps is_alert true, and renotify-only handles notify only on renotifications", () => {
  const vars = { "synthetics.attributes.result.failure.message": "Assertion failed: status code is 200, got 503" };
  const first = render(MESSAGE, ctx("Alert", "OK", vars));
  assert.match(first, /^API fora do ar: Assertion failed: status code is 200, got 503 @webhook-gchat-creator-studio$/m);
  assert.doesNotMatch(first, /Ainda/);
  assert.deepEqual(messageHandles(render(MESSAGE, ctx("Alert", "OK"), true)), ["webhook-gchat-creator-studio"]);
  const again = render(MESSAGE, ctx("Alert", "Alert", vars));
  assert.match(again, /^Ainda fora do ar desde  @webhook-gchat-creator-studio-lembrete$/m);
  assert.doesNotMatch(again, /API fora do ar/);
  assert.deepEqual(messageHandles(render(MESSAGE, ctx("Alert", "Alert"), true)), ["webhook-gchat-creator-studio-lembrete"]);
  const recovered = render(MESSAGE, ctx("OK", "Alert"));
  assert.match(recovered, /^Voltou @webhook-gchat-creator-studio$/m);
  assert.equal(render("{{#is_warning}}{{#is_renotify}}w{{/is_renotify}}{{/is_warning}}", ctx("Warn", "Warn")), "w");
  assert.equal(render("{{#is_renotify}}x{{/is_renotify}}", ctx("No Data", "No Data")), "");
});

test("render: triple mustache, synthetic variables, tags and unknown helpers leave no braces", () => {
  const vars = {
    "synthetics.attributes.result.failure.message": "Error: <timeout> & retry",
    "synthetics.attributes.result.failure.code": "TIMEOUT",
    "synthetics.attributes.test.name": "health",
    "synthetics.attributes.test.public_id": "abc-def-ghi",
  };
  const out = render(
    "{{{synthetics.attributes.result.failure.message}}}|{{synthetics.attributes.result.failure.code}}|{{ synthetics.attributes.test.name }}|{{{synthetics.attributes.test.public_id}}}|{{service.name}}|{{test_id}}|{{local_time 'last_triggered_at' 'America/Sao_Paulo'}}|{{eval \"x/1000\"}}|{{{unknown.var}}}|{{value}}",
    ctx("Alert", "OK", vars),
  );
  assert.equal(out, "Error: <timeout> & retry|TIMEOUT|health|abc-def-ghi|creator-studio|abc-def-ghi||||1");
  assert.equal(render("a {{{x}}} b", ctx("Alert", "OK", { x: "{{value}} {{{y}}}" })), "a {{value}} {{{y}}} b", "inserted values are not templates");
});

test("validation: a run (every attempt's timeout plus retry waits) may take at most 300 s", () => {
  assert.equal(maxRunMs(normalizeTest(HTTP_DD)), 30_000 * 2 + 30_000);
  assert.equal(maxRunMs(normalizeTest(SSL_DD)), 30_000 * 2 + 60_000);
  normalizeTest(withRequest({ timeout: 60 }));
  normalizeTest(
    withHttp({ config: { ...HTTP_DD.config, request: { ...HTTP_DD.config.request, timeout: 60 } }, options: { retry: { count: 3, interval: 20_000 } } }),
  );
  fails(
    withHttp({ config: { ...HTTP_DD.config, request: { ...HTTP_DD.config.request, timeout: 60 } }, options: { retry: { count: 3, interval: 60_000 } } }),
    /allows a run of 420 s; at most 300 s/,
  );
});

// Patterns that slip past the static check yet backtrack for tens of seconds on a short input.
const CATASTROPHIC: [string, string][] = [
  ["((a+))+$", "a".repeat(28) + "b"],
  ["(a|a)*$", "a".repeat(32) + "b"],
  ["(a|aa)+$", "a".repeat(60) + "b"],
  ["\\d*\\d*\\d*\\d*x$", "1".repeat(20_000)],
];

test("ReDoS: catastrophic patterns time out in the regex worker without blocking the event loop", async () => {
  for (const [pattern, input] of CATASTROPHIC) {
    compileSafeRegex(pattern, "t");
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 10);
    const started = Date.now();
    const outcome = await regexTest(pattern, input);
    clearInterval(ticker);
    const took = Date.now() - started;
    assert.deepEqual(outcome, { timedOut: true }, pattern);
    assert.ok(took < 2000, `${pattern} took ${took} ms`);
    assert.ok(ticks >= Math.floor(REGEX_TIMEOUT_MS / 10) / 2, `event loop kept running (${ticks} ticks)`);
  }
  assert.deepEqual(await regexTest("^ok \\d+$", "ok 12"), { matched: true }, "a new worker serves later patterns");
  assert.deepEqual(await regexTest("^down", "ok"), { matched: false });
});

test("ReDoS: a timed-out regex fails its assertion with a clear message", async () => {
  const body = "a".repeat(28) + "b";
  const r = await judge([{ type: "body", operator: "matches", target: "((a+))+$" }], obs({ body }), "http");
  assert.deepEqual([r.passed, r.failure_code, r.error], [false, "ASSERTION_FAILED", "Assertion failed: body matches /((a+))+$/ timed out"]);
  assert.deepEqual(r.assertions[0], { type: "body", operator: "matches", target: "((a+))+$", actual: null, valid: false });
  const h = await judge(
    [{ type: "header", property: "x-build", operator: "doesNotMatch", target: "(a|a)*$" }],
    obs({ headers: { "x-build": "a".repeat(32) + "b" } }),
    "http",
  );
  assert.equal(h.error, "Assertion failed: header x-build does not match /(a|a)*$/ timed out");
  const fine = await judge([{ type: "body", operator: "matches", target: '"status":"\\w+"' }], obs(), "http");
  assert.equal(fine.passed, true);
});

test("render: is_match / is_exact_match against tag values (several values OR'd, ^ negates)", () => {
  const c = { ...ctx("Alert", "OK"), tags: ["env:production", "host:web-1"] };
  assert.equal(render('{{#is_match "env.name" "prod"}}P @webhook-prod{{/is_match}}', c), "P @webhook-prod");
  assert.equal(render('{{#is_match "env" "staging" "prod"}}P{{/is_match}}', c), "P");
  assert.equal(render('{{#is_match "env.name" "Prod"}}P{{/is_match}}', c), "", "case-sensitive");
  assert.equal(render('{{#is_exact_match "env.name" "prod"}}P{{/is_exact_match}}', c), "");
  assert.equal(render('{{#is_exact_match "env.name" "production"}}P{{/is_exact_match}}', c), "P");
  assert.equal(render('{{^is_match "env.name" "prod"}}not prod{{/is_match}}', c), "");
  assert.equal(render('{{^is_exact_match "host.name" "web-2"}}not web-2{{/is_exact_match}}', c), "not web-2");
  assert.equal(render('{{#is_match "missing" "x"}}x{{/is_match}}', c), "");
  assert.deepEqual(
    messageHandles(render('{{#is_match "env.name" "prod"}}@webhook-prod{{/is_match}}{{^is_match "env.name" "prod"}}@webhook-dev{{/is_match}}', c, true)),
    ["webhook-prod"],
  );
  assert.equal(render('{{#is_alert}}{{#is_match "host.name" "web"}}web down{{/is_match}}{{/is_alert}}', c), "web down", "nested in a flag section");
  assert.equal(render('{{#some_helper "x"}}kept{{/some_helper}}', c), "kept", "other helpers keep their content");
});

test("render: a typical existing monitor message renders exactly as before (origin/develop)", () => {
  const msg =
    "{{#is_alert}}CPU on {{host.name}} is {{value}} (threshold {{threshold}}, warn {{warn_threshold}}) @webhook-x{{/is_alert}}\n" +
    "{{#is_warning}}Warning on {{host.name}}{{/is_warning}}\n{{#is_recovery}}{{host.name}} recovered @slack-ops{{/is_recovery}}\n" +
    "{{^is_alert}}not alerting{{/is_alert}} {{#is_no_data}}no data{{/is_no_data}} env={{env}} {{ service.name }} @someone@example.com";
  const alert = {
    state: "Alert" as const,
    prev: "OK" as const,
    value: 93.21234,
    threshold: 90,
    warn: 80,
    tags: ["host:web-1", "env:prod", "service:api"],
    name: "m",
    id: 1,
  };
  assert.equal(render(msg, alert), "CPU on web-1 is 93.212 (threshold 90, warn 80) @webhook-x\n\n\n  env=prod api @someone@example.com");
  assert.equal(
    render(msg, alert, true),
    "CPU on {{host.name}} is {{value}} (threshold {{threshold}}, warn {{warn_threshold}}) @webhook-x\n\n\n  env={{env}} {{ service.name }} @someone@example.com",
  );
  const recovered = { state: "OK" as const, prev: "Alert" as const, value: null, threshold: 90, tags: ["host:web-1", "env:prod"], name: "m", id: 1 };
  assert.equal(render(msg, recovered), "\n\nweb-1 recovered @slack-ops\nnot alerting  env=prod  @someone@example.com");
  const noData = { state: "No Data" as const, prev: "OK" as const, value: null, threshold: 90, tags: [], name: "m", id: 1 };
  assert.equal(render(msg, noData), "\n\n\nnot alerting no data env=  @someone@example.com");
  assert.deepEqual(messageHandles(render(msg, alert, true)), ["webhook-x", "someone@example.com"]);
});

test("run budget: each regular expression assertion adds its time limit (and a margin) to every attempt", () => {
  const regex = (operator: string) => ({ type: "body", operator, target: "ok" });
  const def = normalizeTest(
    withHttp({
      config: { ...HTTP_DD.config, assertions: [...HTTP_DD.config.assertions, regex("matches"), regex("doesNotMatch"), regex("contains")] },
      options: { retry: { count: 1, interval: 30_000 } },
    }),
  );
  assert.equal(maxRunMs(def), (30_000 + 2 * REGEX_BUDGET_MS) * 2 + 30_000);
  assert.ok(REGEX_BUDGET_MS > REGEX_TIMEOUT_MS);
  // 60 s timeout, 3 retries of 20 s: 300 s exactly without regexes, over the cap with one
  const atCap = { config: { ...HTTP_DD.config, request: { ...HTTP_DD.config.request, timeout: 60 } }, options: { retry: { count: 3, interval: 20_000 } } };
  normalizeTest(withHttp(atCap));
  fails(withHttp({ ...atCap, config: { ...atCap.config, assertions: [regex("matches")] } }), /allows a run of 304 s; at most 300 s/);
});

/** A worker stand-in that never starts, or reports an error before it does. */
function fakeWorker(behavior: "error" | "silent"): WorkerLike {
  const w = new EventEmitter() as EventEmitter & { postMessage: () => void; terminate: () => Promise<number>; unref: () => void };
  w.postMessage = () => undefined;
  w.terminate = async () => 0;
  w.unref = () => undefined;
  if (behavior === "error") setImmediate(() => w.emit("error", new Error("spawn failed")));
  return w as unknown as WorkerLike;
}

test("regex worker: a worker that cannot start fails the job with an error, and the next job tries a fresh one", async () => {
  let spawned = 0;
  const throwing = createRegexRunner(() => {
    spawned++;
    throw new Error("no threads");
  });
  assert.deepEqual(await throwing("a", "a"), { error: "regex worker unavailable: no threads" });
  assert.deepEqual(await throwing("a", "a"), { error: "regex worker unavailable: no threads" });
  assert.equal(spawned, 2, "a new worker is tried for the next job");

  const erroring = createRegexRunner(() => fakeWorker("error"));
  assert.deepEqual(await erroring("a", "a"), { error: "regex worker unavailable: spawn failed" });

  const silent = createRegexRunner(() => fakeWorker("silent"), 200, 50);
  const started = Date.now();
  assert.deepEqual(await silent("a", "a"), { error: "regex worker unavailable: regex worker did not start within 50 ms" });
  assert.ok(Date.now() - started < 1000);

  let attempt = 0;
  const recovering = createRegexRunner(() =>
    ++attempt === 1
      ? fakeWorker("error")
      : new Worker(
          "const { parentPort } = require('node:worker_threads'); parentPort.on('message', ({ pattern, input }) => parentPort.postMessage({ matched: new RegExp(pattern).test(input) }));",
          { eval: true },
        ),
  );
  assert.ok("error" in (await recovering("a", "a")));
  assert.deepEqual(await recovering("^a", "abc"), { matched: true }, "recovers with a working worker");

  const shared = await judge([{ type: "body", operator: "matches", target: "ready" }], obs(), "http");
  assert.equal(shared.passed, true, "the shared runner is unaffected");
});

test("render: {{#is_alert }} with a trailing space is not a section (its content always shows, as before)", () => {
  assert.equal(render("{{#is_alert }}x{{/is_alert}}", ctx("OK", "OK")), "x");
  assert.deepEqual(messageHandles(render("{{#is_alert }}@webhook-x{{/is_alert}}", ctx("OK", "OK"), true)), ["webhook-x"]);
});

test("redaction: query values and header values are hidden, names kept", () => {
  assert.equal(
    redactUrl("https://api.example.com/v1/health?api_key=s3cret&region=us"),
    `https://api.example.com/v1/health?api_key=${REDACTED_HEADER_VALUE}&region=…`,
  );
  assert.equal(redactUrl("https://api.example.com/health"), "https://api.example.com/health", "unchanged without a query");
  assert.equal(redactUrl("https://API.example.com:8443/a?x=1#frag"), "https://api.example.com:8443/a?x=…#frag");
  assert.deepEqual(redactConfig({ request: { url: "https://h/p?t=1", headers: { Authorization: "Bearer x" }, timeout: 30 }, assertions: [] }), {
    request: { url: "https://h/p?t=…", headers: { Authorization: "…" }, timeout: 30 },
    assertions: [],
  });
  assert.deepEqual(redactConfig({ request: { host: "h", port: 443 } }), { request: { host: "h", port: 443 } });
});

test("redaction: hidden values are restored only while the test targets the same origin", () => {
  const stored = { subtype: "http", config: { request: { url: "https://api.example.com/health?api_key=s3cret", headers: { Authorization: "Bearer t0ken" } } } };
  const submit = (url: string, headers: Record<string, string>) =>
    restoreHidden(normalizeTest(withRequest({ url, headers })), stored).config.request as { url: string; headers: Record<string, string> };
  assert.deepEqual(submit("https://api.example.com/health?api_key=…", { authorization: "…" }), {
    ...submit("https://api.example.com/health?api_key=…", { authorization: "…" }),
    url: "https://api.example.com/health?api_key=s3cret",
    headers: { authorization: "Bearer t0ken" },
  });
  assert.equal(submit("https://api.example.com/other", { Authorization: "…" }).headers.Authorization, "Bearer t0ken", "same origin, another path");
  assert.equal(submit("https://api.example.com/health?api_key=new", {}).url, "https://api.example.com/health?api_key=new", "a new value replaces it");
  const refused = (url: string, headers: Record<string, string>, re: RegExp) =>
    assert.throws(
      () => submit(url, headers),
      (e: unknown) => e instanceof HttpError && e.status === 400 && re.test(e.message),
      url,
    );
  refused("https://attacker.example/collect", { Authorization: "…" }, /Re-enter the value of header Authorization: the test's URL changed/);
  refused("http://api.example.com/health", { Authorization: "…" }, /URL changed/);
  refused("https://api.example.com:444/health", { Authorization: "…" }, /URL changed/);
  refused("https://attacker.example/health?api_key=…", {}, /re-enter the hidden query parameter values/);
  refused("https://api.example.com/health?api_key=…&more=1", {}, /re-enter the hidden query parameter values/);
  refused("https://api.example.com/health", { "X-New": "…" }, /X-New: send the header's value/);
  assert.throws(
    () => restoreHidden(normalizeTest(withRequest({ headers: { A: "…" } })), { subtype: "ssl", config: { request: { host: "h" } } }),
    /URL changed/,
  );
});

test("regex worker: an assertion whose regular expression could not run fails with a clear message", () => {
  assert.equal(
    assertionMessage({ type: "body", operator: "matches", target: "ready", actual: null, valid: false, regexError: "regex worker unavailable: no threads" }),
    "Assertion failed: body matches /ready/ could not be evaluated (regex worker unavailable: no threads)",
  );
});
