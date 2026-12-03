#!/usr/bin/env node
// Copies Datadog synthetic API tests (HTTP and SSL) into DataCat, with their alerting settings. Node 22+, no dependencies.
//
//   DD_API_KEY=… DD_APP_KEY=… [DD_SITE=datadoghq.com | DD_API_URL=https://api.datadoghq.eu] \
//   DATACAT_URL=https://observe.example.com DATACAT_API_KEY=… DATACAT_APP_KEY=… \
//   node scripts/import-datadog-synthetics.mjs [--apply] [--name-suffix " [datacat]"] [--status live|paused] [--only id1,id2]
//
// Without --apply (the default, same as --dry-run) it only prints the plan. Runs are idempotent: a DataCat test tagged
// datadog_test_id:<id> is updated instead of created again. Imported tests are tagged source:datadog-migration.
// --name-suffix (default " [datacat]") is appended to each monitor name, so alerts from both tools can be told apart.
// --status overrides the status of every imported test (default: keep Datadog's), e.g. paused to compare first.

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
function option(name, def) {
  const i = args.indexOf(name);
  if (i < 0) return def;
  if (i + 1 >= args.length) fail(`${name} needs a value`);
  return args[i + 1];
}
function fail(message) {
  console.error(`error: ${message}`);
  process.exit(2);
}
function env(name, def) {
  const v = process.env[name] ?? def;
  if (!v) fail(`set ${name}`);
  return v;
}

const apply = flag("--apply") && !flag("--dry-run");
const suffix = option("--name-suffix", " [datacat]");
const statusOverride = option("--status", "");
if (statusOverride && statusOverride !== "live" && statusOverride !== "paused") fail("--status must be live or paused");
const only = new Set(option("--only", "").split(",").filter(Boolean));

const ddBase = (process.env.DD_API_URL || `https://api.${env("DD_SITE", "datadoghq.com")}`).replace(/\/+$/, "");
const ddHeaders = { "DD-API-KEY": env("DD_API_KEY"), "DD-APPLICATION-KEY": env("DD_APP_KEY"), accept: "application/json" };
const dcBase = env("DATACAT_URL").replace(/\/+$/, "");
const dcHeaders = { "DD-API-KEY": env("DATACAT_API_KEY"), "DD-APPLICATION-KEY": env("DATACAT_APP_KEY"), accept: "application/json", "content-type": "application/json" };

async function request(base, headers, method, path, body) {
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) throw new Error(`${method} ${base}${path}: HTTP ${res.status} ${json?.errors?.join("; ") ?? text.slice(0, 300)}`);
  return json;
}
const datadog = (path) => request(ddBase, ddHeaders, "GET", path);
const datacat = (method, path, body) => request(dcBase, dcHeaders, method, path, body);

/** camelCase keys of the options tree to snake_case (tickEvery -> tick_every); values are left alone. */
function snakeKeys(v) {
  if (Array.isArray(v)) return v.map(snakeKeys);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), snakeKeys(x)]));
}

// What DataCat runs; anything else is reported and skipped (the DataCat API would refuse it).
const SUPPORTED = {
  http: { statusCode: ["is", "isNot", "lessThan", "moreThan"], responseTime: ["lessThan", "moreThan"], body: ["contains", "doesNotContain", "is", "isNot", "matches", "doesNotMatch"], header: ["is", "isNot", "contains", "doesNotContain", "matches", "doesNotMatch"] },
  ssl: { certificate: ["isInMoreThan"], responseTime: ["lessThan", "moreThan"] },
};

/** Why a Datadog test cannot be imported, or null. */
function unsupported(t) {
  if (t.type !== "api") return `type ${t.type} (only API tests)`;
  if (t.subtype !== "http" && t.subtype !== "ssl") return `subtype ${t.subtype} (only http and ssl)`;
  if (JSON.stringify(t.config ?? {}).includes("{{")) return "uses Datadog variables ({{ … }}), which DataCat does not support";
  for (const a of t.config?.assertions ?? []) {
    const ops = SUPPORTED[t.subtype][a.type];
    if (!ops || !ops.includes(a.operator)) return `assertion ${a.type} ${a.operator} is not supported`;
    if (a.target !== null && typeof a.target === "object") return `assertion ${a.type} with an object target is not supported`;
  }
  return null;
}

