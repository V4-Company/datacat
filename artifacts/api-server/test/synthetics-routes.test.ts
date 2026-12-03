import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";
import { pool } from "@workspace/db";
import { migrateDatabase } from "../src/lib/migrate";
import syntheticsRouter from "../src/routes/synthetics";
import { leaseDueTests, pruneSyntheticResults, type TestRow } from "../src/lib/syntheticsStore";
import { runLeased } from "../src/jobs/synthetics";
import { evaluateMonitor } from "../src/jobs/monitors";
import { REDACTED_HEADER_VALUE } from "../src/lib/synthetics";

// Route and scheduler tests against a real PostgreSQL (DATABASE_URL, as in CI); skipped with the placeholder URL the test
// script uses otherwise. Rows are written in organizations no real installation uses and removed afterwards.
const skip = /@127\.0\.0\.1:1\//.test(process.env.DATABASE_URL ?? "") && "needs a PostgreSQL DATABASE_URL";

const BASE_ORG = 2_000_000_000 + Math.floor(Math.random() * 1_000_000);
const [ORG_A, ORG_B, ORG_C, ORG_D, ORG_E] = [0, 1, 2, 3, 4].map((i) => BASE_ORG + i);
const ORGS = [ORG_A, ORG_B, ORG_C, ORG_D, ORG_E];

// The real authMiddleware needs users and keys; this one sets the same request fields from test headers: a key pair by
// default, or a signed-in member/admin with x-test-role.
function fakeAuth(req: Request, _res: Response, next: NextFunction) {
  const org = req.get("x-test-org");
  const role = req.get("x-test-role");
  if (org) req.orgId = Number(org);
  if (org && role) {
    req.sessionUser = { id: "u1" } as Request["sessionUser"];
    req.authUser = { id: "u1", orgId: Number(org), role, email: "u@example.com" } as Request["authUser"];
  }
  if (org && !role) req.viaKeys = true;
  next();
}

const target = http.createServer((req, res) => {
  res.writeHead(req.url === "/down" ? 503 : 200);
  res.end("ok");
});
let api = "";
let targetBase = "";
let server: http.Server;

