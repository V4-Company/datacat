import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { normalizeTest, type CheckSpec } from "../src/lib/synthetics";
import { runCheck } from "../src/lib/syntheticsCheck";
import type { ResolveAll } from "../src/lib/safeHttp";

// Checks run against real servers on 127.0.0.1, so private targets are allowed here unless a test says otherwise.
const ALLOW = { allowPrivate: true };

let calls = 0;
const server = http.createServer((req, res) => {
  calls++;
  const url = new URL(req.url ?? "/", "http://x");
  switch (url.pathname) {
    case "/ok":
      res.writeHead(200, { "content-type": "application/json", "x-build": "abc-123" });
      res.end('{"status":"ready"}');
      return;
    case "/down":
      res.writeHead(503);
      res.end("unavailable");
      return;
    case "/slow":
      setTimeout(() => res.end("late"), 300);
      return;
    case "/hang":
      return;
    case "/redirect":
      res.writeHead(302, { location: "/ok" });
      res.end();
      return;
    case "/loop":
      res.writeHead(302, { location: "/loop" });
      res.end();
      return;
    case "/flaky":
      res.writeHead(calls % 2 === 1 ? 500 : 200);
      res.end();
      return;
    case "/echo":
      res.writeHead(200, { "x-method": req.method ?? "", "x-auth": String(req.headers.authorization ?? ""), "x-ua": String(req.headers["user-agent"] ?? "") });
      req.pipe(res);
      return;
    case "/to-other":
      res.writeHead(302, { location: `${otherBase}/headers` });
      res.end();
      return;
    case "/to-same":
      res.writeHead(302, { location: "/headers" });
      res.end();
      return;
    case "/headers":
      res.end(JSON.stringify(req.headers));
      return;
    default:
      res.writeHead(404);
      res.end();
  }
});
let base = "";
// A second origin (same host, another port) that reports the headers it received.
const other = http.createServer((req, res) => res.end(JSON.stringify(req.headers)));
let otherBase = "";

let tlsServer: https.Server | null = null;
let tlsPort = 0;
before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
  otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "datacat-tls-"));
  try {
    // Throwaway self-signed certificate made for this run only; valid 30 days.
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${dir}/k.pem`, "-out", `${dir}/c.pem`, "-days", "30", "-subj", "/CN=localhost"],
      { stdio: "ignore" },
    );
    tlsServer = https.createServer({ key: fs.readFileSync(`${dir}/k.pem`), cert: fs.readFileSync(`${dir}/c.pem`) }, (_req, res) => res.end("secure"));
    await new Promise<void>((r) => tlsServer!.listen(0, "127.0.0.1", r));
    tlsPort = (tlsServer.address() as AddressInfo).port;
  } catch {
    tlsServer = null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
after(() => {
  server.close();
  other.close();
  tlsServer?.close();
});

function httpTest(urlPath: string, assertions: unknown[], options: Record<string, unknown> = {}, request: Record<string, unknown> = {}): CheckSpec {
  return normalizeTest({ name: "t", subtype: "http", config: { request: { url: `${base}${urlPath}`, timeout: 2, ...request }, assertions }, options });
}
const STATUS_200 = { type: "statusCode", operator: "is", target: 200 };

test("http: 200 with matching assertions passes and reports duration", async () => {
  const r = await runCheck(httpTest("/ok", [STATUS_200, { type: "responseTime", operator: "lessThan", target: 5000 }]), ALLOW);
  assert.equal(r.passed, true, String(r.error));
  assert.equal(r.status_code, 200);
  assert.equal(r.error, null);
  assert.equal(r.failure_code, null);
  assert.equal(r.attempts, 1);
  assert.ok(r.duration_ms !== null && r.duration_ms >= 0);
  assert.deepEqual(r.assertions[0], { ...STATUS_200, actual: 200, valid: true });
  assert.equal(r.cert_expires_at, null);
});

test("http: 503 fails with a readable message", async () => {
  const r = await runCheck(httpTest("/down", [STATUS_200]), ALLOW);
  assert.equal(r.passed, false);
  assert.equal(r.status_code, 503);
  assert.equal(r.failure_code, "ASSERTION_FAILED");
  assert.equal(r.error, "Assertion failed: status code is 200, got 503");
});

test("http: a slow response fails a response time assertion", async () => {
  const r = await runCheck(httpTest("/slow", [STATUS_200, { type: "responseTime", operator: "lessThan", target: 100 }]), ALLOW);
  assert.equal(r.passed, false);
  assert.match(String(r.error), /^Assertion failed: response time less than 100 ms, got \d+ ms$/);
  assert.equal(r.assertions[0].valid, true);
  assert.equal(r.assertions[1].valid, false);
});

test("http: no response within the timeout is a TIMEOUT failure", async () => {
  const t = Date.now();
  const r = await runCheck(httpTest("/hang", [STATUS_200], {}, { timeout: 1 }), ALLOW);
  assert.ok(Date.now() - t < 2500);
  assert.equal(r.passed, false);
  assert.equal(r.failure_code, "TIMEOUT");
  assert.match(String(r.error), /^Error: .*timeout|^Error: .*ETIMEDOUT/i);
  assert.equal(r.assertions[0].valid, false);
  assert.equal(r.assertions[0].actual, null);
});

test("http: connection refused is a CONNREFUSED failure", async () => {
  const closed = http.createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>((r) => closed.close(() => r()));
  const spec = normalizeTest({ name: "t", config: { request: { url: `http://127.0.0.1:${port}/` }, assertions: [STATUS_200] } });
  const r = await runCheck(spec, ALLOW);
  assert.equal(r.failure_code, "CONNREFUSED");
  assert.match(String(r.error), /^Error: connect ECONNREFUSED 127\.0\.0\.1:\d+$/);
});

