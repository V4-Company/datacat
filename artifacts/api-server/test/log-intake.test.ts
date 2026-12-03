import { test } from "node:test";
import assert from "node:assert/strict";
import { toLog, levelFromMessage } from "../src/intake/routes";
import { addHostTags, rememberHostTags, type LogIn } from "../src/intake/store";

// What the Datadog agent sends for a container line: status comes from the stream (stderr → error, stdout → info).
const agentLog = (message: string, status: "info" | "error") => ({ message, status, hostname: "node-1", service: "svc", ddsource: "svc" });

test("logfmt level on a stderr line wins over the agent's stream status", () => {
  const l = toLog(agentLog('time="2026-11-30T16:40:14Z" level=info msg="Reconciliation completed" app-namespace=argocd application=foo', "error"));
  assert.equal(l.status, "info");
  assert.equal(toLog(agentLog('time="2026-11-30T16:40:14Z" level="warning" msg="x"', "error")).status, "warn");
  assert.equal(toLog(agentLog("ts=2026-11-30T16:40:14Z lvl=dbug msg=x", "error")).status, "error"); // unknown word: falls back
  assert.equal(toLog(agentLog("ts=2026-11-30T16:40:14Z lvl=debug msg=x", "error")).status, "debug");
  assert.equal(toLog(agentLog("severity=ERROR caller=main.go:12 msg=boom", "info")).status, "error");
});

test("Datadog agent log lines: the | LEVEL | segment sets the status", () => {
  const line = (lvl: string) =>
    `2026-11-30 16:17:06 UTC | CORE | ${lvl} | (comp/core/workloadmeta/impl/store.go:775 in startCandidates) | workloadmeta collector started`;
  assert.equal(toLog(agentLog(line("ERROR"), "info")).status, "error");
  assert.equal(toLog(agentLog(line("INFO"), "error")).status, "info");
  assert.equal(toLog(agentLog(line("WARN"), "info")).status, "warn");
  assert.equal(toLog(agentLog(line("DEBUG"), "error")).status, "debug");
  assert.equal(toLog(agentLog(line("ERROR").replace("| CORE |", "| CLUSTER |"), "info")).status, "error");
});

test("klog prefixes map I/W/E/F to info/warn/error/critical", () => {
  const line = (c: string) => `${c}1130 16:40:14.123456       1 controller.go:123] syncing`;
  assert.equal(toLog(agentLog(line("I"), "error")).status, "info");
  assert.equal(toLog(agentLog(line("W"), "error")).status, "warn");
  assert.equal(toLog(agentLog(line("E"), "info")).status, "error");
  assert.equal(toLog(agentLog(line("F"), "info")).status, "critical");
});

test("leading level words: [INFO], INFO, ERROR:, after an optional timestamp", () => {
  assert.equal(toLog(agentLog("[INFO] server started", "error")).status, "info");
  assert.equal(toLog(agentLog("[warn] slow query", "error")).status, "warn");
  assert.equal(toLog(agentLog("INFO server started", "error")).status, "info");
  assert.equal(toLog(agentLog("ERROR: connection refused", "info")).status, "error");
  assert.equal(toLog(agentLog("2026-11-30T16:40:14.123Z\tWARN\tpkg/x.go:1\tretrying", "error")).status, "warn");
  assert.equal(toLog(agentLog("2026/11/30 16:40:14 [error] 7#7: *1 upstream timed out", "info")).status, "error");
  assert.equal(toLog(agentLog("2026-11-30 16:40:14.123  INFO 1 --- [main] o.s.Application : Started", "error")).status, "info");
});

test("an unrecognized stderr line keeps the agent's status", () => {
  assert.equal(toLog(agentLog("panic: runtime error: index out of range", "error")).status, "error");
  assert.equal(toLog(agentLog("Error connecting to db", "error")).status, "error");
  assert.equal(toLog(agentLog("Information is power", "info")).status, "info");
  assert.equal(levelFromMessage("Information is power"), undefined);
  assert.equal(levelFromMessage("INFORMATION is power"), undefined);
  assert.equal(levelFromMessage(""), undefined);
});

test("only the start of the message is inspected", () => {
  assert.equal(levelFromMessage("x".repeat(300) + " level=info"), undefined);
  assert.equal(toLog(agentLog("x".repeat(300) + " level=info", "error")).status, "error");
  const t = Date.now();
  levelFromMessage("level=" + "a".repeat(100_000));
  levelFromMessage("2026-11-30 16:17:06 " + "| ".repeat(50_000));
  assert.ok(Date.now() - t < 50);
});

test("JSON logs: level and severity attributes keep precedence over the agent status and the message text", () => {
  assert.equal(toLog(agentLog(JSON.stringify({ level: "warn", msg: "ERROR: this is text" }), "error")).status, "warn");
  assert.equal(toLog(agentLog(JSON.stringify({ severity: "ERROR", message: "level=info" }), "info")).status, "error");
  // JSON without a level: the message text is not parsed, the agent status applies (as before).
  assert.equal(toLog(agentLog(JSON.stringify({ msg: "INFO hello" }), "error")).status, "error");
  // an explicit level field on the event itself is structured too
  assert.equal(toLog({ message: "ERROR: x", level: "info" }).status, "info");
});

