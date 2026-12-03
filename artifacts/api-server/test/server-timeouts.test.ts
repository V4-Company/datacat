import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { applyServerTimeouts } from "../src/lib/serverTimeouts";

test("keep-alive outlasts a 60s load balancer idle timeout by default", () => {
  const server = http.createServer();
  applyServerTimeouts(server, {});
  assert.equal(server.keepAliveTimeout, 65_000);
  assert.equal(server.headersTimeout, 66_000);
});

test("timeouts are read from the environment in seconds", () => {
  const server = http.createServer();
  applyServerTimeouts(server, { DATACAT_KEEPALIVE_TIMEOUT_SECONDS: "120", DATACAT_HEADERS_TIMEOUT_SECONDS: "121" });
  assert.equal(server.keepAliveTimeout, 120_000);
  assert.equal(server.headersTimeout, 121_000);
});

test("an invalid timeout stops startup", () => {
  const server = http.createServer();
  assert.throws(() => applyServerTimeouts(server, { DATACAT_KEEPALIVE_TIMEOUT_SECONDS: "abc" }), /DATACAT_KEEPALIVE_TIMEOUT_SECONDS/);
  assert.throws(() => applyServerTimeouts(server, { DATACAT_HEADERS_TIMEOUT_SECONDS: "0" }), /DATACAT_HEADERS_TIMEOUT_SECONDS/);
});

test("responses advertise the keep-alive timeout to the client", async () => {
  const server = http.createServer((_req, res) => res.end("ok"));
  applyServerTimeouts(server, {});
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const agent = new http.Agent({ keepAlive: true });
  const header = await new Promise<string | undefined>((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, agent }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.headers["keep-alive"]));
      })
      .on("error", reject);
  });
  agent.destroy();
  server.close();
  assert.equal(header, "timeout=65");
});