test("http: redirects are not followed by default, and are followed with follow_redirects", async () => {
  const plain = await runCheck(httpTest("/redirect", [STATUS_200]), ALLOW);
  assert.equal(plain.status_code, 302);
  assert.equal(plain.passed, false);
  const followed = await runCheck(httpTest("/redirect", [STATUS_200], { follow_redirects: true }), ALLOW);
  assert.equal(followed.status_code, 200);
  assert.equal(followed.passed, true);
  const loop = await runCheck(httpTest("/loop", [STATUS_200], { follow_redirects: true }), ALLOW);
  assert.equal(loop.failure_code, "TOO_MANY_REDIRECTS");
});

test("http: body and header assertions", async () => {
  const ok = await runCheck(
    httpTest("/ok", [
      { type: "body", operator: "contains", target: "ready" },
      { type: "body", operator: "doesNotContain", target: "error" },
      { type: "body", operator: "matches", target: '"status":\\s*"\\w+"' },
      { type: "body", operator: "is", target: '{"status":"ready"}' },
      { type: "header", property: "Content-Type", operator: "contains", target: "json" },
      { type: "header", property: "x-build", operator: "matches", target: "^abc-\\d+$" },
      { type: "header", property: "x-missing", operator: "doesNotContain", target: "x" },
    ]),
    ALLOW,
  );
  assert.equal(ok.passed, true, String(ok.error));
  assert.equal(ok.assertions[4].actual, "application/json");
  const bad = await runCheck(
    httpTest("/ok", [
      { type: "body", operator: "contains", target: "nope" },
      { type: "header", property: "x-build", operator: "is", target: "zzz" },
    ]),
    ALLOW,
  );
  assert.equal(bad.passed, false);
  assert.equal(bad.error, 'Assertion failed: body contains "nope"; Assertion failed: header x-build is "zzz", got "abc-123"');
});

