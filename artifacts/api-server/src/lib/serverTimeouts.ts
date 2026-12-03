import type { Server } from "node:http";

type Env = Record<string, string | undefined>;

function secondsToMs(env: Env, name: string, fallbackSeconds: number): number {
  const raw = env[name] ?? String(fallbackSeconds);
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`Invalid ${name} value: "${raw}"`);
  return seconds * 1000;
}

// A load balancer reuses idle connections for up to its idle timeout (60s on AWS ALB). Node closes them after 5s by
// default, so the balancer can send a request on a connection Node already closed and answer 502. Keep connections
// open longer than the balancer does, with headersTimeout just above keepAliveTimeout.
export function applyServerTimeouts(server: Server, env: Env = process.env): void {
  server.keepAliveTimeout = secondsToMs(env, "DATACAT_KEEPALIVE_TIMEOUT_SECONDS", 65);
  server.headersTimeout = secondsToMs(env, "DATACAT_HEADERS_TIMEOUT_SECONDS", 66);
}
