import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { guardedLookup, type ResolveAll } from "./safeHttp";
import {
  hostRefusal,
  syntheticsAllowPrivate,
  targetGuard,
  type CheckSpec,
  type FailureCode,
  type HttpRequest,
  type SslRequest,
  type TargetGuard,
} from "./synthetics";
import { judge, type CheckOutcome, type Observation } from "./syntheticsAssert";

// Runs one synthetic check from this server. Every connection goes through the target guard: refused address literals
// are never dialed and hostnames are refused when any address they resolve to is refused (also on each redirect hop).
// Nothing here throws: failures become an Observation with a failure code and a readable message.

const BODY_LIMIT = 64 * 1024;
const MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NODATA", "EAI_NONAME"]);
const USER_AGENT = "DataCat-Synthetics/1.0";

class CheckError extends Error {
  constructor(
    public readonly code: FailureCode,
    message: string,
  ) {
    super(message);
  }
}

export interface RunOptions {
  /** Defaults to DATACAT_SYNTHETICS_ALLOW_PRIVATE, read on each run. */
  allowPrivate?: boolean;
  /** Replaces the address predicate (tests). */
  refuse?: (ip: string) => boolean;
  /** Replaces DNS resolution (tests). */
  resolveAll?: ResolveAll;
  /** Retry a failed check as options.retry says (scheduled runs); triggered runs make one attempt. */
  retry?: boolean;
}
export type RunResult = CheckOutcome & { attempts: number };

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runCheck(spec: CheckSpec, opts: RunOptions = {}): Promise<RunResult> {
  const guard = targetGuard(opts.allowPrivate ?? syntheticsAllowPrivate(), opts.refuse, opts.resolveAll);
  const maxAttempts = opts.retry ? spec.options.retry.count + 1 : 1;

  let outcome = await attempt(spec, guard);
  let attempts = 1;
  while (!outcome.passed && attempts < maxAttempts) {
    await wait(spec.options.retry.interval);
    outcome = await attempt(spec, guard);
    attempts++;
  }

  return { ...outcome, attempts };
}

async function attempt(spec: CheckSpec, guard: TargetGuard): Promise<CheckOutcome> {
  const observation =
    spec.subtype === "ssl"
      ? await observeSsl(spec.config.request, spec.options.accept_self_signed, guard)
      : await observeHttp(spec.config.request, spec.options, guard);
  return judge(spec.config.assertions, observation, spec.subtype);
}

function failedObservation(failure: Observation["failure"]): Observation {
  return { durationMs: null, statusCode: null, headers: {}, body: "", certExpiresAt: null, failure };
}

interface HopResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  certExpiresAt: number | null;
}
interface HopRequest {
  method: string;
  headers: Record<string, string>;
  body?: string;
  deadline: number;
  timeoutS: number;
  acceptSelfSigned: boolean;
  guard: TargetGuard;
}

async function observeHttp(req: HttpRequest, options: CheckSpec["options"], guard: TargetGuard): Promise<Observation> {
  const started = performance.now();
  const hop: HopRequest = {
    method: req.method,
    headers: withUserAgent(req.headers),
    body: req.body,
    deadline: Date.now() + req.timeout * 1000,
    timeoutS: req.timeout,
    acceptSelfSigned: options.accept_self_signed,
    guard,
  };
  let target = new URL(req.url);

  try {
    for (let hops = 0; ; hops++) {
      const res = await requestOnce(target, hop);
      const location = res.headers.location;
      const followRedirect = options.follow_redirects && REDIRECT_STATUSES.has(res.status) && !!location;
      if (!followRedirect)
        return {
          durationMs: performance.now() - started,
          statusCode: res.status,
          headers: res.headers,
          body: res.body,
          certExpiresAt: res.certExpiresAt,
          failure: null,
        };

      if (hops >= MAX_REDIRECTS) throw new CheckError("TOO_MANY_REDIRECTS", `Error: more than ${MAX_REDIRECTS} redirects`);

      const next = new URL(location, target);
      if (next.protocol !== "http:" && next.protocol !== "https:") throw new CheckError("ERROR", `Error: redirect to a non-http(s) URL (${next.protocol})`);
      if (next.origin !== target.origin) hop.headers = { "user-agent": USER_AGENT };
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && hop.method === "POST")) {
        hop.method = "GET";
        hop.body = undefined;
      }
      target = next;
    }
  } catch (e) {
    return failedObservation(failureOf(e));
  }
}

function withUserAgent(headers: Record<string, string>): Record<string, string> {
  const hasAgent = Object.keys(headers).some((k) => k.toLowerCase() === "user-agent");
  return hasAgent ? { ...headers } : { ...headers, "user-agent": USER_AGENT };
}

function hostAndPort(u: URL): string {
  return `${u.hostname}:${u.port || (u.protocol === "https:" ? 443 : 80)}`;
}