test("http: method, headers and body are sent; a default user agent is added", async () => {
  const r = await runCheck(
    httpTest(
      "/echo",
      [
        { type: "header", property: "x-method", operator: "is", target: "POST" },
        { type: "header", property: "x-auth", operator: "is", target: "Bearer t" },
        { type: "header", property: "x-ua", operator: "contains", target: "DataCat" },
        { type: "body", operator: "is", target: "hello" },
      ],
      {},
      { method: "POST", headers: { Authorization: "Bearer t" }, body: "hello" },
    ),
    ALLOW,
  );
  assert.equal(r.passed, true, String(r.error));
});

test("retry: a failed check is retried, and attempts are reported", async () => {
  calls = 0;
  const r = await runCheck(httpTest("/flaky", [STATUS_200], { retry: { count: 1, interval: 10 } }), { ...ALLOW, retry: true });
  assert.equal(r.passed, true);
  assert.equal(r.attempts, 2);
  const once = await runCheck(httpTest("/down", [STATUS_200], { retry: { count: 2, interval: 10 } }), { ...ALLOW, retry: true });
  assert.equal(once.passed, false);
  assert.equal(once.attempts, 3);
  const noRetry = await runCheck(httpTest("/down", [STATUS_200], { retry: { count: 2, interval: 10 } }), ALLOW);
  assert.equal(noRetry.attempts, 1, "triggered runs make a single attempt");
});

test("SSRF: private and local targets are refused unless allowed", async () => {
  for (const url of [`${base}/ok`, "http://169.254.169.254/latest/meta-data", "http://localhost/", "http://[::1]/", "http://db.internal/"]) {
    const spec = normalizeTest({ name: "t", config: { request: { url }, assertions: [STATUS_200] } });
    const r = await runCheck(spec, { allowPrivate: false });
    assert.equal(r.failure_code, "BLOCKED", url);
    assert.match(String(r.error), /private or local/, url);
  }
  const ssl = normalizeTest({
    name: "t",
    subtype: "ssl",
    config: { request: { host: "10.0.0.1" }, assertions: [{ type: "certificate", operator: "isInMoreThan", target: 1 }] },
  });
  assert.equal((await runCheck(ssl, { allowPrivate: false })).failure_code, "BLOCKED");
});

test("SSRF: a redirect to a refused address is not followed", async () => {
  const hop = http.createServer((_req, res) => {
    res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
    res.end();
  });
  await new Promise<void>((r) => hop.listen(0, "127.0.0.1", r));
  const port = (hop.address() as AddressInfo).port;
  // The first hop is allowed through a test-only predicate; the guard still refuses the metadata address.
  const spec = normalizeTest({
    name: "t",
    config: { request: { url: `http://127.0.0.1:${port}/` }, assertions: [STATUS_200] },
    options: { follow_redirects: true },
  });
  const r = await runCheck(spec, { allowPrivate: false, refuse: (ip) => ip.startsWith("169.254.") });
  hop.close();
  assert.equal(r.failure_code, "BLOCKED");
});

const sslSpec = (acceptSelfSigned: boolean, days: number) =>
  normalizeTest({
    name: "t",
    subtype: "ssl",
    config: {
      request: { host: "127.0.0.1", port: String(tlsPort), timeout: 2 },
      assertions: [{ type: "certificate", operator: "isInMoreThan", target: days }],
    },
    options: { accept_self_signed: acceptSelfSigned },
  });

test("ssl: a self-signed certificate fails unless accept_self_signed, which reports its expiry", { skip: !hasOpenssl() && "openssl not found" }, async () => {
  assert.ok(tlsServer, "local TLS server started");
  const strict = await runCheck(sslSpec(false, 14), ALLOW);
  assert.equal(strict.passed, false);
  assert.equal(strict.failure_code, "SSL");
  assert.match(String(strict.error), /^Error: certificate error: /);
  const relaxed = await runCheck(sslSpec(true, 14), ALLOW);
  assert.equal(relaxed.passed, true, String(relaxed.error));
  const days = ((relaxed.cert_expires_at ?? 0) - Date.now()) / 86_400_000;
  assert.ok(days > 29 && days <= 30, `expires in ${days} days`);
  const soon = await runCheck(sslSpec(true, 60), ALLOW);
  assert.equal(soon.passed, false);
  assert.match(String(soon.error), /^Certificate expires in (29|30)(\.\d)? days \(expected more than 60\)$/);
});