/** The DataCat create/update body for a Datadog test. */
function toDataCat(t) {
  const options = snakeKeys(t.options ?? {});
  const request = t.config?.request ?? {};
  const monitorName = options.monitor_name || t.name;
  const tags = [...new Set([...(t.tags ?? []).filter((x) => !x.startsWith("datadog_test_id:")), "source:datadog-migration", `datadog_test_id:${t.public_id}`])];
  return {
    name: t.name,
    type: "api",
    subtype: t.subtype,
    status: statusOverride || t.status || "live",
    config: {
      request:
        t.subtype === "ssl"
          ? { host: request.host, port: request.port, timeout: request.timeout }
          : { method: request.method, url: request.url, headers: request.headers ?? {}, body: request.body, timeout: request.timeout },
      assertions: (t.config?.assertions ?? []).map((a) => ({ type: a.type, operator: a.operator, target: a.target, ...(a.property ? { property: a.property } : {}) })),
    },
    options: {
      tick_every: options.tick_every,
      min_failure_duration: options.min_failure_duration,
      retry: options.retry,
      follow_redirects: options.follow_redirects,
      accept_self_signed: options.accept_self_signed,
      monitor_name: suffix && !monitorName.endsWith(suffix) ? `${monitorName}${suffix}` : monitorName,
      monitor_priority: options.monitor_priority,
      monitor_options: options.monitor_options,
    },
    locations: t.locations ?? [],
    message: t.message ?? "",
    tags,
  };
}

const existing = new Map();
for (const t of (await datacat("GET", "/api/v1/synthetics/tests")).tests ?? []) {
  const tag = (t.tags ?? []).find((x) => x.startsWith("datadog_test_id:"));
  if (tag) existing.set(tag.slice("datadog_test_id:".length), t.public_id);
}

const listed = (await datadog("/api/v1/synthetics/tests")).tests ?? [];
console.log(`${apply ? "Importing" : "Plan (dry run; add --apply to write)"}: ${listed.length} Datadog tests -> ${dcBase}\n`);
const counts = { create: 0, update: 0, skip: 0, failed: 0 };
for (const summary of listed) {
  if (only.size && !only.has(summary.public_id)) continue;
  const label = `${summary.public_id} "${summary.name}"`;
  const quickReason = summary.type !== "api" || (summary.subtype !== "http" && summary.subtype !== "ssl") ? unsupported(summary) : null;
  const full = quickReason ? summary : await datadog(`/api/v1/synthetics/tests/api/${summary.public_id}`);
  const reason = quickReason ?? unsupported(full);
  if (reason) {
    counts.skip++;
    console.log(`skip    ${label}: ${reason}`);
    continue;
  }
  const body = toDataCat(full);
  const target = existing.get(full.public_id);
  const action = target ? "update" : "create";
  console.log(`${action}  ${label} (${body.subtype}, every ${body.options.tick_every ?? 300}s, ${body.status}) -> monitor "${body.options.monitor_name}"${target ? ` [DataCat ${target}]` : ""}`);
  if (!apply) {
    counts[action]++;
    continue;
  }
  try {
    const saved = target ? await datacat("PUT", `/api/v1/synthetics/tests/api/${target}`, body) : await datacat("POST", "/api/v1/synthetics/tests/api", body);
    counts[action]++;
    console.log(`        ok: DataCat test ${saved.public_id}, monitor ${saved.monitor_id}`);
  } catch (e) {
    counts.failed++;
    console.log(`        FAILED: ${e.message}`);
  }
}
console.log(`\n${apply ? "Done" : "Would"}: ${counts.create} create, ${counts.update} update, ${counts.skip} skipped${apply ? `, ${counts.failed} failed` : ""}.`);
process.exit(counts.failed ? 1 : 0);
