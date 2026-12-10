import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { pool } from "@workspace/db";
import { useClickHouse } from "../src/lib/storage";
import { migrateDatabase } from "../src/lib/migrate";
import { writeLogs, writeMetrics, writeSpans, type LogIn, type SpanIn } from "../src/intake/store";
import { runQueries, interpolatedPercentile, type QueryRequest } from "../src/query/metrics";
import { aggregateEvents, eventAggregate, interpolateSearch, isEventQuery, type EventQuery } from "../src/query/events";
import { parseAggregate } from "../src/query/v2";
import { flushSpanStats } from "../src/query/apmStats";

test("event queries are the ones with a logs or spans data source", () => {
  assert.ok(isEventQuery({ name: "q", data_source: "logs", search: { query: "*" }, compute: { aggregation: "count" } }));
  assert.ok(isEventQuery({ name: "q", data_source: "spans", search: { query: "*" }, compute: { aggregation: "count" } }));
  assert.ok(!isEventQuery({ name: "a", query: "avg:system.cpu.user{*}" }));
  assert.ok(!isEventQuery({ name: "a", data_source: "metrics", query: "avg:system.cpu.user{*}" }));
});

test("template variables in a search follow the metric query semantics", () => {
  const prd = { env: "env:prd", "env.value": "prd" };
  assert.equal(interpolateSearch("service:billing $env", prd), "service:billing env:prd");
  assert.equal(interpolateSearch("service:billing env:$env.value", prd), "service:billing env:prd");
  assert.equal(interpolateSearch("service:billing @deploy.env:$env", prd), "service:billing @deploy.env:prd");
  assert.equal(interpolateSearch("($env OR service:x) -$env", prd), "(env:prd OR service:x) -env:prd");
  assert.equal(interpolateSearch("service:billing $env", { env: "*", "env.value": "*" }), "service:billing *");
  assert.equal(interpolateSearch("service:billing env:$env.value", { env: "*", "env.value": "*" }), "service:billing *");
  assert.equal(interpolateSearch("service:billing $env", {}), "service:billing *");
  assert.equal(interpolateSearch("@price:$5 text", prd), "@price:$5 text");
});

test("a scalar request totals each query over the whole window; a timeseries one buckets it and ranks groups by a total", () => {
  const q: EventQuery = {
    name: "q",
    data_source: "logs",
    search: { query: "@milestone:paid" },
    compute: { aggregation: "cardinality", metric: "@fact_id", interval: 86400000 },
    group_by: [{ facet: "@provider", limit: 5, sort: { aggregation: "count", order: "desc" } }],
  };

  const scalar = eventAggregate(q, 0, 172800, 600, true, {});
  assert.deepEqual(
    scalar.request.computes.map((c) => [c.aggregation, c.metric, c.timeseries]),
    [
      ["count", null, false],
      ["cardinality", "@fact_id", false],
    ],
  );
  assert.equal(scalar.request.groupBy[0].sort.byCompute, "c0");
  assert.equal(scalar.value, "c1");

  const series = eventAggregate(q, 0, 172800, 600, false, {});
  assert.deepEqual(
    series.request.computes.map((c) => [c.aggregation, c.timeseries, c.interval]),
    [
      ["count", false, null],
      ["cardinality", true, 86400],
    ],
  );
  assert.equal(series.request.groupBy[0].limit, 5);

  const ungrouped = eventAggregate({ ...q, compute: { aggregation: "count" }, group_by: [] }, 0, 3600, 20, false, { env: "env:prd" });
  assert.deepEqual(
    ungrouped.request.computes.map((c) => [c.aggregation, c.timeseries, c.interval]),
    [["count", true, 20]],
  );
  assert.equal(ungrouped.request.query, "@milestone:paid");
});

// The rest runs against the configured telemetry storage: a real PostgreSQL (DATABASE_URL, as in CI) or ClickHouse
// (DATACAT_STORAGE=clickhouse); skipped with the placeholder URL the test script uses otherwise.
const skip = !useClickHouse && /@127\.0\.0\.1:1\//.test(process.env.DATABASE_URL ?? "") && "needs a PostgreSQL DATABASE_URL or DATACAT_STORAGE=clickhouse";

const ORG = 2_100_000_000 + Math.floor(Math.random() * 1_000_000);
const DAY = 86400;
const T0 = Math.floor(Date.now() / 1000 / DAY) * DAY - 3 * DAY;
const FROM = T0;
const TO = T0 + 2 * DAY;
const DAY1 = T0 + 3600;
const DAY2 = T0 + DAY + 3600;

const log = (ts: number, attributes: Record<string, unknown>, env = "prd"): LogIn => ({
  ts: ts * 1000,
  status: "info",
  service: "billing",
  host: "",
  source: "test",
  message: "business event",
  tags: [`env:${env}`],
  attributes,
});

