import crypto from "node:crypto";
import { pool } from "@workspace/db";
import { HttpError } from "./http";
import { logger } from "./logger";
import { MAX_TESTS_PER_ORG, maxRunMs, type TestDefinition } from "./synthetics";
import { syntheticAlertValue } from "./syntheticsAssert";
import type { RunResult } from "./syntheticsCheck";

// Synthetic tests and their results live in PostgreSQL whatever DATACAT_STORAGE is: they are app data, not telemetry.
// Every test owns one monitor of type "synthetics alert" (query synthetics("<public_id>") > 0), created, synced and
// deleted with it.

/** Lease taken on a due test while it runs: longer than the slowest run (4 attempts of 60 s plus 3 retry waits of 60 s). */
export const LEASE_MS = 10 * 60_000;
/** Runs of one organization's tests at the same time, scheduled and triggered together, across all server processes. */
export const MAX_CONCURRENT_PER_ORG = 3;

export type ResultSource = "scheduled" | "manual";

/** A synthetic_tests row as pg returns it. */
export interface TestRow {
  id: number;
  public_id: string;
  org_id: number;
  name: string;
  type: string;
  subtype: string;
  config: Record<string, unknown>;
  options: Record<string, unknown>;
  locations: string[];
  status: string;
  message: string;
  tags: string[];
  monitor_id: number | null;
  creator_name: string | null;
  created_at: Date;
  modified_at: Date;
  next_run_at: string;
  last_run_at: string | null;
  running_until: string | null;
  resumed_at: string | null;
}

/** Datadog-style public id (abc-def-ghi), the same alphabet as dashboard ids. */
export function newPublicId(): string {
  const a = "abcdefghijkmnopqrstuvwxyz23456789";
  const pick = () => Array.from({ length: 3 }, () => a[crypto.randomInt(a.length)]).join("");
  return `${pick()}-${pick()}-${pick()}`;
}

/** The part of a pg client a transaction uses. */
type PoolClient = { query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };

async function withTransaction<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/** Name, message, tags, priority and renotification of the test's monitor. */
function monitorFields(def: TestDefinition, publicId: string) {
  const mo = def.options.monitor_options;
  return {
    name: def.options.monitor_name ?? def.name,
    query: `synthetics("${publicId}") > 0`,
    message: def.message,
    tags: def.tags,
    priority: def.options.monitor_priority,
    options: { renotify_interval: mo.renotify_interval ?? 0, renotify_occurrences: mo.renotify_occurrences ?? 0 },
  };
}

async function insertMonitor(c: PoolClient, orgId: number, def: TestDefinition, publicId: string, creator: Creator): Promise<number> {
  const m = monitorFields(def, publicId);
  const row = (
    await c.query(
      "insert into monitors (org_id, name, type, query, message, tags, priority, options, creator_id, creator_name) values ($1,$2,'synthetics alert',$3,$4,$5,$6,$7,$8,$9) returning id",
      [orgId, m.name, m.query, m.message, m.tags, m.priority, { notify_no_data: false, ...m.options }, creator.id, creator.name],
    )
  ).rows[0];
  return Number(row.id);
}

export interface Creator {
  id: string | null;
  name: string;
}