test("pino numeric levels are unchanged", () => {
  const pino = (level: number) => toLog(agentLog(JSON.stringify({ level, time: 1, msg: "hi" }), "error")).status;
  assert.equal(pino(10), "debug");
  assert.equal(pino(20), "debug");
  assert.equal(pino(30), "info");
  assert.equal(pino(40), "warn");
  assert.equal(pino(50), "error");
  assert.equal(pino(60), "critical");
});

const forwarderLog = (logGroup: unknown, ddsource = "cloudwatch") => ({
  message: "LOG: statement: select 1",
  ddsource,
  service: "v4mos-redshift",
  aws: { awslogs: { logGroup, logStream: "v4-marketing-prd", owner: "560615486358" } },
});

test("Redshift log groups sent as cloudwatch by the forwarder get source redshift", () => {
  assert.equal(toLog(forwarderLog("/aws/redshift/cluster/v4-marketing-prd/useractivitylog")).source, "redshift");
  assert.equal(toLog(forwarderLog("/aws/redshift/cluster/x/connectionlog")).source, "redshift");
});

test("other log groups, other sources and odd log group values keep the resolved source", () => {
  assert.equal(toLog(forwarderLog("/aws/lambda/my-fn")).source, "cloudwatch");
  assert.equal(toLog(forwarderLog("/ecs/redshift-loader")).source, "cloudwatch");
  assert.equal(toLog(forwarderLog("/aws/redshift/cluster/x/useractivitylog", "rds")).source, "rds");
  assert.equal(toLog(forwarderLog(42)).source, "cloudwatch");
  assert.equal(toLog({ message: "plain", ddsource: "cloudwatch" }).source, "cloudwatch");
  assert.equal(toLog({ message: "plain", ddsource: "cloudwatch", aws: "/aws/redshift/" }).source, "cloudwatch");
});

test("JSON logs: the service written in the log wins over the agent's service", () => {
  const l = toLog({ message: JSON.stringify({ service: "rabbitmq-producer", msg: "published" }), service: "midaz-ledger", ddtags: "service:midaz-ledger" });
  assert.equal(l.service, "rabbitmq-producer");
  assert.equal(toLog({ message: JSON.stringify({ service: "worker", msg: "x" }) }, { service: "from-query" }).service, "worker");
});

test("the agent's service stays when the log is not JSON or its service is not a non-empty string", () => {
  assert.equal(toLog({ message: "service=rabbitmq-producer plain text", service: "midaz-ledger" }).service, "midaz-ledger");
  assert.equal(toLog({ message: JSON.stringify({ msg: "no service" }), service: "midaz-ledger" }).service, "midaz-ledger");
  assert.equal(toLog({ message: JSON.stringify({ service: "", msg: "x" }), service: "midaz-ledger" }).service, "midaz-ledger");
  assert.equal(toLog({ message: JSON.stringify({ service: { name: "x" }, msg: "x" }), service: "midaz-ledger" }).service, "midaz-ledger");
  assert.equal(toLog({ message: JSON.stringify({ service: 7, msg: "x" }), service: "midaz-ledger" }).service, "midaz-ledger");
});

const log = (host: string, tags: string[]): LogIn => ({ ts: 1, status: "info", service: "s", host, source: "", message: "m", tags, attributes: {} });

test("host tags are added to logs without overriding the log's own tag keys", async () => {
  rememberHostTags(7, "node-1", ["kube_cluster_name:v4-main-dev", "cluster_name:v4-main-dev", "env:dev", "kube_node_role:a", "kube_node_role:b"]);
  const logs = [log("node-1", ["env:prod", "kube_namespace:argocd"]), log("node-1", []), log("", ["env:x"])];
  await addHostTags(7, logs);
  assert.deepEqual(logs[0].tags, [
    "env:prod",
    "kube_namespace:argocd",
    "kube_cluster_name:v4-main-dev",
    "cluster_name:v4-main-dev",
    "kube_node_role:a",
    "kube_node_role:b",
  ]);
  assert.deepEqual(logs[1].tags, ["kube_cluster_name:v4-main-dev", "cluster_name:v4-main-dev", "env:dev", "kube_node_role:a", "kube_node_role:b"]);
  assert.deepEqual(logs[2].tags, ["env:x"]);
});

test("host tags are scoped to the organization", async () => {
  rememberHostTags(8, "node-2", ["env:dev"]);
  rememberHostTags(9, "node-2", []);
  const logs = [log("node-2", [])];
  await addHostTags(9, logs);
  assert.deepEqual(logs[0].tags, []);
});

test("a failed host tags lookup leaves the logs as they are", async () => {
  const logs = [log("never-seen-host", ["env:x"])];
  await addHostTags(10, logs); // cache miss → DATABASE_URL points nowhere in tests
  assert.deepEqual(logs[0].tags, ["env:x"]);
});