function requestOnce(u: URL, o: HopRequest): Promise<HopResponse> {
  const refusal = hostRefusal(u.hostname.replace(/^\[|\]$/g, ""), o.guard);
  if (refusal) return Promise.reject(new CheckError("BLOCKED", `Error: ${refusal}`));
  const remaining = o.deadline - Date.now();
  if (remaining <= 0) return Promise.reject(new CheckError("TIMEOUT", `Error: timeout: no response within ${o.timeoutS} s`));
  const headers: Record<string, string | number> = { ...o.headers };
  if (o.body !== undefined) headers["content-length"] = Buffer.byteLength(o.body);
  const mod = u.protocol === "https:" ? https : http;

  return new Promise((resolve, reject) => {
    let settled = false;
    let connected = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = mod.request(
      u,
      { method: o.method, headers, agent: false, lookup: guardedLookup(o.guard.refuse, o.guard.resolveAll), rejectUnauthorized: !o.acceptSelfSigned },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const certExpiresAt = certExpiry(res.socket);
        const done = () =>
          settle(() =>
            resolve({ status: res.statusCode ?? 0, headers: flatHeaders(res.headers), body: Buffer.concat(chunks).toString("utf8"), certExpiresAt }),
          );
        res.on("data", (chunk: Buffer) => {
          if (size >= BODY_LIMIT) return;
          chunks.push(chunk.subarray(0, BODY_LIMIT - size));
          size += Math.min(chunk.length, BODY_LIMIT - size);
          if (size < BODY_LIMIT) return;
          done();
          res.destroy();
        });
        res.on("end", done);
        res.on("error", (e) => settle(() => reject(e)));
        res.on("aborted", () => settle(() => reject(Object.assign(new Error("response aborted"), { code: "ECONNRESET" }))));
      },
    );
    req.on("socket", (s) => s.once(u.protocol === "https:" ? "secureConnect" : "connect", () => (connected = true)));
    const timer = setTimeout(() => {
      const message = connected ? `Error: timeout: no complete response within ${o.timeoutS} s` : `Error: connect ETIMEDOUT ${hostAndPort(u)}`;
      settle(() => reject(new CheckError("TIMEOUT", message)));
      req.destroy();
    }, remaining);
    req.on("error", (e) => settle(() => reject(e)));
    req.end(o.body);
  });
}

function flatHeaders(h: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined) out[k] = Array.isArray(v) ? v.join(", ") : v;
  return out;
}

/** Expiry (ms) of the peer certificate of a TLS socket, or null. */
function certExpiry(socket: unknown): number | null {
  if (!(socket instanceof tls.TLSSocket)) return null;
  const ms = Date.parse(socket.getPeerCertificate()?.valid_to ?? "");
  return Number.isNaN(ms) ? null : ms;
}

function observeSsl(req: SslRequest, acceptSelfSigned: boolean, guard: TargetGuard): Promise<Observation> {
  const started = performance.now();
  const refusal = hostRefusal(req.host, guard);
  if (refusal) return Promise.resolve(failedObservation({ code: "BLOCKED", message: `Error: ${refusal}` }));

  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    const finish = (o: Observation) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(o);
    };
    const socket = tls.connect({
      host: req.host,
      port: req.port,
      servername: net.isIP(req.host) ? undefined : req.host,
      rejectUnauthorized: false,
      lookup: guardedLookup(guard.refuse, guard.resolveAll),
    });
    socket.once("connect", () => (connected = true));
    const timer = setTimeout(() => {
      const message = connected ? `Error: TLS handshake timeout after ${req.timeout} s` : `Error: connect ETIMEDOUT ${req.host}:${req.port}`;
      finish(failedObservation({ code: "TIMEOUT", message }));
    }, req.timeout * 1000);
    socket.once("secureConnect", () => {
      const certExpiresAt = certExpiry(socket);
      const untrusted = !acceptSelfSigned && !socket.authorized;
      const failure: Observation["failure"] = untrusted
        ? { code: "SSL", message: `Error: certificate error: ${String(socket.authorizationError)}` }
        : certExpiresAt === null
          ? { code: "SSL", message: "Error: the server sent no certificate" }
          : null;
      finish({ durationMs: performance.now() - started, statusCode: null, headers: {}, body: "", certExpiresAt, failure });
    });
    socket.once("error", (e) => finish(failedObservation(failureOf(e))));
  });
}

function errorParts(e: unknown): { code: string; message: string } {
  const first = e instanceof AggregateError && e.errors.length ? e.errors[0] : e;
  const code = String((first as { code?: unknown })?.code ?? (e as { code?: unknown })?.code ?? "");
  const message = first instanceof Error ? first.message : String(first);
  return { code, message };
}

/** Failure code and message for a request error. */
function failureOf(e: unknown): { code: FailureCode; message: string } {
  if (e instanceof CheckError) return { code: e.code, message: e.message };
  const { code, message } = errorParts(e);
  if (code === "EBLOCKED") return { code: "BLOCKED", message: `Error: ${message}` };
  if (DNS_CODES.has(code)) return { code: "DNS", message: `Error: ${message}` };
  if (code === "ECONNREFUSED") return { code: "CONNREFUSED", message: `Error: ${message}` };
  if (code === "ECONNRESET" || code === "EPIPE" || message === "socket hang up") return { code: "CONNRESET", message: `Error: ${message}` };
  if (code === "ETIMEDOUT") return { code: "TIMEOUT", message: `Error: ${message}` };
  if (/CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS|ERR_SSL/.test(code)) return { code: "SSL", message: `Error: certificate error: ${code} (${message})` };
  return { code: "ERROR", message: `Error: ${message || code || "request failed"}` };
}
