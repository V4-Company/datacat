# Self-hosting DataCat

DataCat requires PostgreSQL 14+ and a single Node.js process. The production process
serves the API, built UI, `/install.sh`, `/downloads`, and telemetry intake. No hosted
account or external service is needed.

## 1. Clean Ubuntu host

Start with Ubuntu 24.04, at least 2 CPU cores and 4 GB RAM for a small installation.
Capacity depends on ingestion volume, retention and query workload; monitor disk
usage and size PostgreSQL accordingly.

```sh
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg git openssl postgresql postgresql-contrib python3-venv
# Install current Node 22 LTS from the official NodeSource repository.
curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource-setup.sh
# Review this script before running it.
sudo -E bash /tmp/nodesource-setup.sh
sudo apt-get install -y nodejs
sudo corepack enable
corepack prepare pnpm@10.11.0 --activate
node --version
pnpm --version
git clone <your-fork-or-upstream-url> datacat
cd datacat
```

Use Node 22.15+ (or Node 24) for the current stack and SDK. Building the agent requires
Go 1.26.11+ (https://go.dev/doc/install).

### Option A: Docker Compose

Install Docker Engine and the Compose plugin using
https://docs.docker.com/engine/install/ubuntu/ (not the obsolete `docker-compose` v1).
The host Node/PostgreSQL installation above is unnecessary when using containers.

```sh
cp .env.example .env
sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 24)/" .env
sed -i "s/^SESSION_SECRET=.*/SESSION_SECRET=$(openssl rand -hex 32)/" .env
chmod 600 .env
mkdir -p downloads
# Edit PUBLIC_URL in .env if using a domain or a remote host.
docker compose up -d --build
docker compose ps
```

Compose stores PostgreSQL data in `postgres-data`, waits for database readiness, and
binds DataCat to `127.0.0.1:3000` by default. Use a reverse proxy for HTTPS. Only set
`BIND_ADDRESS=0.0.0.0` if you have appropriate firewall rules. Never expose PostgreSQL.
`docker compose down` preserves data; **`down -v` destroys data**.

After setup, create an API key in the UI and add it as `DATACAT_AGENT_API_KEY` in `.env`.
The optional container agent measures its container, not the full host:

```sh
docker compose --profile agent up -d --build
```

For full host visibility, install the host agent in section 4 instead.

### Choosing telemetry storage

DataCat keeps users, organizations, API keys, monitors and dashboards in PostgreSQL either way.
Spans, logs and metrics go to the storage you choose with `DATACAT_STORAGE`:

| | `postgres` (default) | `clickhouse` |
| --- | --- | --- |
| What you run | PostgreSQL only | PostgreSQL + ClickHouse |
| Best for | Small and medium installs; fewest moving parts | Large data volumes and long time ranges |
| Disk for 102M spans (measured) | 63.7 GB | 4.6 GB |
| 7-day aggregations on 102M spans | seconds to minutes; some 7-day pages run out of memory | 9–20× faster |
| Narrow lookups (one service's errors) | fastest (milliseconds) | slower (hundreds of ms) |
| Under overload | slows down, keeps all data | stays fast, may reset a few connections |
| Retention | hourly deletes of expired rows | table TTLs (drops whole days) |
| Replication | standard PostgreSQL replication | ClickHouse replicas with Keeper |


To use ClickHouse with Compose:

```sh
sed -i "s/^DATACAT_STORAGE=.*/DATACAT_STORAGE=clickhouse/" .env
sed -i "s/^CLICKHOUSE_PASSWORD=.*/CLICKHOUSE_PASSWORD=$(openssl rand -hex 24)/" .env
docker compose --profile clickhouse up -d --build
```

From source, run ClickHouse 24.8 or newer yourself and set `DATACAT_STORAGE=clickhouse`
and `DATACAT_CLICKHOUSE_URL` (plus user and password if set). DataCat creates its tables
on startup. Choose before you send data: switching storage on an existing install starts
with empty telemetry and does not move data that is already stored.

### Option B: from source

Create a non-superuser PostgreSQL owner and database. `createuser --pwprompt` asks for
a password without echoing it; choose your own strong password.

```sh
sudo -u postgres createuser --pwprompt datacat
sudo -u postgres createdb --owner=datacat datacat
pnpm install --frozen-lockfile
BASE_PATH=/ pnpm run build:selfhost
cp .env.example .env
chmod 600 .env
```

Edit `.env`: set `DATABASE_URL` using your database password (URL-encode special
characters), `PUBLIC_URL=http://localhost:3000` for initial local testing, and set
`SESSION_SECRET` to at least 32 random characters. This writes a random secret directly:

```sh
sed -i "s/^SESSION_SECRET=.*/SESSION_SECRET=$(openssl rand -hex 32)/" .env
set -a
. ./.env
set +a
NODE_ENV=production pnpm start
```

Do not run as root. The schema is automatically created/upgraded, inside a transaction
with an advisory lock, **before** the listener opens. The DB user needs CREATE/ALTER
permissions on its own schema. Failed migrations abort startup rather than serving a
half-initialized app. `datacat_migrations` records applied versions. Existing databases
receive the nullable password hash column without deleting telemetry. Back up before
every upgrade; do not use development `drizzle-kit push --force` in production.

### Optional systemd service

Create a dedicated `datacat` OS user, put the checkout at `/srv/datacat`, and store the
required environment variables in `/etc/datacat/server.env` owned by root, mode 0600.
Use an absolute path to the installed Node executable. Example
`/etc/systemd/system/datacat.service`:

```ini
[Unit]
Description=DataCat observability server
After=network-online.target postgresql.service
Wants=network-online.target
[Service]
User=datacat
Group=datacat
WorkingDirectory=/srv/datacat
Environment=NODE_ENV=production
EnvironmentFile=/etc/datacat/server.env
ExecStart=/usr/bin/node --enable-source-maps /srv/datacat/artifacts/api-server/dist/index.mjs
Restart=on-failure
NoNewPrivileges=true
PrivateTmp=true
[Install]
WantedBy=multi-user.target
```

Then `sudo systemctl daemon-reload && sudo systemctl enable --now datacat`.
Use `curl -fsS http://localhost:3000/api/healthz` as a readiness check.

## 2. Configuration reference

All server configuration lives in environment variables. The server does not
automatically load `.env`; Compose does, and source users can source it as above or
use systemd `EnvironmentFile`.

| Variable | Default / purpose |
| --- | --- |
| `DATABASE_URL` | **Required.** PostgreSQL connection URL. |
| `PORT` | `3000`, HTTP listener. In Compose this controls the published host port; the container listens on 3000. |
| `PUBLIC_URL` | Canonical external origin, e.g. `https://observe.example.com`. Used for invite links, installer and in-app documentation. **Required when `NODE_ENV=production`**; in development it falls back to the request origin. No path prefix. |
| `SESSION_SECRET` | **Required in production**, at least 32 random characters. Signs session cookies. Changing it signs browser sessions out. |
| `DATACAT_RETENTION_DAYS` | `15`, positive telemetry retention window. Legacy `RETENTION_DAYS` is accepted with lower priority. With PostgreSQL, cleanup runs hourly; with ClickHouse it is a table TTL. Synthetic test results (always in PostgreSQL) are pruned hourly with either storage. |
| `DATACAT_STORAGE` | `postgres`. Telemetry storage: `postgres` or `clickhouse` (see "Choosing telemetry storage"). App data always stays in PostgreSQL. |
| `DATACAT_CLICKHOUSE_URL` | `http://127.0.0.1:8123`. ClickHouse HTTP endpoint, used when `DATACAT_STORAGE=clickhouse`. |
| `DATACAT_CLICKHOUSE_DB` / `DATACAT_CLICKHOUSE_USER` / `DATACAT_CLICKHOUSE_PASSWORD` | `datacat` / `default` / empty. ClickHouse database (created on startup) and credentials. |
| `DATACAT_CLICKHOUSE_CLUSTER` | Empty. Optional ClickHouse cluster name: tables are created as replicated tables `ON CLUSTER` (needs ClickHouse Keeper). |
| `DATACAT_BACKGROUND_JOBS` | `true`. Set `false` on extra API processes that share one database so monitors are evaluated, synthetic tests run and notifications sent by exactly one process. |
| `DATACAT_MAX_BODY_MB` | `16`. Maximum intake request body (compressed); larger requests get 413. |
| `DATACAT_MAX_DECOMPRESSED_MB` | `64`. Maximum decompressed intake payload (protects against gzip/zstd bombs); 413 when exceeded. |
| `DATACAT_MAX_ATTRIBUTE_CHARS` / `DATACAT_MAX_LOG_MESSAGE_CHARS` | `25000` / `262144`. Longer span/log attribute values and log messages are truncated before storage (records keep at most 500 attributes). |
| `DATACAT_REDACTION` | `on`. Masks card numbers, bearer tokens, secret key/value pairs, AWS keys, JWTs, private keys and secret-named attributes in logs and spans before storage; `off` disables. See `bench/security/README.md`. |
| `DATACAT_REDACT_EMAILS` / `DATACAT_REDACT_PATTERNS` / `DATACAT_REDACT_KEYS` | `false` / empty / empty. Also mask emails; extra regexes separated by `;;`; extra attribute names to mask (comma-separated). |
| `DATACAT_SETUP_TOKEN` | Empty. Token required to complete first-run setup. When empty, a random token is generated and printed in the log at startup. |
| `DATACAT_CUMULATIVE_STREAMS_MAX` | `500000` (minimum 1000). How many cumulative OTLP metric streams are remembered for delta conversion; the oldest are forgotten past this. |
| `DATACAT_TRUST_PROXY` | Unset (trust no proxy). Set to the number of reverse proxies in front of DataCat (usually `1`), or an Express trust-proxy value, so client addresses and HTTPS are read from `X-Forwarded-*`. Leave unset when DataCat is reached directly. |
| `DATACAT_KEEPALIVE_TIMEOUT_SECONDS` / `DATACAT_HEADERS_TIMEOUT_SECONDS` | `65` / `66`. How long idle keep-alive connections stay open, and the limit for receiving request headers. Keep the keep-alive timeout above the idle timeout of the load balancer in front of DataCat (60s on AWS ALB), otherwise it can reuse a connection DataCat already closed and answer 502. |
| `DATACAT_OIDC_CLIENT_ID` / `DATACAT_OIDC_CLIENT_SECRET` | Empty (single sign-on off). OAuth client of your OpenID Connect provider; setting both enables "Continue with …" on the login page. See "Single sign-on (OIDC / Google)". |
| `DATACAT_OIDC_ALLOWED_DOMAINS` | Empty. **Required when single sign-on is enabled**; the server refuses to start without it. Comma-separated email domains allowed to sign in, e.g. `example.com,example.org`. Matched exactly (subdomains are not included). |
| `DATACAT_OIDC_REQUIRE_HOSTED_DOMAIN` | `true` when the issuer is Google, `false` otherwise. Refuse ID tokens without a hosted-domain (`hd`) claim, i.e. Google accounts that are not Google Workspace accounts. Accepts `true`, `false`, `1` or `0`; anything else stops startup. |
| `DATACAT_OIDC_ISSUER` | `https://accounts.google.com`. Issuer URL of the provider; its `/.well-known/openid-configuration` is used. Must be `https://` (`http://localhost` is accepted for testing). |
| `DATACAT_OIDC_DEFAULT_ROLE` | `member`. Role of accounts created by single sign-on: `member` or `admin`. |
| `DATACAT_OIDC_LABEL` | `Google`. Provider name on the login button ("Continue with Google"). |
| `DATACAT_OIDC_ORG_ID` | Empty. Organization new single sign-on users join. Defaults to the organization created at first-run setup; required if the database has more than one organization. |
| `DATACAT_ALLOW_PRIVATE_WEBHOOKS` | `false`. Webhook and Slack channels may not target loopback, private, link-local or metadata addresses, and redirects are not followed. Set `true` for receivers on your own network. |
| `DATACAT_SYNTHETICS_ALLOW_PRIVATE` | `false`. Synthetic tests may not target loopback, private, link-local or metadata addresses (literals, every address a name resolves to, and each redirect hop), nor `localhost`, `*.local` or `*.internal`. Set `true` to check services on your own network. Independent of `DATACAT_ALLOW_PRIVATE_WEBHOOKS`. |
| `DATACAT_CLICKHOUSE_ASYNC_INSERT` | `1`. ClickHouse async inserts; each request still waits for the insert to be acknowledged. |
| `DATACAT_STATS_FLUSH_MS` | `10000`. How often APM rollups are written (PostgreSQL storage). |
| `NODE_ENV` | Set to `production`; development enables pretty logging. |
| `LOG_LEVEL` | `info`. |
| `DATACAT_UI_DIR` | Absolute built UI directory; defaults to `artifacts/web/dist` relative to the API bundle. |
| `DATACAT_DOWNLOADS_DIR` | Absolute release asset directory; defaults to `artifacts/api-server/downloads`. Compose uses `/app/downloads`. |
| `DATACAT_DOWNLOAD_URL` | Optional base URL containing agent binaries and `SHA256SUMS`; defaults to `${PUBLIC_URL}/downloads`. Can also be set when running the installer. |
| `API_PROXY` | UI development only: API origin for Vite's `/api` proxy. |
| `BASE_PATH` | UI build base, `/` for supported single-origin deployments. |

Compose-only settings: `POSTGRES_PASSWORD` (required), `CLICKHOUSE_PASSWORD` (with the `clickhouse` profile), `BIND_ADDRESS` (127.0.0.1),
`DATACAT_AGENT_API_KEY` (optional agent profile).

There are **no required webhook/SMTP environment variables**. Configure webhook and
Slack incoming-webhook channels per organization in the UI. Email delivery is not
implemented; monitor mentions without a configured channel are recorded in-app.
Webhook destination URLs and optional headers are sensitive database contents.

## 3. Create the administrator and invite members

1. Visit `PUBLIC_URL`. With zero users, DataCat shows **Create your admin account +
   organization**. Enter the organization, email, and a password of 12–256 characters.
   Setup also asks for the **setup token**: `DATACAT_SETUP_TOKEN` if you set it, otherwise a random
   token the server prints in its log at startup (`docker compose logs datacat | grep "setup token"`).
2. The first account is an administrator; setup is locked thereafter.
3. Under **Organization Settings → API Keys**, create a key for agents and SDKs. Only admins can
   create, view or revoke keys and notification channels. Application keys are shown once, when created.
4. Under **Users**, invite an email and copy its link. Share it using a private channel.
   Opening the link lets a new member set their password. Links expire in 30 days and
   are consumed once; they are not permanent bearer-login URLs.
5. Members log in with email/password at `/login`, or with single sign-on when it is configured
   (see "Single sign-on (OIDC / Google)"). Sign out using the account menu.

Passwords use randomly salted scrypt, never plaintext. Opaque sessions live in
PostgreSQL, expire in seven days, and use HTTP-only SameSite=Lax cookies. HTTPS
`PUBLIC_URL` enables Secure cookies; explicit HTTP URLs support local deployments.
Local login is throttled per IP (set `DATACAT_TRUST_PROXY` behind a reverse proxy so the
real client address is used). Cookie-authenticated changes must come from DataCat's own origin.
There is currently no email/password-reset service; keep administrator credentials
safe and follow your organization's controlled account recovery procedures.

### Single sign-on (OIDC / Google)

Members can also sign in with Google, or any OpenID Connect provider, instead of a password.
Only addresses in `DATACAT_OIDC_ALLOWED_DOMAINS` whose email the provider reports as verified
are accepted. With Google, the account must also be a Google Workspace account whose domain
(`hd`) is in that list: anyone can create a personal Google account with an address at your
domain, and Google reports that address as verified. Set `DATACAT_OIDC_REQUIRE_HOSTED_DOMAIN=false`
only if you also need to admit personal Google accounts. Other providers do not send `hd`, so it is
not required for them unless you set it to `true`.
The first sign-in of an unknown address creates an account in the organization with
`DATACAT_OIDC_DEFAULT_ROLE`; an existing account with the same email (for example one created
by an invite) is signed in. First-run setup still uses a password and the setup token, so create
the administrator first.

For Google:

1. In the Google Cloud console, open **APIs & Services → OAuth consent screen**. For a Google
   Workspace organization choose **Internal**, so only your Workspace accounts can use the app.
2. Under **Credentials**, create an **OAuth client ID** of type **Web application** with the
   authorized redirect URI `<PUBLIC_URL>/api/auth/oidc/callback`, e.g.
   `https://observe.example.com/api/auth/oidc/callback`.
3. Set `DATACAT_OIDC_CLIENT_ID`, `DATACAT_OIDC_CLIENT_SECRET` and `DATACAT_OIDC_ALLOWED_DOMAINS`
   (e.g. `example.com`), and restart DataCat. The login page then shows **Continue with Google**.

For another provider, also set `DATACAT_OIDC_ISSUER` (e.g. `https://login.example.com/realms/main`)
and `DATACAT_OIDC_LABEL`, and register the same redirect URI. DataCat uses the authorization code
flow with PKCE and verifies RS256-signed ID tokens; the provider must return the `email` and
`email_verified` claims. Set `PUBLIC_URL` (and `DATACAT_TRUST_PROXY` behind a proxy) so the
redirect URI matches exactly. Sign-in failures are explained on the login page and logged on the
server. Accounts created this way have no password, so they cannot use password login. To remove
someone's access, disable them at the provider: while their domain is allowed, signing in again
recreates a deleted account.

### HTTPS

Terminate TLS with Caddy/nginx/your load balancer and proxy to `127.0.0.1:3000`.
Set `PUBLIC_URL=https://observe.example.com` and forward the original scheme and host.
The API trusts proxy headers, so restrict direct network access to trusted proxies.
Example Caddyfile:

```caddyfile
observe.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

### MCP server for AI assistants

DataCat serves a read-only [Model Context Protocol](https://modelcontextprotocol.io) endpoint at
`<PUBLIC_URL>/api/mcp` (Streamable HTTP transport, stateless, JSON responses), so assistants such as
Claude Code can query your telemetry. Cookie sessions are refused, and requests with an `Origin`
header other than `PUBLIC_URL` are rejected.

**Personal MCP tokens (any signed-in user).** Open `/account/mcp` in DataCat, create a token and copy
it: it is shown only once. Each user can have up to 10 active tokens and revoke them on the same
page. Then add DataCat to Claude Code:

```sh
claude mcp add --transport http datacat https://observe.example.com/api/mcp \
  --header "Authorization: Bearer <token>"
```

A token acts for its creator's organization and stops working when it is revoked, or when its
creator's account is deleted or leaves the organization. Admins see every member's MCP tokens (name,
owner and last use, never the value) in the organization's key list returned by `GET /api/ui/org`,
and can revoke any of them with `DELETE /api/ui/org/keys/<id>`.

**API key + application key.** Scripts and shared setups can still use a key pair, which an admin
creates under **Organization Settings → API Keys**:

```sh
claude mcp add --transport http datacat https://observe.example.com/api/mcp \
  --header "DD-API-KEY: <api key>" --header "DD-APPLICATION-KEY: <application key>"
```

Tools: `list_services`, `get_service`, `search_spans`, `get_trace`, `query_metrics`, `search_metrics`,
`get_metric_tags`, `search_logs`, `aggregate_logs`, `list_monitors`, `list_synthetics`, `list_dashboards` and `get_dashboard`.
They only read, with either credential: each tool calls DataCat's own HTTP API over loopback with an
internal credential (a random secret made at startup and held in memory) for the caller's
organization, and the API accepts that credential for reads only. An admin's key pair therefore gets
no write access through MCP. Results are compact and capped (at most 200 logs or spans per call, about
40 KB of text). Time ranges accept `now-15m`, `now-1h`, `now-7d`, ISO 8601 or epoch milliseconds;
queries use Datadog syntax. Telemetry can contain personal data, and whatever a tool returns is sent to
the assistant's model provider; use a dedicated token or application key and revoke it when no longer
needed.

### Synthetic tests (HTTP and SSL checks)

DataCat runs API checks on a schedule and alerts through a monitor, with the same API and alerting
semantics as Datadog's synthetic API tests, so existing tests can be imported (see below).

- **HTTP** (`subtype: "http"`): any method, URL, headers and body; timeout 1–60 s (default 30).
  Redirects are followed only with `options.follow_redirects` (up to 10, each hop checked again; a
  redirect to another origin carries none of the test's headers). At most 64 KB of the body is
  read for body assertions and bodies are never stored. For `https` URLs the certificate expiry is
  recorded; an untrusted or self-signed certificate fails the check unless `options.accept_self_signed`.
- **SSL** (`subtype: "ssl"`): TLS handshake with `host` and `port` (default 443, SNI set), checks that
  the chain is trusted (unless `accept_self_signed`) and records the certificate expiry.
- **Assertions**: `statusCode` (`is`, `isNot`, `lessThan`, `moreThan`), `responseTime` in ms
  (`lessThan`, `moreThan`; also on SSL tests), `body` and `header` with `property` (`is`, `isNot`,
  `contains`, `doesNotContain`, `matches`, `doesNotMatch`; regular expressions up to 500 characters,
  without nested quantifiers or back-references), `certificate` (`isInMoreThan` N days, SSL tests). A run
  passes when the request succeeds and every assertion holds. Regular expressions run in a separate worker
  thread with a 200 ms limit; one that takes longer fails its assertion (`… matches /…/ timed out`), and each one
  counts 1 s towards the run's time budget.
- **Schedule**: `options.tick_every` 60–604800 s (default 300); `options.retry` `{count: 0–3, interval:
  ms up to 60000}` retries a failed run before it counts as failed. One run (every attempt's timeout plus
  the retry waits, plus 1 s per regular expression assertion and attempt) may take at most 300 s. At most 3 checks of one organization run at the same time, across
  all server processes, and organizations take turns, so one organization's slow targets cannot hold up the
  others. `locations` is stored but every check runs from the DataCat server; `min_location_failed` and other
  location options are ignored.
- **Header values and URL query values** can hold credentials: only admins see them. Members, key pairs and
  MCP see `…` instead of each value (header and parameter names are kept, e.g. `https://api.example.com/health?api_key=…`).
  A `PUT` that sends `…` back keeps the stored value: for the URL, when it is exactly the hidden form of the stored
  URL; for a header, only while the URL's origin (scheme, host and port) is unchanged. Changing the origin requires
  re-entering hidden header values, so a stored credential is never sent to another server.
- Each organization can have up to 500 tests. Results are kept for `DATACAT_RETENTION_DAYS`.

**Checks run from the DataCat server itself.** If DataCat, its database or its network is down, checks
stop too, and nothing alerts about it. Keep an independent heartbeat (an external uptime check of
`<PUBLIC_URL>/api/healthz`, or a dead man's switch) for DataCat itself.

API (Datadog-compatible; a member's session or an API key + application key pair):

```sh
H=(-H "DD-API-KEY: $API_KEY" -H "DD-APPLICATION-KEY: $APP_KEY" -H "content-type: application/json")
curl "${H[@]}" -X POST https://observe.example.com/api/v1/synthetics/tests/api --data '{
  "name": "checkout health", "type": "api", "subtype": "http",
  "config": {"request": {"method": "GET", "url": "https://checkout.example.com/health", "timeout": 30},
             "assertions": [{"type": "statusCode", "operator": "is", "target": 200},
                            {"type": "responseTime", "operator": "lessThan", "target": 5000}]},
  "options": {"tick_every": 300, "min_failure_duration": 300, "retry": {"count": 1, "interval": 30000},
              "monitor_name": "[checkout] API down", "monitor_priority": 1,
              "monitor_options": {"renotify_interval": 30, "renotify_occurrences": 4}},
  "message": "{{#is_alert}}{{{synthetics.attributes.result.failure.message}}} @webhook-oncall{{/is_alert}}",
  "tags": ["service:checkout"]}'
```

| Request | Purpose |
| --- | --- |
| `GET /api/v1/synthetics/tests` | All tests with `overall_state`, `last_result` and `uptime_24h` (add `from`/`to` for an `uptime` object over another range). |
| `POST /api/v1/synthetics/tests/api` | Create (returns the test, with its `public_id` and `monitor_id`). |
| `GET /api/v1/synthetics/tests/<public_id>` (or `/tests/api/<public_id>`) | One test. |
| `PUT /api/v1/synthetics/tests/api/<public_id>` | Full update (send the whole definition). |
| `PUT /api/v1/synthetics/tests/<public_id>/status` | `{"new_status": "live" \| "paused"}`. |
| `POST /api/v1/synthetics/tests/trigger` | `{"tests": [{"public_id": "…"}]}` (up to 3): run now, one attempt without retries. The result is stored with `source: "manual"` and returned, but does not change the monitor (as in Datadog). Answers 429 when the organization already has 3 checks running or the test is running. |
| `GET /api/v1/synthetics/tests/<public_id>/results` | Results newest first, each with `source` (`scheduled` or `manual`); `from_ts`/`to_ts` (ms) and `limit` (default 100, max 1000). |
| `POST /api/v1/synthetics/tests/delete` | `{"public_ids": ["…"]}`: delete tests, their results and their monitors. |

**Monitor.** Creating a test creates its monitor (type `synthetics alert`, query
`synthetics("<public_id>") > 0`) with the test's message and tags, `options.monitor_name` (or the test
name), `monitor_priority` and `monitor_options.renotify_interval` / `renotify_occurrences`; updates keep it
in sync and deleting the test deletes it. Only scheduled runs count. The monitor alerts when the test has been
failing (every run since the last passed one) for at least `options.min_failure_duration` seconds (0: on the
first failed run after retries) and recovers on the next passed run. A paused test is OK, so pausing an alerting
test sends a recovery; after resuming, failures from before the pause no longer count. When no run has finished
for `max(3 intervals, 1 interval + the longest possible run)`, the monitor reports No Data only if you enable
`notify_no_data` on it (otherwise it keeps its state). Messages can use
`{{synthetics.attributes.result.failure.message}}` (e.g. `Assertion failed: status code is 200, got 503`,
`Error: connect ETIMEDOUT host:443`, `Certificate expires in 10 days (expected more than 14)`),
`…result.failure.code` (`ASSERTION_FAILED`, `TIMEOUT`, `DNS`, `CONNREFUSED`, `CONNRESET`, `SSL`, `BLOCKED`,
`TOO_MANY_REDIRECTS`, `ERROR`), `synthetics.attributes.test.name` / `.public_id` and the test's tags
(`{{service.name}}`). In all monitor messages, `{{{var}}}` works like `{{var}}`, `{{#is_renotify}}` is
true on renotifications (when `is_alert` or `is_warning` is also true, as in Datadog, so the first alert
text is usually wrapped in `{{^is_renotify}}`), sections can be nested,
`{{#is_match "env.name" "prod" "staging"}}…{{/is_match}}` (the tag value contains one of the values) and
`{{#is_exact_match …}}` (equals one) work, also negated with `^`, and helpers DataCat does not implement
(`{{local_time …}}`, `{{eval …}}`) render as nothing.

**Import from Datadog.** `scripts/import-datadog-synthetics.mjs` (Node 22, no dependencies) copies
Datadog API tests with subtype `http` or `ssl`. It prints the plan by default; `--apply` writes. Tests
are matched by the tag `datadog_test_id:<id>`, so running it again updates them, and imported tests are
also tagged `source:datadog-migration`. `--name-suffix` (default `" [datacat]"`) is appended to each
monitor name; `--status paused` imports everything paused (e.g. to compare before switching Datadog off);
`--only id1,id2` limits the run. Browser and multistep tests, other subtypes, unsupported assertions and
tests using Datadog variables (`{{ VAR }}`) are listed as skipped. Create the notification channels the
messages mention (`@webhook-…`) in DataCat first.

```sh
DD_API_KEY=… DD_APP_KEY=… DD_SITE=datadoghq.com \
DATACAT_URL=https://observe.example.com DATACAT_API_KEY=… DATACAT_APP_KEY=… \
node scripts/import-datadog-synthetics.mjs            # plan
node scripts/import-datadog-synthetics.mjs --apply    # write
```

## 4. Release assets and host agent

Download the matching release assets and `SHA256SUMS` from your project's GitHub
release into `downloads/` (Compose) or `artifacts/api-server/downloads/` (source).
To build your own releases with Go 1.26.11+:

```sh
DESTDIR="$PWD/dist/downloads" bash agent/release.sh
# Includes linux/amd64, linux/arm64, darwin/arm64 and darwin/amd64.
mkdir -p artifacts/api-server/downloads
cp dist/downloads/* artifacts/api-server/downloads/
# For Compose instead:
mkdir -p downloads
cp dist/downloads/* downloads/
```

`TARGETS=linux/arm64` restricts builds; `DESTDIR` can be outside the repository.
The script runs unit tests and produces SHA-256 checksums. Tag workflow
`.github/workflows/release.yml` also packages the Node SDK and Python sdist/wheel.
Tags should correspond to the versions declared in the agent manifest and SDK metadata.

On the machine you want to observe, put an API key in the environment using a protected
secret store (do not put literal keys in shell history):

```sh
curl -fsSL https://observe.example.com/install.sh -o /tmp/datacat-install.sh
# Review /tmp/datacat-install.sh, then:
DATACAT_API_KEY="$YOUR_API_KEY" sh /tmp/datacat-install.sh
```

The installer detects OS/architecture, verifies the binary, installs under
`/opt/datacat-agent`, writes mode-0600 `/etc/datacat/datacat.yaml`, and starts a service
on systemd Linux. macOS uses the matching Darwin binary but requires manual startup (or
your own launchd service). Existing configuration is preserved.

Verification: the server computes the SHA-256 of each agent binary it hosts and writes it
into the installer, so the checksum does not come from the same download as the binary.
With `DATACAT_DOWNLOAD_URL` pointing elsewhere, the installer uses that source's
`SHA256SUMS` and refuses plain-HTTP downloads from another host unless you pin
`DATACAT_AGENT_SHA256`. Releases built by this project's workflow carry a signed build
attestation; with the GitHub CLI installed, `DATACAT_VERIFY_REPO=<owner>/<repo>` makes
the installer check it (`gh attestation verify`). Serve the installer over HTTPS.

Host metrics appear within a minute. Add log paths/services under `logs` in the YAML
and restart **only your own installed agent**. OTLP ports 4317/4318 and compatible
tracer/StatsD ports bind locally by default; never expose them to untrusted networks.
See [agent configuration](../agent/datacat.example.yaml).

## 5. Instrument a Node.js app

Node 22.15+ is required by the current library. SDKs need not be published to npm:

```sh
# On the DataCat build machine; put the resulting .tgz in the served downloads directory.
cd sdks/node
npm pack --pack-destination ../../artifacts/api-server/downloads
# In your application directory:
npm install https://observe.example.com/downloads/datacat-trace-0.1.0.tgz
DATACAT_SERVICE=checkout node -r @datacat/trace/init app.js
```

Initialize before importing frameworks and loggers. With a local agent, export goes
to `http://localhost:4318`. For agentless use:

```sh
DATACAT_SERVICE=checkout DATACAT_URL=https://observe.example.com \
  DATACAT_API_KEY="$YOUR_API_KEY" node -r @datacat/trace/init app.js
```

`DATACAT_URL` is the origin **without** `/otlp`. Structured Pino/Winston/Bunyan logs
ship with trace correlation; `console.log` is not automatically shipped. See the
[Node SDK guide](../sdks/node/README.md).

## 6. Instrument a Python app

Use Python 3.10+ and a virtual environment. Installing directly from source does not
require a public package registry release:

```sh
python3 -m venv .venv
. .venv/bin/activate
pip install '/path/to/datacat/sdks/python[instrumentation]'
DATACAT_SERVICE=checkout datacat-run python app.py
```

Or build a wheel (`pip install build && python -m build sdks/python`) and serve it
alongside the agent, then `pip install` that wheel URL. Install instrumentation
extras/framework dependencies appropriate for your app. For agentless use:

```sh
DATACAT_SERVICE=checkout DATACAT_URL=https://observe.example.com \
  DATACAT_API_KEY="$YOUR_API_KEY" datacat-run python app.py
```

Set your root logger to INFO to include INFO messages. See the
[Python SDK guide](../sdks/python/README.md). Confirm services in **APM**, records in
**Logs**, and metrics in **Metrics Explorer**.

## 7. Create a monitor with a webhook

1. In **Organization Settings → Notification Channels**, create a **webhook** named
   `oncall` with your HTTPS receiver URL. Optional headers support receiver credentials.
2. In **Monitors → New Monitor**, choose a metric query such as
   `avg(last_5m):avg:system.cpu.user{*} > 80` (CPU metrics are percentages; pick a metric
   your agent actually emits in Metrics Explorer). Set warning/critical thresholds.
3. Add `@webhook-oncall` to the message and save. Slack channels use `@slack-name`.
4. Trigger the condition in a test environment. The evaluator checks every 30 seconds,
   records events and sends JSON containing monitor/state/value/tags. Check notification
   history and Events for delivery failures.

## 8. Operations, backup and upgrades

- Back up with `pg_dump` and test `pg_restore` into a separate DB. Backups include
  session tokens, API keys, invite tokens and webhook credentials: encrypt them.
- Persist PostgreSQL and release downloads. Do not rebuild database state from logs.
- Before upgrades, back up; rebuild UI/API together, restart the DataCat service, and
  verify `/api/healthz`. Migrations are additive; do not assume binary downgrades are safe.
- Retention deletes metrics, logs and spans hourly; use PostgreSQL vacuum/monitoring and
  disk alerts. Events and configuration are not currently automatically expired.
- No cron or SMTP service is required.
- Never run test tooling against a production database. `scripts/e2e.sh` requires an
  empty, separately deployed test instance.
