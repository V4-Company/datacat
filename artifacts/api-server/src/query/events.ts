/**
 * Event queries (logs and spans) of dashboard widgets and of the v2 log aggregate API: counts, unique counts and
 * measures over the events matching a search, grouped by facets, as one total per group or as time buckets.
 */
import { pool } from "@workspace/db";
import { useClickHouse } from "../lib/storage";
import { aggregatePasses, limitBuckets, mergeBuckets, parseAggregate, toBuckets, PERCENTILE, type AggregateRequest } from "./v2";
import { logFacetSql, logNumberSql, logWhere, spanFacetSql, spanNumberSql, spanWhere, type SqlBuilder } from "./search";
import { fillSeries, resolveInterval, templateValue, type MetricRequestQuery, type Series, type SeriesSet } from "./metrics";
import { eventRowsCh } from "./eventsCh";

/** A widget query on logs or spans, as Datadog dashboards define it. */
export interface EventQuery {
  name: string;
  data_source: "logs" | "spans";
  search?: { query?: string };
  indexes?: string[];
  storage?: string;
  /** interval: bucket width in milliseconds for timeseries requests */
  compute?: { aggregation?: string; metric?: string; interval?: number };
  group_by?: { facet: string; limit?: number; sort?: { aggregation?: string; metric?: string; order?: "asc" | "desc"; type?: string } }[];
}
export type EventSource = EventQuery["data_source"];
export type AggregatePass = ReturnType<typeof aggregatePasses>[number];

export function isEventQuery(q: MetricRequestQuery | EventQuery): q is EventQuery {
  return q.data_source === "logs" || q.data_source === "spans";
}

const VAR_TERM = /(^|[\s(])(-?)(@?[A-Za-z0-9_.-]+):\$([A-Za-z_][A-Za-z0-9_]*)(?:\.value)?(?=$|[\s)])/g;
const VAR_TAG = /(^|[\s(])(-?)\$([A-Za-z_][A-Za-z0-9_]*)(?=$|[\s)])/g;

/**
 * Template variables in a search, with the semantics of metric queries: `$env` is the whole tag (env:prd),
 * `key:$env` and `key:$env.value` take its value (prd), and a variable set to * (or unset) matches everything.
 */
export function interpolateSearch(query: string, vars: Record<string, string>): string {
  return query
    .replace(VAR_TERM, (_m, pre: string, neg: string, key: string, name: string) => {
      const value = templateValue(name, vars);
      return value === "*" ? `${pre}*` : `${pre}${neg}${key}:${value}`;
    })
    .replace(VAR_TAG, (_m, pre: string, neg: string, name: string) => {
      const tag = vars[name] ?? "*";
      return tag === "*" ? `${pre}*` : `${pre}${neg}${tag}`;
    });
}

type ComputeSpec = { aggregation: string; metric?: string };
/** count takes no metric, so a sort { aggregation: "count", metric: "count" } is the count compute. */
const computeSpec = (aggregation = "count", metric?: string): ComputeSpec => (aggregation === "count" ? { aggregation } : { aggregation, metric });
const sameCompute = (a: ComputeSpec, b: ComputeSpec) => a.aggregation === b.aggregation && a.metric === b.metric;

/**
 * The aggregate request of a widget event query, and the name of the compute holding its value. A scalar request is
 * one total per group over [from, to] (a unique count is never summed over buckets); a timeseries one buckets by
 * compute.interval or the widget interval. Groups are ranked by totals of their sort aggregation in both cases.
 */
export function eventAggregate(q: EventQuery, from: number, to: number, interval: number, scalar: boolean, vars: Record<string, string>) {
  const value = computeSpec(q.compute?.aggregation, q.compute?.metric);
  const groupBy = q.group_by ?? [];
  const ranks: ComputeSpec[] = [];
  for (const g of groupBy) {
    const rank = computeSpec(g.sort?.aggregation, g.sort?.metric);
    if (g.sort?.type !== "alphabetical" && !ranks.some((r) => sameCompute(r, rank))) ranks.push(rank);
  }

  const valueRank = scalar ? ranks.findIndex((r) => sameCompute(r, value)) : -1;
  const step = q.compute?.interval === undefined ? interval : resolveInterval(Number(q.compute.interval) / 1000, from, to);
  const valueCompute = { ...value, type: scalar ? "total" : "timeseries", interval: step * 1000 };

  const request = parseAggregate({
    filter: { query: interpolateSearch(q.search?.query ?? "*", vars), from, to },
    compute: [...ranks.map((r) => ({ ...r, type: "total" })), ...(valueRank === -1 ? [valueCompute] : [])],
    group_by: groupBy.map((g) => ({
      facet: g.facet,
      limit: g.limit,
      sort: g.sort?.type === "alphabetical" ? g.sort : { order: g.sort?.order, ...computeSpec(g.sort?.aggregation, g.sort?.metric) },
    })),
  });
  return { request, value: request.computes[valueRank === -1 ? ranks.length : valueRank].name };
}

