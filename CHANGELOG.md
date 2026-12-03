# Changelog

## 0.1.0 (unreleased)

First public release.

- Optional single sign-on with Google or another OpenID Connect provider (`DATACAT_OIDC_*`): "Continue with Google"
  on the login page, restricted to the email domains in `DATACAT_OIDC_ALLOWED_DOMAINS`; new users are created in the
  organization with a default role. Password login, invites and API keys are unchanged.
- Read-only MCP server at `/api/mcp` (Streamable HTTP, stateless JSON) for AI assistants such as Claude Code: tools
  for APM services, spans and traces, metrics, logs, monitors and dashboards. API key + application key only; cookie
  sessions and foreign origins are refused, and outputs are capped. See "MCP server for AI assistants" in
  docs/SELF_HOSTING.md.
- Personal MCP tokens: any signed-in user (members included) creates read-only tokens for `/api/mcp` at
  `/account/mcp` and connects with `Authorization: Bearer <token>`, without an admin key pair. Up to 10 active tokens
  per user; a token stops working when revoked or when its creator leaves the organization, and admins can revoke any
  token in their organization. MCP tools now call the API with an internal read-only credential instead of the
  caller's keys, so MCP cannot write even with an admin's key pair.
- Synthetic API tests: scheduled HTTP checks (status code, response time, body and header assertions) and SSL
  certificate checks, run from the DataCat server with retries, SSRF protection
  (`DATACAT_SYNTHETICS_ALLOW_PRIVATE`), regular expressions in a time-limited worker thread and a per-organization
  limit of concurrent runs, with a Datadog-compatible `/api/v1/synthetics` API (request header values and URL query
  values visible to admins only; triggered runs do not change the monitor). Each test owns a
  `synthetics alert` monitor (Datadog's `min_failure_duration` semantics); results are kept in PostgreSQL for
  `DATACAT_RETENTION_DAYS` with either storage. `scripts/import-datadog-synthetics.mjs` imports Datadog HTTP and SSL
  tests (dry run by default). New MCP tool `list_synthetics`. See "Synthetic tests" in docs/SELF_HOSTING.md.
- Monitor messages: `{{#is_renotify}}` sections, triple-mustache `{{{var}}}`, nested sections, `{{#is_match}}` /
  `{{#is_exact_match}}` (also negated with `^`), and `renotify_occurrences` caps renotifications. **Behavior changes
  for existing monitors:** a message using `{{#is_match "tag" "value"}}…{{/is_match}}` now includes that text (and
  notifies the handles in it) only when the tag matches, where before the tags were printed literally and the text
  always included; helpers DataCat does not implement (`{{local_time …}}`, `{{eval …}}`, any other `{{…}}` that is not a
  plain variable or section) now render as nothing instead of being printed literally, and so do malformed section
  tags such as `{{#is_alert }}` with a trailing space (its text is still always included, as before); a section nested
  inside another one is now evaluated instead of being printed literally. Messages with plain `{{#is_alert}}`-style
  sections, `{{value}}`, tag variables and `@` handles render exactly as before.

- Server and web UI: metrics explorer, dashboards, logs with live tail, APM with trace waterfalls, infrastructure,
  monitors with webhook and Slack notifications, organizations, local accounts and invite links.
- Telemetry storage in PostgreSQL (default) or ClickHouse.
- Intake: OpenTelemetry (OTLP/HTTP), the Datadog Agent (tested with 7.56.2 and 7.85.4) and Datadog's open-source
  tracers.
- DataCat Agent (an OpenTelemetry Collector distribution) and the `@datacat/trace` (Node.js) and `datacat-trace`
  (Python) libraries.
