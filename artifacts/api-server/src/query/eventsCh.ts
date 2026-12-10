/** Event aggregates (query/events.ts) on ClickHouse storage (DATACAT_STORAGE=clickhouse). */
import { chQuery, type ChParams } from "../lib/ch";
import { PERCENTILE, type AggregateRequest } from "./v2";
import { logFacetCh, logNumberCh, logWhereCh, spanFacetCh, spanNumberCh, spanWhereCh } from "./searchCh";
import type { AggregatePass, EventSource } from "./events";

const SOURCES = {
  logs: { table: "logs", ms: "ts", where: logWhereCh, facet: logFacetCh, number: logNumberCh },
  spans: { table: "spans", ms: "start_ms", where: spanWhereCh, facet: spanFacetCh, number: spanNumberCh },
};

/** Unique counts skip events without the facet (empty strings in ClickHouse maps), as NULLs are skipped in Postgres. */
function computeCh(source: EventSource, c: AggregateRequest["computes"][number], b: ChParams): string {
  if (c.aggregation === "count" || c.metric === null) return "toFloat64(count())";
  if (c.aggregation === "cardinality") {
    const x = SOURCES[source].facet(c.metric, b);
    return `toFloat64(uniqExactIf(${x}, notEmpty(toString(${x}))))`;
  }
  const x = SOURCES[source].number(c.metric, b);
  if (c.aggregation in PERCENTILE) return `quantileExactInclusive(${PERCENTILE[c.aggregation]})(${x})`;
  return `${c.aggregation}(${x})`;
}

/** Rows of one pass: g0..gN (group values), t (bucket start, timeseries passes) and one column per compute. */
export async function eventRowsCh(orgId: number, source: EventSource, a: AggregateRequest, pass: AggregatePass) {
  const s = SOURCES[source];
  const { where, b } = s.where(orgId, a.query, a.from, a.to);
  const groups = a.groupBy.map((g, i) => `${s.facet(g.facet, b)} AS g${i}`);
  const computes = pass.computes.map((c) => `${computeCh(source, c, b)} AS ${c.name}`);
  const iv = pass.interval;
  const sel = [...groups, ...(iv !== null ? [`intDiv(${s.ms}, ${iv * 1000}) * ${iv} AS t`] : []), ...computes];
  const by = [...a.groupBy.map((_, i) => `g${i}`), ...(iv !== null ? ["t"] : [])];
  return chQuery(
    `SELECT ${sel.join(", ")} FROM ${s.table} WHERE ${where} ${by.length ? `GROUP BY ${by.join(", ")}` : ""} ${iv !== null ? "ORDER BY t" : ""} LIMIT 100000`,
    b.params,
  );
}
