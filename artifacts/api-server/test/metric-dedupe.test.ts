// Needs a real ClickHouse (DATACAT_STORAGE=clickhouse, DATACAT_CLICKHOUSE_*), as in the CI "clickhouse" job; skipped otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { useClickHouse } from "../src/lib/storage";
import { chQuery } from "../src/lib/ch";
import { writeMetrics, writeSpans, type PointIn, type SpanIn } from "../src/intake/store";

const skip = !useClickHouse && "needs DATACAT_STORAGE=clickhouse and a ClickHouse server";
const RUN = Math.random().toString(36).slice(2, 8);
const NOW = Math.floor(Date.now() / 1000 / 60) * 60 - 600;
let nextOrg = 3_000_000_000 + Math.floor(Math.random() * 1_000_000_000);

async function stored(orgId: number, metric: string) {
  const [row] = await chQuery<{ n: number; total: number }>(
    "SELECT count() AS n, sum(value) AS total FROM metric_points WHERE org_id = {o:UInt32} AND metric = {m:String}",
    { o: orgId, m: metric },
  );
  return row;
}

const batch = (metric: string, values: number[]): PointIn[] => [
  { metric, host: "", tags: ["env:test", `run:${RUN}`], type: "count", points: values.map((v, i) => [NOW + i * 10, v]) },
  { metric, host: "", tags: ["env:test", "shard:b", `run:${RUN}`], type: "count", points: [[NOW, 100]] },
];

test("the same metrics batch sent twice is stored once (a retried request does not double the sums)", { skip }, async () => {
  const org = nextOrg++;
  const metric = `dedupe.retry.${RUN}`;

  await writeMetrics(org, batch(metric, [1, 2, 3]));
  await writeMetrics(org, batch(metric, [1, 2, 3]));

  assert.deepEqual(await stored(org, metric), { n: 4, total: 106 });
});

test("concurrent copies of one batch (same async insert flush) are stored once", { skip }, async () => {
  const org = nextOrg++;
  const metric = `dedupe.concurrent.${RUN}`;

  await Promise.all([writeMetrics(org, batch(metric, [5])), writeMetrics(org, batch(metric, [5])), writeMetrics(org, batch(metric, [5]))]);

  assert.deepEqual(await stored(org, metric), { n: 2, total: 105 });
});

test("batches that differ in any point are all stored", { skip }, async () => {
  const org = nextOrg++;
  const metric = `dedupe.distinct.${RUN}`;

  await writeMetrics(org, batch(metric, [1, 2, 3]));
  await writeMetrics(org, batch(metric, [1, 2, 4]));

  assert.deepEqual(await stored(org, metric), { n: 8, total: 213 });
});

test("the same batch for another organization is stored", { skip }, async () => {
  const metric = `dedupe.orgs.${RUN}`;
  const [a, b] = [nextOrg++, nextOrg++];

  await writeMetrics(a, batch(metric, [7]));
  await writeMetrics(b, batch(metric, [7]));

  assert.deepEqual(await stored(a, metric), { n: 2, total: 107 });
  assert.deepEqual(await stored(b, metric), { n: 2, total: 107 });
});

const span = (id: string): SpanIn => ({
  traceId: id,
  spanId: id,
  parentId: "0",
  service: `dedupe-${RUN}`,
  name: "web.request",
  resource: "GET /health",
  type: "web",
  env: "test",
  host: "",
  start: NOW * 1e9,
  duration: 1_000_000,
  error: 0,
  meta: {},
  metrics: {},
  isTopLevel: true,
});

test("trace metrics derived from different span batches are all counted, even when the derived points coincide", { skip }, async () => {
  const org = nextOrg++;

  await writeSpans(org, [span("1")]);
  await writeSpans(org, [span("2")]);

  assert.deepEqual(await stored(org, "trace.web.request.hits"), { n: 2, total: 2 });
});