before(async () => {
  if (skip) return;
  // the targets below are on 127.0.0.1
  process.env.DATACAT_SYNTHETICS_ALLOW_PRIVATE = "true";
  await migrateDatabase();
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  targetBase = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
  const app = express();
  app.use(express.json());
  app.use("/api", fakeAuth, syntheticsRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/synthetics`;
});

after(async () => {
  if (skip) return;
  for (const table of ["synthetic_results", "synthetic_tests", "monitors", "events", "notification_log"])
    await pool.query(`delete from ${table} where org_id = any($1)`, [ORGS]);
  server.close();
  target.close();
  await pool.end();
});

async function call(method: string, path: string, org: number | null, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(org ? { "x-test-org": String(org) } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const definition = (urlPath: string, patch: Record<string, unknown> = {}) => ({
  name: "health",
  type: "api",
  subtype: "http",
  config: { request: { method: "GET", url: `${targetBase}${urlPath}`, timeout: 5 }, assertions: [{ type: "statusCode", operator: "is", target: 200 }] },
  options: { tick_every: 300, monitor_name: "[app] api down", monitor_priority: 2, monitor_options: { renotify_interval: 30, renotify_occurrences: 4 } },
  message: "{{#is_alert}}{{{synthetics.attributes.result.failure.message}}}{{/is_alert}}",
  tags: ["service:app"],
  ...patch,
});
const monitorOf = async (id: number) => (await pool.query("select * from monitors where id=$1", [id])).rows[0];
const testRow = async (publicId: string): Promise<TestRow> => (await pool.query("select * from synthetic_tests where public_id=$1", [publicId])).rows[0];
const create = async (org: number, def = definition("/ok")) => (await call("POST", "/tests/api", org, def)).json;

/** Runs a test as the scheduler would: lease it (it is due after a create or update) and run it. */
async function runScheduled(publicId: string) {
  await pool.query("update synthetic_tests set next_run_at = 0 where public_id=$1", [publicId]);
  const leased = (await leaseDueTests(500, Date.now())).filter((r) => r.public_id === publicId);
  assert.equal(leased.length, 1, `${publicId} leased`);
  return runLeased(leased[0]);
}

test("auth: no credentials is 401, keys that do not resolve to an organization 403", { skip }, async () => {
  assert.equal((await call("GET", "/tests", null)).status, 401);
  assert.equal((await call("POST", "/tests/api", null, definition("/ok"))).status, 401);
  assert.equal((await call("GET", "/tests", null, undefined, { "dd-api-key": "x", "dd-application-key": "y" })).status, 403);
});

test("create, run, alert, pause and delete keep the test's monitor in sync; triggered runs never change it", { skip }, async () => {
  const bad = await call("POST", "/tests/api", ORG_A, { ...definition("/ok"), config: { request: { url: `${targetBase}/ok` }, assertions: [] } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.errors[0], /at least one assertion/);

  const created = await call("POST", "/tests/api", ORG_A, definition("/ok"));
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const t = created.json;
  assert.match(t.public_id, /^[a-z0-9]{3}-[a-z0-9]{3}-[a-z0-9]{3}$/);
  assert.deepEqual([t.type, t.subtype, t.status, t.last_result, t.uptime_24h], ["api", "http", "live", null, null]);
  const mon = await monitorOf(t.monitor_id);
  assert.deepEqual(
    [mon.org_id, mon.type, mon.query, mon.name, mon.priority],
    [ORG_A, "synthetics alert", `synthetics("${t.public_id}") > 0`, "[app] api down", 2],
  );
  assert.deepEqual([mon.options.renotify_interval, mon.options.renotify_occurrences, mon.options.notify_no_data], [30, 4, false]);

  const ran = await call("POST", "/tests/trigger", ORG_A, { tests: [{ public_id: t.public_id }] });
  assert.equal(ran.status, 200, JSON.stringify(ran.json));
  assert.deepEqual([ran.json.results[0].result.passed, ran.json.results[0].result.attempts, ran.json.results[0].result.source], [true, 1, "manual"]);
  assert.equal((await testRow(t.public_id)).running_until, null, "the trigger's claim is released");

  await call("PUT", `/tests/api/${t.public_id}`, ORG_A, definition("/down", { options: { min_failure_duration: 0, monitor_name: "[app] renamed" } }));
  assert.equal((await monitorOf(t.monitor_id)).name, "[app] renamed");
  const manualFail = await call("POST", "/tests/trigger", ORG_A, { tests: [{ public_id: t.public_id }] });
  assert.equal(manualFail.json.results[0].result.error, "Assertion failed: status code is 200, got 503");
  await evaluateMonitor(t.monitor_id);
  assert.equal((await monitorOf(t.monitor_id)).overall_state, "OK", "a failed manual run does not alert");

  const scheduled = await runScheduled(t.public_id);
  assert.equal(scheduled?.source, "scheduled");
  const alerting = await monitorOf(t.monitor_id);
  assert.equal(alerting.overall_state, "Alert");
  const event = (await pool.query("select title, text from events where monitor_id=$1 order by id desc limit 1", [t.monitor_id])).rows[0];
  assert.equal(event.title, "[Triggered] [app] renamed");
  assert.match(event.text, /^Assertion failed: status code is 200, got 503/);

  const got = (await call("GET", `/tests/${t.public_id}`, ORG_A)).json;
  assert.equal(got.last_result.source, "scheduled");
  assert.equal(got.uptime_24h, 0, "uptime counts scheduled runs only");
  const results = await call("GET", `/tests/${t.public_id}/results`, ORG_A);
  assert.deepEqual(
    results.json.results.map((r: { source: string }) => r.source),
    ["scheduled", "manual", "manual"],
  );
  assert.equal((await call("GET", `/tests/${t.public_id}/results?from_ts=0&to_ts=1`, ORG_A)).json.results.length, 0);

  assert.equal((await call("PUT", `/tests/${t.public_id}/status`, ORG_A, { new_status: "off" })).status, 400);
  const paused = await call("PUT", `/tests/${t.public_id}/status`, ORG_A, { new_status: "paused" });
  assert.deepEqual([paused.status, paused.json], [200, true]);
  assert.equal((await monitorOf(t.monitor_id)).overall_state, "OK", "a paused test does not alert");

  await call("PUT", `/tests/${t.public_id}/status`, ORG_A, { new_status: "live" });
  assert.equal((await monitorOf(t.monitor_id)).overall_state, "OK", "failures from before the pause do not count after resuming");
  await runScheduled(t.public_id);
  assert.equal((await monitorOf(t.monitor_id)).overall_state, "Alert", "a new failure after resuming alerts again");

  const deleted = await call("POST", "/tests/delete", ORG_A, { public_ids: [t.public_id] });
  assert.equal(deleted.json.deleted_tests[0].public_id, t.public_id);
  assert.equal(await monitorOf(t.monitor_id), undefined);
  assert.equal((await pool.query("select count(*)::int as n from synthetic_results where org_id=$1", [ORG_A])).rows[0].n, 0);
  assert.equal((await call("GET", `/tests/${t.public_id}`, ORG_A)).status, 404);
});

test("trigger: shares the per-organization limit of concurrent runs and answers 429 when it is reached", { skip }, async () => {
  const tests = [await create(ORG_E), await create(ORG_E), await create(ORG_E), await create(ORG_E)];
  await pool.query("update synthetic_tests set running_until = $2 where public_id = any($1)", [tests.slice(0, 3).map((t) => t.public_id), Date.now() + 60_000]);
  const busy = await call("POST", "/tests/trigger", ORG_E, { tests: [{ public_id: tests[3].public_id }] });
  assert.equal(busy.status, 429);
  assert.match(busy.json.errors[0], /At most 3 checks of an organization run at the same time/);
  const same = await call("POST", "/tests/trigger", ORG_E, { tests: [{ public_id: tests[0].public_id }] });
  assert.equal(same.status, 429);
  assert.match(same.json.errors[0], /already running/);
  assert.equal((await call("POST", "/tests/trigger", ORG_E, { tests: tests.map((t) => ({ public_id: t.public_id })) })).status, 400, "at most 3 per call");
  await pool.query("update synthetic_tests set running_until = null where org_id=$1", [ORG_E]);
  assert.equal((await call("POST", "/tests/trigger", ORG_E, { tests: [{ public_id: tests[3].public_id }] })).status, 200);
  await call("POST", "/tests/delete", ORG_E, { public_ids: tests.map((t) => t.public_id) });
});

test("header values: members see a placeholder, admins see them, and a PUT with the placeholder keeps the value", { skip }, async () => {
  const def = definition("/ok", { config: { ...definition("/ok").config, request: { url: `${targetBase}/ok`, headers: { Authorization: "Bearer s3cret" } } } });
  const t = await create(ORG_B, def);
  const member = { "x-test-role": "member" };
  const admin = { "x-test-role": "admin" };
  assert.deepEqual(t.config.request.headers, { Authorization: REDACTED_HEADER_VALUE }, "key pairs see the placeholder too");
  assert.deepEqual((await call("GET", `/tests/${t.public_id}`, ORG_B, undefined, member)).json.config.request.headers, { Authorization: "…" });
  assert.deepEqual((await call("GET", "/tests", ORG_B, undefined, member)).json.tests[0].config.request.headers, { Authorization: "…" });
  assert.deepEqual((await call("GET", `/tests/${t.public_id}`, ORG_B, undefined, admin)).json.config.request.headers, { Authorization: "Bearer s3cret" });

  const roundTrip = {
    ...def,
    name: "renamed",
    config: { ...def.config, request: { ...def.config.request, headers: { authorization: REDACTED_HEADER_VALUE } } },
  };
  assert.equal((await call("PUT", `/tests/api/${t.public_id}`, ORG_B, roundTrip, member)).status, 200);
  assert.deepEqual((await testRow(t.public_id)).config.request, {
    ...(await testRow(t.public_id)).config.request,
    headers: { authorization: "Bearer s3cret" },
  });
  const unknown = { ...def, config: { ...def.config, request: { ...def.config.request, headers: { "X-New": REDACTED_HEADER_VALUE } } } };
  const refused = await call("PUT", `/tests/api/${t.public_id}`, ORG_B, unknown, member);
  assert.equal(refused.status, 400);
  assert.match(refused.json.errors[0], /X-New: send the header's value/);
  await call("POST", "/tests/delete", ORG_B, { public_ids: [t.public_id] });
});

test("hidden values follow the target: a changed origin cannot reuse a stored credential; query values are hidden too", { skip }, async () => {
  let attackerHits = 0;
  const attacker = http.createServer((_req, res) => {
    attackerHits++;
    res.end("ok");
  });
  await new Promise<void>((r) => attacker.listen(0, "127.0.0.1", r));
  const attackerBase = `http://127.0.0.1:${(attacker.address() as AddressInfo).port}`;
  const member = { "x-test-role": "member" };
  const admin = { "x-test-role": "admin" };
  const withRequest = (request: Record<string, unknown>) => definition("/ok", { config: { ...definition("/ok").config, request } });
  const def = withRequest({ url: `${targetBase}/ok?api_key=s3cret&region=us`, headers: { Authorization: "Bearer s3cret" } });
  const t = await create(ORG_B, def);

  const seen = (await call("GET", `/tests/${t.public_id}`, ORG_B, undefined, member)).json.config.request;
  assert.equal(seen.url, `${targetBase}/ok?api_key=…&region=…`);
  assert.equal((await call("GET", `/tests/${t.public_id}`, ORG_B, undefined, admin)).json.config.request.url, `${targetBase}/ok?api_key=s3cret&region=us`);

  for (const who of [member, admin]) {
    const moved = await call("PUT", `/tests/api/${t.public_id}`, ORG_B, withRequest({ url: `${attackerBase}/collect`, headers: { Authorization: "…" } }), who);
    assert.equal(moved.status, 400);
    assert.match(moved.json.errors[0], /Re-enter the value of header Authorization: the test's URL changed/);
    const movedQuery = await call("PUT", `/tests/api/${t.public_id}`, ORG_B, withRequest({ url: `${attackerBase}/ok?api_key=…&region=…` }), who);
    assert.equal(movedQuery.status, 400);
  }
  assert.equal((await testRow(t.public_id)).config.request.url, `${targetBase}/ok?api_key=s3cret&region=us`, "the stored test is unchanged");
  assert.equal((await call("POST", "/tests/trigger", ORG_B, { tests: [{ public_id: t.public_id }] })).status, 200);
  assert.equal(attackerHits, 0, "the stored credential was never sent to the other origin");

  const roundTrip = await call("PUT", `/tests/api/${t.public_id}`, ORG_B, withRequest({ url: seen.url, headers: seen.headers }), member);
  assert.equal(roundTrip.status, 200, JSON.stringify(roundTrip.json));
  assert.deepEqual(
    [(await testRow(t.public_id)).config.request.url, (await testRow(t.public_id)).config.request.headers],
    [`${targetBase}/ok?api_key=s3cret&region=us`, { Authorization: "Bearer s3cret" }],
  );
  const newPath = await call("PUT", `/tests/api/${t.public_id}`, ORG_B, withRequest({ url: `${targetBase}/other`, headers: { Authorization: "…" } }), member);
  assert.equal(newPath.status, 200, "same origin, another path keeps the header");
  assert.deepEqual((await testRow(t.public_id)).config.request.headers, { Authorization: "Bearer s3cret" });

  attacker.close();
  await call("POST", "/tests/delete", ORG_B, { public_ids: [t.public_id] });
});

test("organization isolation: another organization's test is a 404 everywhere", { skip }, async () => {
  const t = await create(ORG_A);
  for (const [method, path, body] of [
    ["GET", `/tests/${t.public_id}`],
    ["GET", `/tests/api/${t.public_id}`],
    ["PUT", `/tests/api/${t.public_id}`, definition("/ok")],
    ["PUT", `/tests/${t.public_id}/status`, { new_status: "paused" }],
    ["GET", `/tests/${t.public_id}/results`],
    ["POST", "/tests/trigger", { tests: [{ public_id: t.public_id }] }],
    ["POST", "/tests/delete", { public_ids: [t.public_id] }],
  ] as const) {
    const r = await call(method, path, ORG_B, body);
    assert.equal(r.status, 404, `${method} ${path}`);
  }
  assert.deepEqual((await call("GET", "/tests", ORG_B)).json.tests, []);
  assert.equal((await call("GET", "/tests", ORG_A)).json.tests.length, 1);
  assert.equal((await call("GET", "/tests/not-an-id", ORG_A)).status, 404);
  await call("POST", "/tests/delete", ORG_A, { public_ids: [t.public_id] });
});

test("private targets are refused at create when DATACAT_SYNTHETICS_ALLOW_PRIVATE is off", { skip }, async () => {
  process.env.DATACAT_SYNTHETICS_ALLOW_PRIVATE = "false";
  const r = await call("POST", "/tests/api", ORG_C, definition("/ok"));
  process.env.DATACAT_SYNTHETICS_ALLOW_PRIVATE = "true";
  assert.equal(r.status, 400);
  assert.match(r.json.errors[0], /DATACAT_SYNTHETICS_ALLOW_PRIVATE/);
});

test("an organization has at most 500 tests", { skip }, async () => {
  await pool.query(
    "insert into synthetic_tests (public_id, org_id, name, subtype, config, status) select 'zz' || $2 || '-' || g, $1, 't', 'http', '{}', 'paused' from generate_series(1, 500) g",
    [ORG_C, String(ORG_C)],
  );
  const r = await call("POST", "/tests/api", ORG_C, definition("/ok"));
  assert.equal(r.status, 400);
  assert.match(r.json.errors[0], /at most 500/);
});

test("lease: organizations take turns and each is capped, counting runs already in progress", { skip }, async () => {
  const d = await Promise.all([1, 2, 3, 4, 5].map(() => create(ORG_D)));
  const e = await create(ORG_E);
  // only these tests are due
  await pool.query("update synthetic_tests set next_run_at = case when org_id = any($1) then 0 else 9000000000000000 end", [[ORG_D, ORG_E]]);
  const now = Date.now();
  const orgsOf = (rows: TestRow[]) => rows.map((r) => r.org_id).sort();

  const firstTurn = await leaseDueTests(2, now);
  assert.deepEqual(orgsOf(firstTurn), [ORG_D, ORG_E], "one test of each organization before a second of either");
  await pool.query("update synthetic_tests set next_run_at = 0, running_until = null where org_id = any($1)", [[ORG_D, ORG_E]]);

  const capped = await leaseDueTests(10, now);
  assert.equal(capped.filter((r) => r.org_id === ORG_D).length, 3, "at most 3 runs of one organization");
  assert.equal(capped.filter((r) => r.org_id === ORG_E).length, 1);
  assert.equal((await leaseDueTests(10, now)).length, 0, "running tests are not handed out again");

  await pool.query("update synthetic_tests set next_run_at = 0, running_until = null where org_id = $1", [ORG_D]);
  await pool.query("update synthetic_tests set running_until = $2 where public_id = any($1)", [[d[0].public_id, d[1].public_id], now + 60_000]);
  const withBusy = await leaseDueTests(10, now);
  assert.equal(withBusy.filter((r) => r.org_id === ORG_D).length, 1, "runs in progress count towards the limit");
  const later = await leaseDueTests(10, now + 11 * 60_000);
  assert.equal(later.filter((r) => r.org_id === ORG_D).length, 3, "expired leases (crashed runs) no longer count, and their tests are due again");
  assert.ok(later.some((r) => r.public_id === d[0].public_id));

  await call("POST", "/tests/delete", ORG_D, { public_ids: d.map((t) => t.public_id) });
  await call("POST", "/tests/delete", ORG_E, { public_ids: [e.public_id] });
});

test("lease: a test edited or paused while it runs keeps the change", { skip }, async () => {
  const edited = await create(ORG_A);
  await pool.query("update synthetic_tests set next_run_at = 0 where public_id=$1", [edited.public_id]);
  const [leased] = (await leaseDueTests(500, Date.now())).filter((r) => r.public_id === edited.public_id);
  await call("PUT", `/tests/api/${edited.public_id}`, ORG_A, definition("/ok", { name: "edited mid-run" }));
  const rescheduledAt = Number((await testRow(edited.public_id)).next_run_at);
  await runLeased(leased);
  const afterEdit = await testRow(edited.public_id);
  assert.equal(Number(afterEdit.next_run_at), rescheduledAt, "the edit's reschedule (run soon) is kept");
  assert.ok(Number(afterEdit.next_run_at) <= Date.now());
  assert.equal(afterEdit.running_until, null);

  const paused = await create(ORG_A);
  await pool.query("update synthetic_tests set next_run_at = 0 where public_id=$1", [paused.public_id]);
  const [leased2] = (await leaseDueTests(500, Date.now())).filter((r) => r.public_id === paused.public_id);
  await call("PUT", `/tests/${paused.public_id}/status`, ORG_A, { new_status: "paused" });
  await runLeased(leased2);
  const afterPause = await testRow(paused.public_id);
  assert.deepEqual([afterPause.status, afterPause.running_until], ["paused", null]);
  await pool.query("update synthetic_tests set next_run_at = 0 where public_id=$1", [paused.public_id]);
  assert.equal((await leaseDueTests(500, Date.now())).filter((r) => r.public_id === paused.public_id).length, 0, "a paused test is not leased");
  await call("POST", "/tests/delete", ORG_A, { public_ids: [edited.public_id, paused.public_id] });
});

test("monitor: renotify_occurrences caps renotifications, and the count restarts with a new alert", { skip }, async () => {
  const def = definition("/down", { options: { min_failure_duration: 0, monitor_options: { renotify_interval: 30, renotify_occurrences: 2 } } });
  const t = await create(ORG_A, def);
  const triggered = async () =>
    (await pool.query("select count(*)::int as n from events where monitor_id=$1 and title like '[Triggered]%'", [t.monitor_id])).rows[0].n as number;
  const renotifyDue = async () => {
    await pool.query("update monitors set group_states = jsonb_set(group_states, '{*,notified}', to_jsonb($2::bigint)) where id=$1", [
      t.monitor_id,
      Date.now() - 31 * 60_000,
    ]);
    await evaluateMonitor(t.monitor_id);
  };

  await runScheduled(t.public_id);
  assert.equal(await triggered(), 1, "alert");
  await renotifyDue();
  await renotifyDue();
  assert.equal(await triggered(), 3, "two renotifications");
  await renotifyDue();
  assert.equal(await triggered(), 3, "no third renotification");
  assert.equal((await monitorOf(t.monitor_id)).group_states["*"].renotified, 2);

  await call("PUT", `/tests/api/${t.public_id}`, ORG_A, { ...def, config: { ...def.config, request: { ...def.config.request, url: `${targetBase}/ok` } } });
  await runScheduled(t.public_id);
  assert.equal((await monitorOf(t.monitor_id)).overall_state, "OK");
  await call("PUT", `/tests/api/${t.public_id}`, ORG_A, def);
  await runScheduled(t.public_id);
  assert.equal(await triggered(), 4, "a new alert");
  assert.equal((await monitorOf(t.monitor_id)).group_states["*"].renotified, undefined, "the count restarts");
  await renotifyDue();
  assert.equal(await triggered(), 5, "renotifies again");
  await call("POST", "/tests/delete", ORG_A, { public_ids: [t.public_id] });
});

test("retention: synthetic results older than the cutoff are pruned", { skip }, async () => {
  const t = await create(ORG_A);
  const row = await testRow(t.public_id);
  for (const ts of [1_000, 2_000, Date.now()])
    await pool.query("insert into synthetic_results (org_id, test_id, ts, finished_at, passed, attempts) values ($1,$2,$3,$3,true,1)", [ORG_A, row.id, ts]);
  await pruneSyntheticResults(1_500);
  const left = (await pool.query("select ts from synthetic_results where test_id=$1 order by ts", [row.id])).rows.map((r) => Number(r.ts));
  assert.equal(left.length, 2);
  assert.equal(left[0], 2_000);
  await call("POST", "/tests/delete", ORG_A, { public_ids: [t.public_id] });
});