/** One series per group of a widget event query, named and tagged like the groups of a metric query `by {}`. */
export async function runEventQuery(
  orgId: number,
  q: EventQuery,
  from: number,
  to: number,
  interval: number,
  vars: Record<string, string>,
  scalar: boolean,
): Promise<SeriesSet> {
  const { request, value } = eventAggregate(q, from, to, interval, scalar, vars);

  const buckets = await aggregateEvents(orgId, q.data_source, request, () => interval);

  const compute = request.computes.find((c) => c.name === value);
  const step = compute?.interval ?? null;
  const set = buckets.map((b) => toSeries(request, b, value, from, step));

  const countsEvents = compute?.aggregation === "count" || compute?.aggregation === "cardinality";
  if (step === null || !countsEvents) return set;

  if (!set.length && !request.groupBy.length) set.push({ key: "*", tags: [], points: new Map(), interval: step });
  fillSeries(set, "zero", from, to, step);
  return set;
}

type Bucket = ReturnType<typeof toBuckets>[number];

function toSeries(a: AggregateRequest, b: Bucket, value: string, from: number, step: number | null): Series {
  const tags = a.groupBy.map((g) => `${g.facet}:${b.by[g.facet]}`);
  const points = new Map<number, number>();
  const v = b.computes[value];
  if (typeof v === "number") points.set(from, v);
  const timeseries = Array.isArray(v) ? (v as { time: string; value: number | null }[]) : [];
  for (const p of timeseries) if (p.value !== null) points.set(Date.parse(p.time) / 1000, p.value);
  return { key: tags.length ? tags.join(",") : "*", tags, points, ...(step === null ? {} : { interval: step }) };
}

/** Run an aggregate over logs or spans: a totals pass and one pass per timeseries interval, merged and limited per group. */
export async function aggregateEvents(orgId: number, source: EventSource, a: AggregateRequest, auto: (from: number, to: number) => number) {
  const parts = [];
  for (const pass of aggregatePasses(a, auto)) {
    const rows = useClickHouse ? await eventRowsCh(orgId, source, a, pass) : await eventRows(orgId, source, a, pass);
    parts.push(toBuckets({ ...a, computes: pass.computes }, rows));
  }
  return limitBuckets(a, mergeBuckets(parts));
}

const SOURCES = {
  logs: { table: "logs", ms: "ts", where: logWhere, facet: logFacetSql, number: logNumberSql },
  spans: { table: "spans", ms: "start_ms", where: spanWhere, facet: spanFacetSql, number: spanNumberSql },
};

function computeSql(source: EventSource, c: AggregateRequest["computes"][number], b: SqlBuilder): string {
  if (c.aggregation === "count" || c.metric === null) return "count(*)::double precision";
  if (c.aggregation === "cardinality") return `count(distinct ${SOURCES[source].facet(c.metric, b)})::double precision`;
  const x = SOURCES[source].number(c.metric, b);
  if (c.aggregation in PERCENTILE) return `percentile_cont(${PERCENTILE[c.aggregation]}) within group (order by ${x})`;
  return `${c.aggregation}(${x})`;
}

/** Rows of one pass: g0..gN (group values), t (bucket start, timeseries passes) and one column per compute. */
async function eventRows(orgId: number, source: EventSource, a: AggregateRequest, pass: AggregatePass) {
  const s = SOURCES[source];
  const { where, b } = s.where(orgId, a.query, a.from, a.to);
  const groups = a.groupBy.map((g, i) => `${s.facet(g.facet, b)} as g${i}`);
  const computes = pass.computes.map((c) => `${computeSql(source, c, b)} as ${c.name}`);
  const iv = pass.interval;
  const sel = [...groups, ...(iv !== null ? [`(${s.ms} / 1000 / ${iv}) * ${iv} as t`] : []), ...computes];
  const by = [...a.groupBy.map((_, i) => i + 1), ...(iv !== null ? [groups.length + 1] : [])];
  return (
    await pool.query(
      `select ${sel.join(", ")} from ${s.table} where ${where} ${by.length ? `group by ${by.join(",")}` : ""} ${iv !== null ? "order by t" : ""} limit 100000`,
      b.params,
    )
  ).rows;
}
