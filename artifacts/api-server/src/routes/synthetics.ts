import { Router, type Request } from "express";
import { h, HttpError, pageLimit, parseTime } from "../lib/http";
import { requireOrg } from "../middlewares/authMiddleware";
import { checkTestTarget, normalizeTest, PUBLIC_ID_RE } from "../lib/synthetics";
import { redactConfig, restoreHidden } from "../lib/syntheticsRedact";
import {
  claimManualRuns,
  createTest,
  deleteTests,
  findTest,
  listResults,
  listTests,
  MAX_CONCURRENT_PER_ORG,
  setTestStatus,
  updateTest,
  type Creator,
  type TestRow,
} from "../lib/syntheticsStore";
import { runStoredTest } from "../jobs/synthetics";
import { evaluateMonitor } from "../jobs/monitors";
import { logger } from "../lib/logger";

// Synthetic API tests, Datadog-compatible (/api/v1/synthetics/...). Organization members and API + application key
// pairs manage them, like monitors; the internal MCP credential can only read. Request header values and URL query
// values can carry credentials: only admins see them, as with notification channels (lib/syntheticsRedact.ts).

const router: Router = Router();
router.use("/v1/synthetics", requireOrg);

const DAY_MS = 86_400_000;
/** Triggered runs share the per-organization limit of concurrent runs, so one call cannot ask for more. */
const MAX_TRIGGER = MAX_CONCURRENT_PER_ORG;

const creatorOf = (req: Request): Creator => ({
  id: req.authUser?.id ?? null,
  name: [req.authUser?.firstName, req.authUser?.lastName].filter(Boolean).join(" ") || req.authUser?.email || "API",
});

/** A route's public id; anything that is not one is a 404, like an unknown test. */
function publicIdOf(v: unknown): string {
  const id = String(v ?? "");
  if (!PUBLIC_ID_RE.test(id)) throw new HttpError(404, "Synthetic test not found");
  return id;
}

type Row = Record<string, unknown>;
const numOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const isoOf = (v: unknown) => (v instanceof Date ? v : new Date(String(v))).toISOString();
const field = (v: unknown, k: string): unknown => (v && typeof v === "object" ? (v as Row)[k] : undefined);

export function resultOut(r: Row) {
  return {
    result_id: String(r.id),
    check_time: Number(r.ts),
    passed: !!r.passed,
    duration_ms: numOrNull(r.duration_ms),
    status_code: numOrNull(r.status_code),
    error: r.error ?? null,
    failure_code: r.failure_code ?? null,
    cert_expires_at: numOrNull(r.cert_expires_at),
    attempts: Number(r.attempts),
    assertions: r.assertions ?? [],
    source: r.source === "manual" ? "manual" : "scheduled",
  };
}

const isAdmin = (req: Request) => req.authUser?.role === "admin";

const pct = (u: unknown) => {
  const v = numOrNull(field(u, "pct"));
  return v === null ? null : Math.round(v * 100) / 100;
};

function testOut(r: Row, showSecrets: boolean, range?: { from: number; to: number }) {
  return {
    public_id: r.public_id,
    name: r.name,
    type: "api",
    subtype: r.subtype,
    status: r.status,
    config: showSecrets ? r.config : redactConfig(r.config),
    options: r.options,
    locations: r.locations,
    message: r.message,
    tags: r.tags,
    monitor_id: r.monitor_id ?? null,
    overall_state: r.overall_state ?? null,
    creator: { name: r.creator_name ?? null },
    created_at: isoOf(r.created_at),
    modified_at: isoOf(r.modified_at),
    last_result: r.last_result ? resultOut(r.last_result as Row) : null,
    uptime_24h: pct(r.uptime_24h),
    ...(range ? { uptime: { from: range.from, to: range.to, pct: pct(r.uptime_range), checks: Number(field(r.uptime_range, "checks") ?? 0) } } : {}),
  };
}

/** Uptime range from ?from=&to= (any time format the API accepts), in ms; absent unless asked for. */
function uptimeRange(q: Request["query"]): { from: number; to: number } | undefined {
  if (q.from === undefined && q.to === undefined) return undefined;
  const now = Math.floor(Date.now() / 1000);
  const to = parseTime(q.to, now, now);
  const from = parseTime(q.from, to - 86400, now);
  if (from > to) throw new HttpError(400, "'from' must be before 'to'");
  return { from: from * 1000, to: to * 1000 };
}

async function oneTest(req: Request, publicId: string) {
  const now = Date.now();
  const row = (await listTests(req.orgId!, { publicId, uptimeFrom: now - DAY_MS, rangeFrom: now - DAY_MS, rangeTo: now }))[0];
  if (!row) throw new HttpError(404, "Synthetic test not found");
  return testOut(row, isAdmin(req));
}

function definitionOf(body: unknown) {
  const def = normalizeTest(body);
  checkTestTarget(def);
  return def;
}