test("https: http tests capture the certificate expiry and honor accept_self_signed", { skip: !hasOpenssl() && "openssl not found" }, async () => {
  assert.ok(tlsServer, "local TLS server started");
  const spec = (accept: boolean) =>
    normalizeTest({
      name: "t",
      config: { request: { url: `https://127.0.0.1:${tlsPort}/`, timeout: 2 }, assertions: [STATUS_200] },
      options: { accept_self_signed: accept },
    });
  const strict = await runCheck(spec(false), ALLOW);
  assert.equal(strict.failure_code, "SSL");
  const relaxed = await runCheck(spec(true), ALLOW);
  assert.equal(relaxed.passed, true, String(relaxed.error));
  assert.ok((relaxed.cert_expires_at ?? 0) > Date.now() + 29 * 86_400_000);
});

test("redirects: a redirect to another origin carries none of the test's headers; the same origin keeps them", async () => {
  const request = { headers: { Authorization: "Bearer secret", "X-Api-Key": "k-123", "User-Agent": "custom-agent" } };
  const contains = (needle: string) => ({ type: "body", operator: "contains", target: needle });
  const lacks = (needle: string) => ({ type: "body", operator: "doesNotContain", target: needle });
  const cross = await runCheck(
    httpTest(
      "/to-other",
      [STATUS_200, lacks("secret"), lacks("k-123"), lacks("x-api-key"), lacks("custom-agent"), contains("DataCat-Synthetics")],
      { follow_redirects: true },
      request,
    ),
    ALLOW,
  );
  assert.equal(cross.passed, true, String(cross.error));
  const same = await runCheck(
    httpTest("/to-same", [STATUS_200, contains("Bearer secret"), contains("k-123"), contains("custom-agent")], { follow_redirects: true }, request),
    ALLOW,
  );
  assert.equal(same.passed, true, String(same.error));
});

// Resolves every name to 127.0.0.1, so the connect-time guard is tested without depending on real DNS.
const toLoopback: ResolveAll = (_host, _options, callback) => callback(null, [{ address: "127.0.0.1", family: 4 }]);

test("DNS guard (http): a hostname that resolves to a private address is refused at connect time", async () => {
  const port = new URL(base).port;
  const spec = normalizeTest({ name: "t", config: { request: { url: `http://svc.example.test:${port}/ok` }, assertions: [STATUS_200] } });
  const refused = await runCheck(spec, { allowPrivate: false, resolveAll: toLoopback });
  assert.equal(refused.failure_code, "BLOCKED");
  assert.equal(refused.error, "Error: refused: svc.example.test resolves to a private or local address");
  const allowed = await runCheck(spec, { allowPrivate: false, refuse: () => false, resolveAll: toLoopback });
  assert.equal(allowed.passed, true, "the injected resolution is the one used to connect");
});

test(
  "DNS guard (tls): an SSL test's hostname that resolves to a private address is refused at connect time",
  { skip: !hasOpenssl() && "openssl not found" },
  async () => {
    const spec = normalizeTest({
      name: "t",
      subtype: "ssl",
      config: { request: { host: "svc.example.test", port: tlsPort, timeout: 2 }, assertions: [{ type: "certificate", operator: "isInMoreThan", target: 1 }] },
      options: { accept_self_signed: true },
    });
    const refused = await runCheck(spec, { allowPrivate: false, resolveAll: toLoopback });
    assert.equal(refused.failure_code, "BLOCKED");
    assert.match(String(refused.error), /svc\.example\.test resolves to a private or local address/);
    const allowed = await runCheck(spec, { allowPrivate: false, refuse: () => false, resolveAll: toLoopback });
    assert.equal(allowed.passed, true, String(allowed.error));
  },
);

function hasOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
