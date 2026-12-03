import { logger } from "../lib/logger";
import { normalizeTest } from "../lib/synthetics";
import { runCheck, type RunResult } from "../lib/syntheticsCheck";
import { leaseDueTests, recordResult, type ResultSource, type TestRow } from "../lib/syntheticsStore";
import { evaluateMonitor } from "./monitors";

// Scheduler for synthetic tests. Every few seconds due live tests are leased (lib/syntheticsStore.ts): organizations take
// turns, each has a limit of concurrent runs, and several server processes never run the same test twice. Each run
// stores a result; scheduled results then evaluate the test's monitor right away, so an alert does not wait for the
// 30 s monitor loop. Triggered (manual) runs are stored and returned but never change the monitor, as in Datadog.

const TICK_MS = 5_000;
/** Runs at once in this process, all organizations together. */
const MAX_CONCURRENT = 10;
let running = 0;

export interface RunMode {
  source: ResultSource;
  /** Retry a failed check as the test's options say (scheduled runs). */
  retry: boolean;
  /** running_until value the run was leased or claimed with. */
  claim: number;
}

/** Runs a stored test once, records the result and, for scheduled runs, evaluates its monitor. */
export async function runStoredTest(row: TestRow, mode: RunMode) {
  const started = Date.now();
  const result = await checkRow(row, mode.retry);
  const tickMs = (Number(row.options?.tick_every) || 300) * 1000;
  const scheduled = mode.source === "scheduled";

  const stored = await recordResult(row, result, started, {
    source: mode.source,
    finishedAt: Date.now(),
    claim: mode.claim,
    nextRunAt: scheduled ? started + tickMs : undefined,
  });

  if (scheduled && row.monitor_id)
    await evaluateMonitor(row.monitor_id).catch((e) => logger.warn({ err: String(e), monitorId: row.monitor_id }, "synthetics: monitor evaluation failed"));
  logger.debug(
    { test: row.public_id, source: mode.source, passed: result.passed, failure: result.failure_code, attempts: result.attempts },
    "synthetics: test ran",
  );
  return stored;
}

/** Runs a test handed out by leaseDueTests (its running_until is the lease). */
export function runLeased(row: TestRow) {
  return runStoredTest(row, { source: "scheduled", retry: true, claim: Number(row.running_until) });
}

/** A stored definition is checked again before it runs; one that no longer validates is recorded as a failed run. */
async function checkRow(row: TestRow, retry: boolean): Promise<RunResult> {
  let spec: ReturnType<typeof normalizeTest>;
  try {
    spec = normalizeTest(row);
  } catch (e) {
    const error = `Error: invalid test definition: ${e instanceof Error ? e.message : String(e)}`;
    return { passed: false, duration_ms: null, status_code: null, error, failure_code: "ERROR", cert_expires_at: null, assertions: [], attempts: 1 };
  }
  return runCheck(spec, { retry });
}

async function tick() {
  if (running >= MAX_CONCURRENT) return;
  const rows = await leaseDueTests(MAX_CONCURRENT - running, Date.now());
  for (const row of rows) {
    running++;
    void runLeased(row)
      .catch((e) => logger.warn({ err: String(e), test: row.public_id }, "synthetics: run failed"))
      .finally(() => running--);
  }
}

export function startSyntheticsLoop() {
  const safeTick = () => tick().catch((e) => logger.warn({ err: String(e) }, "synthetics loop failed"));
  setInterval(safeTick, TICK_MS);
  setTimeout(safeTick, 2_000);
}