const evaluateLater = (monitorId: number) =>
  evaluateMonitor(monitorId).catch((e) => logger.warn({ err: String(e), monitorId }, "synthetics: monitor evaluation failed"));

router.get(
  "/v1/synthetics/tests",
  h(async (req, res) => {
    const now = Date.now();
    const range = uptimeRange(req.query);
    const rows = await listTests(req.orgId!, { uptimeFrom: now - DAY_MS, rangeFrom: range?.from ?? now - DAY_MS, rangeTo: range?.to ?? now });
    res.json({ tests: rows.map((r) => testOut(r, isAdmin(req), range)) });
  }),
);

router.post(
  "/v1/synthetics/tests/api",
  h(async (req, res) => {
    const def = definitionOf(req.body);
    const { publicId, monitorId } = await createTest(req.orgId!, def, creatorOf(req));
    void evaluateLater(monitorId);
    res.json(await oneTest(req, publicId));
  }),
);

router.post(
  "/v1/synthetics/tests/delete",
  h(async (req, res) => {
    const ids = req.body?.public_ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some((x) => typeof x !== "string"))
      throw new HttpError(400, "public_ids must be a list of 1 to 500 test ids");
    const deleted = await deleteTests(req.orgId!, ids);
    if (!deleted.length) throw new HttpError(404, "Synthetic test not found");
    res.json({ deleted_tests: deleted });
  }),
);

router.post(
  "/v1/synthetics/tests/trigger",
  h(async (req, res) => {
    const tests = req.body?.tests;
    if (!Array.isArray(tests) || !tests.length || tests.length > MAX_TRIGGER)
      throw new HttpError(400, `tests must be a list of 1 to ${MAX_TRIGGER} {public_id} objects`);
    const ids = [...new Set(tests.map((t: unknown) => publicIdOf((t as { public_id?: unknown } | null)?.public_id)))];
    const found = await Promise.all(ids.map((id) => findTest(req.orgId!, id)));
    const rows = found.filter((r): r is TestRow => r !== null);
    if (rows.length !== ids.length) throw new HttpError(404, "Synthetic test not found");

    const claimed = await claimManualRuns(
      req.orgId!,
      rows.map((r) => r.id),
      Date.now(),
    );
    if ("busy" in claimed) throw new HttpError(429, claimed.busy);

    // one attempt, no retry; manual results are stored and returned but do not change the monitor
    const results = await Promise.all(rows.map((row) => runStoredTest(row, { source: "manual", retry: false, claim: claimed.claim })));
    res.json({ results: rows.map((row, i) => ({ public_id: row.public_id, result: results[i] ? resultOut(results[i]) : null })) });
  }),
);

router.get(
  ["/v1/synthetics/tests/api/:public_id", "/v1/synthetics/tests/:public_id"],
  h(async (req, res) => {
    res.json(await oneTest(req, publicIdOf(req.params.public_id)));
  }),
);

router.put(
  "/v1/synthetics/tests/api/:public_id",
  h(async (req, res) => {
    const publicId = publicIdOf(req.params.public_id);
    const stored = await findTest(req.orgId!, publicId);
    if (!stored) throw new HttpError(404, "Synthetic test not found");
    const def = restoreHidden(definitionOf(req.body), stored);
    const updated = await updateTest(req.orgId!, publicId, def, creatorOf(req));
    if (!updated) throw new HttpError(404, "Synthetic test not found");
    void evaluateLater(updated.monitorId);
    res.json(await oneTest(req, publicId));
  }),
);

router.put(
  "/v1/synthetics/tests/:public_id/status",
  h(async (req, res) => {
    const publicId = publicIdOf(req.params.public_id);
    const status = req.body?.new_status;
    if (status !== "live" && status !== "paused") throw new HttpError(400, 'new_status must be "live" or "paused"');
    const monitorId = await setTestStatus(req.orgId!, publicId, status);
    if (monitorId === undefined) throw new HttpError(404, "Synthetic test not found");
    if (monitorId !== null) await evaluateLater(monitorId);
    res.json(true);
  }),
);

router.get(
  "/v1/synthetics/tests/:public_id/results",
  h(async (req, res) => {
    const row = await findTest(req.orgId!, publicIdOf(req.params.public_id));
    if (!row) throw new HttpError(404, "Synthetic test not found");
    const ms = (v: unknown, def: number) => {
      if (v === undefined || v === "") return def;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `Invalid timestamp: ${String(v)}`);
      return n;
    };
    const to = ms(req.query.to_ts, Date.now());
    const from = ms(req.query.from_ts, 0);
    if (from > to) throw new HttpError(400, "from_ts must be before to_ts");
    const rows = await listResults(row.id, from, to, pageLimit(req.query.limit, 100, 1000));
    res.json({ results: rows.map(resultOut) });
  }),
);

export default router;
