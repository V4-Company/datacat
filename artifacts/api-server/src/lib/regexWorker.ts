import { Worker } from "node:worker_threads";

// Regular expressions from synthetic test assertions run in one long-lived worker thread, one at a time, with a hard time
// limit. A pattern that backtracks catastrophically only costs its own assertion: the worker is terminated and a new
// one started, and the server's event loop never runs untrusted patterns. A worker that cannot start fails the job
// with an error (the assertion fails) and the next job tries a new one.

export const REGEX_TIMEOUT_MS = 200;
const READY_TIMEOUT_MS = 2_000;

const WORKER_SOURCE = `
const { parentPort } = require("node:worker_threads");
parentPort.on("message", ({ pattern, input }) => {
  try {
    parentPort.postMessage({ matched: new RegExp(pattern).test(input) });
  } catch (e) {
    parentPort.postMessage({ error: String(e && e.message || e) });
  }
});
`;

export type RegexOutcome = { matched: boolean } | { timedOut: true } | { error: string };

/** The part of a worker_threads Worker the runner uses (replaceable in tests). */
export type WorkerLike = Pick<Worker, "postMessage" | "terminate" | "once" | "off" | "unref">;

interface Job {
  pattern: string;
  input: string;
  resolve: (o: RegexOutcome) => void;
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createRegexRunner(
  spawn: () => WorkerLike = () => new Worker(WORKER_SOURCE, { eval: true }),
  timeoutMs = REGEX_TIMEOUT_MS,
  readyTimeoutMs = READY_TIMEOUT_MS,
) {
  let current: { worker: WorkerLike; ready: Promise<void> } | null = null;
  const queue: Job[] = [];
  let busy = false;

  const discard = () => {
    const w = current?.worker;
    current = null;
    void Promise.resolve()
      .then(() => w?.terminate())
      .catch(() => undefined);
  };

  /** A started worker; throws when it cannot be spawned, reports an error or is not online within readyTimeoutMs. */
  async function started(): Promise<WorkerLike> {
    if (!current) {
      const worker = spawn();
      worker.unref();
      const ready = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`regex worker did not start within ${readyTimeoutMs} ms`)), readyTimeoutMs);
        worker.once("online", () => {
          clearTimeout(timer);
          resolve();
        });
        worker.once("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
      });
      current = { worker, ready };
    }
    await current.ready;
    return current.worker;
  }

  async function runJob(job: Job): Promise<RegexOutcome> {
    let worker: WorkerLike;
    try {
      worker = await started();
    } catch (e) {
      discard();
      return { error: `regex worker unavailable: ${messageOf(e)}` };
    }
    return new Promise((resolve) => {
      const finish = (o: RegexOutcome, restart: boolean) => {
        clearTimeout(timer);
        worker.off("message", onMessage);
        worker.off("error", onError);
        if (restart) discard();
        resolve(o);
      };
      const onMessage = (m: { matched?: boolean; error?: string }) => finish(m.error !== undefined ? { error: m.error } : { matched: !!m.matched }, false);
      const onError = (e: unknown) => finish({ error: `regex worker failed: ${messageOf(e)}` }, true);
      const timer = setTimeout(() => finish({ timedOut: true }, true), timeoutMs);
      worker.once("message", onMessage);
      worker.once("error", onError);
      worker.postMessage({ pattern: job.pattern, input: job.input });
    });
  }

  async function drain() {
    busy = true;
    for (let job = queue.shift(); job; job = queue.shift()) {
      const outcome = await runJob(job).catch((e: unknown): RegexOutcome => ({ error: messageOf(e) }));
      job.resolve(outcome);
    }
    busy = false;
  }

  /** Tests `pattern` against `input` off the main thread; times out after timeoutMs. Never rejects. */
  return (pattern: string, input: string): Promise<RegexOutcome> =>
    new Promise((resolve) => {
      queue.push({ pattern, input, resolve });
      if (!busy) void drain();
    });
}

export const regexTest = createRegexRunner();
