#!/usr/bin/env bash
# End-to-end check (used by CI): first-run setup on an empty database, API and application keys, synthetic tests, then
# the benchmark kit's known-answer checks for metrics, logs and traces. Fails if any answer is wrong.
# The server must run with DATACAT_SYNTHETICS_ALLOW_PRIVATE=true so a synthetic test can check its own /api/healthz.
#   DATACAT_URL=http://localhost:3000 DATACAT_SETUP_TOKEN=<token> bash scripts/e2e.sh
set -euo pipefail
cd "$(dirname "$0")/.."
URL="${DATACAT_URL:-http://localhost:3000}"
EMAIL="${E2E_EMAIL:-ci@example.com}"
PASS="${E2E_PASSWORD:-$(openssl rand -hex 16)}"
LABEL="${LABEL:-e2e}"
J='content-type: application/json'
for _ in $(seq 1 60); do curl -fsS "$URL/api/healthz" > /dev/null 2>&1 && break; sleep 1; done
curl -fsS "$URL/api/healthz" > /dev/null
COOKIES=$(mktemp)
trap 'rm -f "$COOKIES"' EXIT
: "${DATACAT_SETUP_TOKEN:?set DATACAT_SETUP_TOKEN to the setup token of the server}"
curl -fsS -o /dev/null -H "$J" -X POST --data "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"orgName\":\"E2E\",\"setupToken\":\"$DATACAT_SETUP_TOKEN\"}" "$URL/api/auth/setup"
curl -fsS -o /dev/null -c "$COOKIES" -H "$J" -X POST --data "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}" "$URL/api/auth/login"
key() {
  curl -fsS -b "$COOKIES" -H "$J" -X POST --data "{\"name\":\"e2e-$1\",\"kind\":\"$1\"}" "$URL/api/ui/org/keys" \
    | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>process.stdout.write(JSON.parse(s).key))'
}
API_KEY=$(key api); APP_KEY=$(key app)

# Synthetic tests: an HTTP check of DataCat's own health endpoint (the server needs DATACAT_SYNTHETICS_ALLOW_PRIVATE=true
# to reach itself), its auto-managed monitor, pause and delete.
K=(-H "DD-API-KEY: $API_KEY" -H "DD-APPLICATION-KEY: $APP_KEY" -H "$J")
jget() { node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{const v=new Function("j","return "+process.argv[1])(JSON.parse(s));process.stdout.write(String(v))})' "$1"; }
code=$(curl -s -o /dev/null -w '%{http_code}' "$URL/api/v1/synthetics/tests")
[ "$code" = 401 ] || { echo "synthetics: unauthenticated list answered $code, expected 401" >&2; exit 1; }
TEST=$(curl -fsS "${K[@]}" -X POST "$URL/api/v1/synthetics/tests/api" --data "{\"name\":\"e2e health\",\"type\":\"api\",\"subtype\":\"http\",
  \"config\":{\"request\":{\"method\":\"GET\",\"url\":\"$URL/api/healthz\",\"timeout\":10},\"assertions\":[{\"type\":\"statusCode\",\"operator\":\"is\",\"target\":200},
  {\"type\":\"responseTime\",\"operator\":\"lessThan\",\"target\":5000},{\"type\":\"body\",\"operator\":\"contains\",\"target\":\"ok\"},{\"type\":\"body\",\"operator\":\"matches\",\"target\":\"st.tus\"}]},
  \"options\":{\"tick_every\":300,\"monitor_options\":{\"renotify_interval\":30}},\"message\":\"{{#is_alert}}down{{/is_alert}}\",\"tags\":[\"e2e:synthetics\"]}")
PID=$(echo "$TEST" | jget 'j.public_id'); MON=$(echo "$TEST" | jget 'j.monitor_id')
PASSED=$(curl -fsS "${K[@]}" -X POST "$URL/api/v1/synthetics/tests/trigger" --data "{\"tests\":[{\"public_id\":\"$PID\"}]}" | jget 'j.results[0].result.passed')
[ "$PASSED" = true ] || { echo "synthetics: triggered run did not pass" >&2; exit 1; }
[ "$(curl -fsS "${K[@]}" "$URL/api/v1/synthetics/tests/$PID/results" | jget 'j.results.length > 0')" = true ] || { echo "synthetics: no stored result" >&2; exit 1; }
[ "$(curl -fsS "${K[@]}" "$URL/api/v1/synthetics/tests/$PID/results" | jget 'j.results[0].source')" = manual ] || { echo "synthetics: triggered result is not manual" >&2; exit 1; }
# the monitor is evaluated when the test is created (triggered runs never change it)
for _ in $(seq 1 20); do
  STATE=$(curl -fsS "${K[@]}" "$URL/api/v1/monitor/$MON" | jget 'j.type + "/" + j.overall_state')
  [ "$STATE" = "synthetics alert/OK" ] && break; sleep 0.5
done
[ "$STATE" = "synthetics alert/OK" ] || { echo "synthetics: monitor is $STATE, expected synthetics alert/OK" >&2; exit 1; }
[ "$(curl -fsS "${K[@]}" -X PUT "$URL/api/v1/synthetics/tests/$PID/status" --data '{"new_status":"paused"}')" = true ] || { echo "synthetics: pause failed" >&2; exit 1; }
[ "$(curl -fsS "${K[@]}" "$URL/api/v1/synthetics/tests/$PID" | jget 'j.status')" = paused ] || { echo "synthetics: test is not paused" >&2; exit 1; }
curl -fsS -o /dev/null "${K[@]}" -X POST "$URL/api/v1/synthetics/tests/delete" --data "{\"public_ids\":[\"$PID\"]}"
code=$(curl -s -o /dev/null -w '%{http_code}' "${K[@]}" "$URL/api/v1/monitor/$MON")
[ "$code" = 404 ] || { echo "synthetics: monitor still exists after delete ($code)" >&2; exit 1; }
echo "e2e: synthetics ok"

export API_KEY APP_KEY TARGET="$URL" LABEL PROFILE="${PROFILE:-quick}"
cd bench/kit
./run-all.sh
node -e '
const fs = require("fs"); let bad = 0;
for (const f of ["metrics", "logs", "traces"]) {
  const p = `${process.argv[1]}/${f}.json`;
  const ok = fs.existsSync(p) && JSON.parse(fs.readFileSync(p, "utf8")).all_correct;
  if (!ok) { console.error(`${f}: missing result or wrong answers (see ${p})`); bad = 1; }
}
process.exit(bad);' "results/$LABEL"
echo "e2e: all answers correct"