const span = (id: number, resource: string, durationMs: number, statusCode: number): SpanIn => ({
  traceId: String(id),
  spanId: String(id),
  parentId: "0",
  service: "billing-postgres",
  name: "pg.query",
  resource,
  type: "sql",
  env: "prd",
  host: "",
  start: (DAY1 + id) * 1e9,
  duration: durationMs * 1e6,
  error: 0,
  meta: { "http.status_code": String(statusCode) },
  metrics: {},
  isTopLevel: true,
});

const A_MS = Array.from({ length: 20 }, (_, i) => (i + 1) * 5);
const B_MS = [1, 2, 3, 4, 5];

before(async () => {
  if (skip) return;
  if (!useClickHouse) await migrateDatabase();
  const paid = (ts: number, factId: string) => log(ts, { milestone: "paid", fact_id: factId, provider: "stripe" });
  await writeLogs(ORG, [
    paid(DAY1, "f1"),
    paid(DAY1 + 1, "f1"),
    paid(DAY1 + 2, "f2"),
    paid(DAY1 + 3, "f3"),
    paid(DAY2, "f1"),
    paid(DAY2 + 1, "f2"),
    paid(DAY2 + 2, "f4"),
    log(DAY2 + 3, { milestone: "paid", provider: "stripe" }),
    log(DAY1, { milestone: "failed", fact_id: "g1" }),
    log(DAY1 + 1, { milestone: "failed", fact_id: "g2" }),
    log(DAY2, { milestone: "failed", fact_id: "g3" }, "stg"),
    ...["a", "a", "a", "a", "a", "b", "b", "b", "c"].map((provider, i) => log(DAY1 + i, { milestone: "charge", provider })),
  ]);
  await writeSpans(ORG, [
    ...A_MS.map((ms, i) => span(100 + i, "SELECT a", ms, 200)),
    ...B_MS.map((ms, i) => span(200 + i, "SELECT b", ms, i === 0 ? 500 : 200)),
  ]);
  await writeMetrics(ORG, [
    {
      metric: "billing.queue.depth",
      host: "",
      tags: ["env:prd"],
      type: "gauge",
      points: [
        [DAY1, 4],
        [DAY2, 8],
      ],
    },
  ]);
});

after(async () => {
  if (skip) return;
  if (!useClickHouse) {
    await flushSpanStats();
    await pool.query("delete from metric_points where series_id in (select id from metric_series where org_id=$1)", [ORG]);
    for (const table of ["logs", "spans", "metric_series", "span_stats"]) await pool.query(`delete from ${table} where org_id=$1`, [ORG]);
  }
  await pool.end();
});

const run = (req: Omit<QueryRequest, "from" | "to">) => runQueries(ORG, { from: FROM, to: TO, ...req });
const values = (s: { pointlist: [number, number][] }) => s.pointlist.map((p) => p[1]);

const countOf = (name: string, query: string): EventQuery => ({
  name,
  data_source: "logs",
  search: { query },
  indexes: ["*"],
  compute: { aggregation: "count" },
  group_by: [],
});
const uniqueFacts = (name: string, query: string, interval?: number): EventQuery => ({
  name,
  data_source: "logs",
  search: { query },
  indexes: ["*"],
  compute: { aggregation: "cardinality", metric: "@fact_id", ...(interval ? { interval } : {}) },
  group_by: [],
});

test("an event query's name enters the formula env, alone and in a two-query ratio", { skip }, async () => {
  const alone = await run({
    queries: [countOf("q", "@milestone:failed $env")],
    formulas: [{ formula: "q" }],
    response_format: "scalar",
    vars: { env: "*", "env.value": "*" },
  });
  assert.deepEqual(alone.series.map(values), [[3]]);

  const ratio = await run({
    queries: [countOf("failed", "@milestone:failed $env"), uniqueFacts("paid", "@milestone:paid $env")],
    formulas: [{ formula: "failed / (failed + paid) * 100" }],
    response_format: "scalar",
    vars: { env: "*", "env.value": "*" },
  });
  assert.equal(ratio.series.length, 1);
  assert.equal(ratio.series[0].pointlist.length, 1);
  assert.ok(Math.abs(values(ratio.series[0])[0] - (3 / 7) * 100) < 1e-9);
});

test(
  "scalar cardinality is one distinct count over the whole window, not a sum of per-bucket counts; events without the facet are not a value",
  { skip },
  async () => {
    const scalar = await run({ queries: [uniqueFacts("q", "@milestone:paid", 86400000)], formulas: [{ formula: "q" }], response_format: "scalar" });
    assert.deepEqual(scalar.series.map(values), [[4]]);

    const daily = await run({ queries: [uniqueFacts("q", "@milestone:paid", 86400000)], formulas: [{ formula: "q" }], response_format: "timeseries" });
    assert.deepEqual(daily.series[0].pointlist, [
      [T0 * 1000, 3],
      [(T0 + DAY) * 1000, 3],
    ]);
    assert.equal(daily.series[0].interval, DAY);
  },
);