/** Creates a test and its monitor; returns the new test's public id. At most MAX_TESTS_PER_ORG tests per organization. */
export function createTest(orgId: number, def: TestDefinition, creator: Creator): Promise<{ publicId: string; monitorId: number }> {
  return withTransaction(async (c) => {
    await c.query("select pg_advisory_xact_lock(386428101, $1)", [orgId]);
    const count = Number((await c.query("select count(*) as n from synthetic_tests where org_id=$1", [orgId])).rows[0].n);
    if (count >= MAX_TESTS_PER_ORG) throw new HttpError(400, `An organization can have at most ${MAX_TESTS_PER_ORG} synthetic tests`);

    let publicId = newPublicId();
    while ((await c.query("select 1 from synthetic_tests where public_id=$1", [publicId])).rowCount) publicId = newPublicId();

    const monitorId = await insertMonitor(c, orgId, def, publicId, creator);

    await c.query(
      `insert into synthetic_tests (public_id, org_id, name, type, subtype, config, options, locations, status, message, tags, monitor_id, creator_id, creator_name, next_run_at)
       values ($1,$2,$3,'api',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        publicId,
        orgId,
        def.name,
        def.subtype,
        def.config,
        def.options,
        def.locations,
        def.status,
        def.message,
        def.tags,
        monitorId,
        creator.id,
        creator.name,
        Date.now(),
      ],
    );
    return { publicId, monitorId };
  });
}

/** Full update (Datadog semantics) that also syncs the monitor, recreating it if it was deleted. Null when not found. */
export function updateTest(orgId: number, publicId: string, def: TestDefinition, creator: Creator): Promise<{ monitorId: number } | null> {
  return withTransaction(async (c) => {
    const cur = (await c.query("select id, monitor_id from synthetic_tests where org_id=$1 and public_id=$2 for update", [orgId, publicId])).rows[0];
    if (!cur) return null;

    const m = monitorFields(def, publicId);
    const synced = cur.monitor_id
      ? await c.query(
          "update monitors set name=$3, type='synthetics alert', query=$4, message=$5, tags=$6, priority=$7, options=options || $8::jsonb, modified_at=now() where org_id=$1 and id=$2",
          [orgId, cur.monitor_id, m.name, m.query, m.message, m.tags, m.priority, m.options],
        )
      : null;
    const monitorId = synced?.rowCount ? Number(cur.monitor_id) : await insertMonitor(c, orgId, def, publicId, creator);

    await c.query(
      `update synthetic_tests set name=$2, subtype=$3, config=$4, options=$5, locations=$6, status=$7, message=$8, tags=$9, monitor_id=$10, modified_at=now(),
       next_run_at = case when $7 = 'live' then $11 else next_run_at end,
       resumed_at = case when status = 'paused' and $7 = 'live' then $11 else resumed_at end where id=$1`,
      [cur.id, def.name, def.subtype, def.config, def.options, def.locations, def.status, def.message, def.tags, monitorId, Date.now()],
    );
    return { monitorId };
  });
}

/** Deletes tests, their results and their monitors; returns the tests deleted. */
export function deleteTests(orgId: number, publicIds: string[]): Promise<{ public_id: string; deleted_at: string }[]> {
  return withTransaction(async (c) => {
    const gone = (await c.query("delete from synthetic_tests where org_id=$1 and public_id = any($2) returning id, public_id, monitor_id", [orgId, publicIds]))
      .rows;
    const testIds = gone.map((r) => Number(r.id));
    const monitorIds = gone.map((r) => r.monitor_id).filter((id) => id !== null);

    await c.query("delete from synthetic_results where test_id = any($1)", [testIds]);
    await c.query("delete from monitors where org_id=$1 and id = any($2)", [orgId, monitorIds]);

    const deletedAt = new Date().toISOString();
    return gone.map((r) => ({ public_id: String(r.public_id), deleted_at: deletedAt }));
  });
}

/**
 * Pauses or resumes a test; returns its monitor id, or undefined when not found. A resumed test runs soon, and failures
 * from before the pause no longer count towards an alert (resumed_at).
 */
export async function setTestStatus(orgId: number, publicId: string, status: "live" | "paused"): Promise<number | null | undefined> {
  const row = (
    await pool.query(
      `update synthetic_tests set status=$3, modified_at=now(), next_run_at = case when $3 = 'live' then $4 else next_run_at end,
         resumed_at = case when status = 'paused' and $3 = 'live' then $4 else resumed_at end
       where org_id=$1 and public_id=$2 returning monitor_id`,
      [orgId, publicId, status, Date.now()],
    )
  ).rows[0];
  return row ? (row.monitor_id ?? null) : undefined;
}

const RESULT_COLUMNS = "id, ts, passed, duration_ms, status_code, error, failure_code, cert_expires_at, assertions, attempts, source";

/**
 * Tests of an organization (or one test) with their monitor state, last result and the share of passed results since
 * `uptimeFrom` and in [rangeFrom, rangeTo] (ms).
 */
export async function listTests(orgId: number, opts: { publicId?: string; uptimeFrom: number; rangeFrom: number; rangeTo: number }) {
  const uptime = (range: string) =>
    `(select json_build_object('pct', case when count(*) = 0 then null else 100.0 * count(*) filter (where passed) / count(*) end, 'checks', count(*))
       from synthetic_results where test_id = t.id and source = 'scheduled' and ${range})`;
  return (
    await pool.query(
      `select t.*, m.overall_state,
         (select to_jsonb(r) from (select ${RESULT_COLUMNS} from synthetic_results where test_id = t.id order by ts desc limit 1) r) as last_result,
         ${uptime("ts >= $2")} as uptime_24h, ${uptime("ts >= $3 and ts <= $4")} as uptime_range
       from synthetic_tests t left join monitors m on m.id = t.monitor_id and m.org_id = t.org_id
       where t.org_id = $1 and ($5::text is null or t.public_id = $5) order by t.name, t.id`,
      [orgId, opts.uptimeFrom, opts.rangeFrom, opts.rangeTo, opts.publicId ?? null],
    )
  ).rows;
}

export async function findTest(orgId: number, publicId: string): Promise<TestRow | null> {
  return (await pool.query("select * from synthetic_tests where org_id=$1 and public_id=$2", [orgId, publicId])).rows[0] ?? null;
}

/** Results of a test in [from, to] (ms), newest first. */
export async function listResults(testId: number, from: number, to: number, limit: number) {
  return (
    await pool.query(`select ${RESULT_COLUMNS} from synthetic_results where test_id=$1 and ts >= $2 and ts <= $3 order by ts desc limit $4`, [
      testId,
      from,
      to,
      limit,
    ])
  ).rows;
}

export interface RecordOptions {
  source: ResultSource;
  /** When the run finished (ms); `ts` is when it started. */
  finishedAt: number;
  /** The running_until value the run was claimed with; the claim is released if it is still ours. */
  claim: number;
  /** Scheduled runs: next run time, unless the test was changed while it ran (which rescheduled it). */
  nextRunAt?: number;
}

/** Stores a run's result (unless the test was deleted meanwhile), its last run time, and releases the run's claim. */
export async function recordResult(test: Pick<TestRow, "id" | "org_id">, r: RunResult, ts: number, o: RecordOptions) {
  const row = (
    await pool.query(
      `insert into synthetic_results (org_id, test_id, ts, finished_at, source, passed, duration_ms, status_code, error, failure_code, cert_expires_at, assertions, attempts)
       select $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13 where exists (select 1 from synthetic_tests where id=$2) returning ${RESULT_COLUMNS}`,
      [
        test.org_id,
        test.id,
        ts,
        o.finishedAt,
        o.source,
        r.passed,
        r.duration_ms,
        r.status_code,
        r.error,
        r.failure_code,
        r.cert_expires_at,
        JSON.stringify(r.assertions),
        r.attempts,
      ],
    )
  ).rows[0];
  await pool.query(
    `update synthetic_tests set last_run_at=$2,
       next_run_at = case when $4::bigint is not null and next_run_at = $3::bigint then $4::bigint else next_run_at end,
       running_until = case when running_until = $3::bigint then null else running_until end
     where id=$1`,
    [test.id, ts, o.claim, o.nextRunAt ?? null],
  );
  return row ?? null;
}

/** Serializes leases and claims across server processes, so the per-organization limit holds. */
const LEASE_LOCK = 386428102;

/**
 * Takes up to `limit` due live tests to run, marking them running (running_until) and pushing their next run LEASE_MS
 * ahead. Organizations take turns: every organization's oldest due test comes before any organization's second one,
 * and no organization has more than `perOrg` runs at once (counting runs already in progress anywhere).
 */
export function leaseDueTests(limit: number, now: number, perOrg = MAX_CONCURRENT_PER_ORG): Promise<TestRow[]> {
  return withTransaction(async (c) => {
    await c.query("select pg_advisory_xact_lock($1)", [LEASE_LOCK]);
    const rows = (
      await c.query(
        `with busy as (
           select org_id, count(*)::int as n from synthetic_tests where running_until > $1 group by org_id
         ), due as (
           select id, org_id, next_run_at, row_number() over (partition by org_id order by next_run_at, id) as turn
           from synthetic_tests where status = 'live' and next_run_at <= $1 and (running_until is null or running_until <= $1)
         ), picked as (
           select d.id from due d left join busy b on b.org_id = d.org_id
           where d.turn + coalesce(b.n, 0) <= $3 order by d.turn, d.next_run_at, d.id limit $4
         )
         update synthetic_tests set next_run_at = $2, running_until = $2 where id in (select id from picked) returning *`,
        [now, now + LEASE_MS, perOrg, limit],
      )
    ).rows;
    // rows of synthetic_tests, as returned by "returning *"
    return rows as unknown as TestRow[];
  });
}

/**
 * Claims triggered runs of an organization's tests under the same per-organization limit as scheduled runs. Returns the
 * claim (running_until value), or why the runs cannot start now.
 */
export function claimManualRuns(orgId: number, testIds: number[], now: number, perOrg = MAX_CONCURRENT_PER_ORG): Promise<{ claim: number } | { busy: string }> {
  return withTransaction(async (c) => {
    await c.query("select pg_advisory_xact_lock($1)", [LEASE_LOCK]);
    const running = (
      await c.query(
        "select count(*)::int as n, count(*) filter (where id = any($2))::int as same from synthetic_tests where org_id=$1 and running_until > $3",
        [orgId, testIds, now],
      )
    ).rows[0];
    if (Number(running?.same)) return { busy: "The test is already running; try again when it finishes" };
    if (Number(running?.n) + testIds.length > perOrg)
      return { busy: `At most ${perOrg} checks of an organization run at the same time; try again in a moment` };

    const claim = now + LEASE_MS;
    await c.query("update synthetic_tests set running_until = $2 where id = any($1)", [testIds, claim]);
    return { claim };
  });
}

/** Drops synthetic results older than the retention cutoff (ms). */
export async function pruneSyntheticResults(cutoffMs: number): Promise<void> {
  await pool
    .query("delete from synthetic_results where ts < $1", [cutoffMs])
    .catch((e) => logger.warn({ err: String(e) }, "synthetic results retention failed"));
}

const VAR = "synthetics.attributes";

/**
 * Value of the `synthetics alert` monitor of a test (see syntheticAlertValue) as one group "*", tagged with the test id
 * and the test's tags, with the template variables of the latest result.
 */
export async function syntheticMonitorValues(orgId: number, publicId: string) {
  const test = (
    await pool.query("select id, name, status, config, options, tags, resumed_at from synthetic_tests where org_id=$1 and public_id=$2", [orgId, publicId])
  ).rows[0];
  if (!test) return new Map([["*", { value: null, tags: [`test_id:${publicId}`] }]]);

  // Only scheduled runs count (triggered runs never change the monitor), and the failure streak starts after the last
  // pass or the last resume, whichever is later.
  const s = (
    await pool.query(
      `select (select to_jsonb(r) from (select ts, finished_at, passed, error, failure_code from synthetic_results
                where test_id=$1 and source='scheduled' order by ts desc limit 1) r) as latest,
         (select min(ts) from synthetic_results where test_id=$1 and source='scheduled' and not passed
            and ts > greatest(coalesce((select max(ts) from synthetic_results where test_id=$1 and source='scheduled' and passed), 0), coalesce($2::bigint, 0))) as streak_start`,
      [test.id, test.resumed_at],
    )
  ).rows[0];
  const latest = s.latest ? { ts: Number(s.latest.ts), finishedAt: Number(s.latest.finished_at ?? s.latest.ts), passed: !!s.latest.passed } : null;
  const retry = test.options?.retry ?? {};
  const value = syntheticAlertValue({
    paused: test.status === "paused",
    tickEvery: Number(test.options?.tick_every) || 300,
    minFailureDuration: Number(test.options?.min_failure_duration) || 0,
    maxRunMs: maxRunMs({
      options: { retry: { count: Number(retry.count) || 0, interval: Number(retry.interval) || 0 } },
      config: {
        request: { timeout: Number(test.config?.request?.timeout) || 30 },
        assertions: Array.isArray(test.config?.assertions) ? test.config.assertions : [],
      },
    }),
    latest,
    streakStart: s.streak_start === null ? null : Number(s.streak_start),
    now: Date.now(),
  });
  const failing = !!s.latest && !s.latest.passed;
  const vars: Record<string, string> = {
    [`${VAR}.test.name`]: String(test.name),
    [`${VAR}.test.public_id`]: publicId,
    [`${VAR}.result.failure.message`]: failing ? String(s.latest.error ?? "") : "",
    [`${VAR}.result.failure.code`]: failing ? String(s.latest.failure_code ?? "") : "",
  };
  return new Map([["*", { value, tags: [`test_id:${publicId}`, ...(test.tags ?? [])], lastMs: latest?.finishedAt, vars }]]);
}