test("timeseries counts are zero in buckets without events, also when nothing matches", { skip }, async () => {
  const daily = (query: string) =>
    run({
      queries: [{ ...countOf("q", query), compute: { aggregation: "count", interval: 86400000 } }],
      response_format: "timeseries",
      vars: { env: "env:stg", "env.value": "stg" },
    }).then((r) => r.series.map((s) => s.pointlist));

  assert.deepEqual(await daily("@milestone:failed $env"), [
    [
      [T0 * 1000, 0],
      [(T0 + DAY) * 1000, 1],
    ],
  ]);
  assert.deepEqual(await daily("@milestone:none"), [
    [
      [T0 * 1000, 0],
      [(T0 + DAY) * 1000, 0],
    ],
  ]);
});

test("group_by limit and sort pick the top groups, each a series tagged with its facet value", { skip }, async () => {
  const byProvider = (order: "asc" | "desc"): EventQuery => ({
    ...countOf("q", "@milestone:charge"),
    group_by: [{ facet: "@provider", limit: 2, sort: { aggregation: "count", order } }],
  });

  const top = await run({ queries: [byProvider("desc")], formulas: [{ formula: "q" }], response_format: "scalar" });
  assert.deepEqual(
    top.series.map((s) => [s.group, values(s)]),
    [
      [["@provider:a"], [5]],
      [["@provider:b"], [3]],
    ],
  );

  const bottom = await run({ queries: [byProvider("asc")], formulas: [{ formula: "q" }], response_format: "scalar" });
  assert.deepEqual(
    bottom.series.map((s) => [s.group, values(s)]),
    [
      [["@provider:c"], [1]],
      [["@provider:b"], [3]],
    ],
  );
});

test("$env in a search is interpolated from the dashboard variables", { skip }, async () => {
  const failed = (vars: Record<string, string>) =>
    run({ queries: [countOf("q", "@milestone:failed $env")], formulas: [{ formula: "q" }], response_format: "scalar", vars }).then((r) => r.series.map(values));

  assert.deepEqual(await failed({ env: "env:prd", "env.value": "prd" }), [[2]]);
  assert.deepEqual(await failed({ env: "env:stg", "env.value": "stg" }), [[1]]);
  assert.deepEqual(await failed({ env: "*", "env.value": "*" }), [[3]]);
});

test("spans: pc95 of @duration (nanoseconds) by resource_name, slowest first", { skip }, async () => {
  const r = await run({
    queries: [
      {
        name: "q",
        data_source: "spans",
        search: { query: "service:billing-postgres operation_name:pg.query $env" },
        compute: { aggregation: "pc95", metric: "@duration" },
        group_by: [{ facet: "resource_name", limit: 10, sort: { aggregation: "pc95", metric: "@duration", order: "desc" } }],
      },
    ],
    formulas: [{ formula: "q" }],
    response_format: "scalar",
    vars: { env: "env:prd", "env.value": "prd" },
  });

  assert.deepEqual(
    r.series.map((s) => s.group),
    [["resource_name:SELECT a"], ["resource_name:SELECT b"]],
  );
  const expected = [interpolatedPercentile(A_MS, 0.95) * 1e6, interpolatedPercentile(B_MS, 0.95) * 1e6];
  r.series.forEach((s, i) => assert.ok(Math.abs(values(s)[0] - expected[i]) < 1, `${values(s)[0]} vs ${expected[i]}`));
});

test("spans: count grouped by a span attribute", { skip }, async () => {
  const r = await run({
    queries: [
      {
        name: "q",
        data_source: "spans",
        search: { query: "service:billing-postgres" },
        compute: { aggregation: "count" },
        group_by: [{ facet: "@http.status_code", limit: 10, sort: { aggregation: "count", order: "desc" } }],
      },
    ],
    response_format: "scalar",
  });
  assert.deepEqual(
    r.series.map((s) => [s.group, values(s)]),
    [
      [["@http.status_code:200"], [24]],
      [["@http.status_code:500"], [1]],
    ],
  );
});

test("a metric query returns the same series next to an event query as alone", { skip }, async () => {
  const metric = { name: "m", query: "avg:billing.queue.depth{*}" };
  const alone = await run({ queries: [metric], formulas: [{ formula: "m" }], interval: DAY });
  const mixed = await run({ queries: [metric, countOf("e", "@milestone:failed")], formulas: [{ formula: "m" }], interval: DAY, response_format: "scalar" });

  assert.deepEqual(
    alone.series.map((s) => s.pointlist),
    [
      [
        [T0 * 1000, 4],
        [(T0 + DAY) * 1000, 8],
      ],
    ],
  );
  assert.deepEqual(mixed, alone);
});

test("the v2 log aggregate keeps its bucket shape", { skip }, async () => {
  const a = parseAggregate({
    filter: { query: "@milestone:charge", from: String(FROM), to: String(TO) },
    compute: [{ aggregation: "count" }],
    group_by: [{ facet: "@provider", limit: 2 }],
  });
  assert.deepEqual(await aggregateEvents(ORG, "logs", a, () => 60), [
    { by: { "@provider": "a" }, computes: { c0: 5 } },
    { by: { "@provider": "b" }, computes: { c0: 3 } },
  ]);
});
