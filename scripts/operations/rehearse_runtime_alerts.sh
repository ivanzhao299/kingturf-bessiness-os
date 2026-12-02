#!/usr/bin/env bash
# Real, read-only alert sampling around deliberately isolated DB outage/backlog.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
API_IMAGE=${1:-}
EXPECTED_SHA=${2:-}
OUT=${3:-}
if [[ -z "$API_IMAGE" || -z "$EXPECTED_SHA" || -z "$OUT" ]]; then
  echo 'usage: scripts/operations/rehearse_runtime_alerts.sh <immutable-api-image-ref-or-local-image-id> <full-candidate-git-sha> <new-outside-repository-dir>' >&2
  exit 2
fi
[[ "$EXPECTED_SHA" =~ ^[a-f0-9]{40}$ ]]
git -C "$ROOT" cat-file -e "$EXPECTED_SHA^{commit}"
[[ "$API_IMAGE" =~ @sha256:[a-f0-9]{64}$ || "$API_IMAGE" =~ ^sha256:[a-f0-9]{64}$ ]]
OUT=$(python3 -c 'import pathlib,sys;print(pathlib.Path(sys.argv[1]).resolve())' "$OUT")
case "$OUT" in "$ROOT"|"$ROOT"/*) echo 'output directory must be outside the repository' >&2; exit 2;; esac
test ! -e "$OUT"
mkdir -m 700 -p "$OUT"
RUN_ID=$(python3 -c 'import secrets;print(secrets.token_hex(6))')
NETWORK="kt-m4-$RUN_ID-net"
API="kt-m4-$RUN_ID-api"
DB="kt-m4-$RUN_ID-db"
PORT=$(python3 - <<'PY'
import socket
with socket.socket() as value:
    value.bind(('127.0.0.1', 0))
    print(value.getsockname()[1])
PY
)
IMAGE_ID=$(docker image inspect --format '{{.Id}}' "$API_IMAGE")
if [[ ${MVP_RUNTIME_API_SOURCE:-image} == checkout ]]; then
  SOURCE_BINDING=overlay-debug-only
else
  python3 "$ROOT/scripts/operations/verify_api_image_source.py" "$API_IMAGE" "$EXPECTED_SHA" > "$OUT/image-source-binding.json"
  SOURCE_BINDING=verified-git-source
fi
python3 - "$OUT/runtime-binding.json" "$IMAGE_ID" "$EXPECTED_SHA" "$SOURCE_BINDING" <<'PY'
import json,pathlib,sys
pathlib.Path(sys.argv[1]).write_text(json.dumps({'kind':'isolated_runtime_binding_v1','image_id':sys.argv[2],'candidate_sha':sys.argv[3],'source_binding':sys.argv[4],'production_accessed':False},sort_keys=True)+'\n')
PY
PG_ENV_FILE="$OUT/.pg-env"
API_ENV_FILE="$OUT/.api-env"
API_PASSWORD=$(python3 -c 'import secrets;print(secrets.token_urlsafe(32))')
PG_PASSWORD=$(python3 -c 'import secrets;print(secrets.token_urlsafe(32))')
cat > "$PG_ENV_FILE" <<EOF
POSTGRES_DB=kingturf_test_watch
POSTGRES_USER=ktwatch
POSTGRES_PASSWORD=$PG_PASSWORD
EOF
cat > "$API_ENV_FILE" <<EOF
DATABASE_URL=postgresql://ktwatch:$PG_PASSWORD@postgres:5432/kingturf_test_watch
NODE_ENV=test
API_HOST=0.0.0.0
API_PORT=3000
PGCONNECT_TIMEOUT=2
SESSION_SECRET=$API_PASSWORD
SESSION_TTL_SECONDS=14400
PASSWORD_SALT_BYTES=16
PASSWORD_KEY_LENGTH=32
PASSWORD_SCRYPT_COST=16384
PASSWORD_SCRYPT_BLOCK_SIZE=8
PASSWORD_SCRYPT_PARALLELIZATION=1
ATTACHMENT_STORAGE_ADAPTER=local
ATTACHMENT_LOCAL_DIRECTORY=/tmp/kingturf-runtime-watch-attachments
WEBSITE_LEAD_INGEST_SECRET=$API_PASSWORD
LOGIN_RATE_LIMIT_ENABLED=false
KINGTURF_RELEASE_SHA=$EXPECTED_SHA
EOF
chmod 600 "$PG_ENV_FILE" "$API_ENV_FILE"
created_network=0
created_db=0
created_api=0
cleanup() {
  rm -f "$PG_ENV_FILE" "$API_ENV_FILE"
  if (( created_api )); then timeout 20s docker rm -f "$API" >/dev/null 2>&1 || true; fi
  if (( created_db )); then timeout 20s docker rm -f "$DB" >/dev/null 2>&1 || true; fi
  if (( created_network )); then timeout 20s docker network rm "$NETWORK" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

labels=(--label com.kingturf.scope=kingturf-m4-rehearsal --label "com.kingturf.run-id=$RUN_ID")
# The host Docker daemon may have exhausted its automatic address pools. Use
# RFC 2544 (not globally routable) for a dedicated bridge; only loopback API
# publication is exposed, and the API has no outbound integrations enabled.
PRIVATE_SUBNET=$(python3 "$ROOT/scripts/operations/private_docker_subnet.py")
docker network create --subnet "$PRIVATE_SUBNET" "${labels[@]}" "$NETWORK" >/dev/null
created_network=1
docker run -d --name "$DB" --network "$NETWORK" --network-alias postgres \
  "${labels[@]}" --label com.kingturf.container-role=postgres \
  --tmpfs /var/lib/postgresql/data:rw,noexec,nosuid,size=1g --env-file "$PG_ENV_FILE" \
  --health-cmd 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  --health-interval 1s --health-timeout 2s --health-retries 30 \
  postgres:17.7-alpine3.23 >/dev/null
created_db=1
for _ in $(seq 1 90); do
  [[ $(docker inspect -f '{{.State.Health.Status}}' "$DB" 2>/dev/null || true) == healthy ]] && break
  sleep 1
done
test "$(docker inspect -f '{{.State.Health.Status}}' "$DB")" = healthy
API_MOUNTS=()
API_COMMAND=("$API_IMAGE")
if [[ ${MVP_RUNTIME_API_SOURCE:-image} == checkout ]]; then
  API_MOUNTS=(
    --mount "type=bind,src=$ROOT/packages/database/src/index.ts,dst=/app/packages/database/src/index.ts,readonly"
  )
  if [[ -n ${MVP_RUNTIME_SERVER_PATCH:-} ]]; then
    test -f "$MVP_RUNTIME_SERVER_PATCH"
    API_MOUNTS+=(--mount "type=bind,src=$MVP_RUNTIME_SERVER_PATCH,dst=/app/apps/api/src/server.ts,readonly")
  fi
fi
docker run -d --name "$API" --network "$NETWORK" --network-alias api \
  "${labels[@]}" --label com.kingturf.container-role=api \
  --publish "127.0.0.1:$PORT:3000" --env-file "$API_ENV_FILE" \
  "${API_MOUNTS[@]}" "${API_COMMAND[@]}" >/dev/null
created_api=1
BASE_URL="http://127.0.0.1:$PORT"
for _ in $(seq 1 120); do
  [[ $(curl --max-time 5 -s -o /dev/null -w '%{http_code}' "$BASE_URL/ready" || true) == 200 ]] && break
  sleep 1
done
test "$(curl --max-time 5 -s -o /dev/null -w '%{http_code}' "$BASE_URL/ready")" = 200

sample() {
  local name=$1; shift
  python3 "$ROOT/scripts/operations/runtime_health_watch.py" sample \
    --scope isolated --run-id "$RUN_ID" --api-container "$API" --db-container "$DB" \
    --base-url "$BASE_URL" --expected-sha "$EXPECTED_SHA" --state-file "$OUT/state.json" \
    --window-seconds 60 --minimum-requests 1 --max-5xx-rate 0.01 "$@" > "$OUT/$name.json"
}
sample baseline --max-p95-ms 100000 --max-pending 100 --max-pending-age-seconds 300

# Stop only this run's DB; API /ready is an actual 503 and produces an actual
# `http.request.completed` 5xx timing record. No application write is sent.
docker stop "$DB" >/dev/null
OUTAGE_STATUS=000
OUTAGE_503_SEEN=0
OUTAGE_STATUS_CODES=()
for _ in $(seq 1 4); do
  OUTAGE_STATUS=$(curl --max-time 10 -s -o /dev/null -w '%{http_code}' "$BASE_URL/ready" || true)
  OUTAGE_STATUS_CODES+=("$OUTAGE_STATUS")
  if [[ "$OUTAGE_STATUS" == *503* ]]; then OUTAGE_503_SEEN=1; break; fi
  sleep 1
done
if (( ! OUTAGE_503_SEEN )); then
  printf 'outage probe expected HTTP 503; observed statuses %s\n' "${OUTAGE_STATUS_CODES[*]}" >&2
  docker inspect --format 'isolated API state={{.State.Status}} exit={{.State.ExitCode}}' "$API" >&2 || true
  docker logs --since 60s "$API" 2>&1 | python3 -c 'import json,sys; statuses=[]
for line in sys.stdin.read().splitlines():
 try:
  row=json.loads(line[line.find("{"):]);
  if row.get("event")=="http.request.completed" and type(row.get("statusCode")) is int: statuses.append(row["statusCode"])
 except Exception: pass
print("sanitized recent completion statuses:", statuses[-20:])'
  exit 1
fi
sample outage --max-p95-ms 100000 --max-pending 100 --max-pending-age-seconds 300
docker logs --since 180s "$API" | python3 -c 'import json,pathlib,re,sys; count=0; codes=set()
for line in sys.stdin.read().splitlines():
 try:
  row=json.loads(line[line.find("{"):])
  if row.get("event")=="database.pool.idle_client_error":
   count+=1; code=row.get("code"); codes.add(code if isinstance(code,str) and re.fullmatch(r"[A-Z0-9_]{1,32}",code) else "unknown")
 except Exception: pass
assert count>0, "missing sanitized pg.Pool idle-client error event"
pathlib.Path(sys.argv[1]).write_text(json.dumps({"idle_client_error_events":count,"codes":sorted(codes)},sort_keys=True)+"\n")' "$OUT/database-pool-failure.json"

docker start "$DB" >/dev/null
for _ in $(seq 1 90); do
  [[ $(docker inspect -f '{{.State.Health.Status}}' "$DB" 2>/dev/null || true) == healthy && $(curl --max-time 5 -s -o /dev/null -w '%{http_code}' "$BASE_URL/ready" || true) == 200 ]] && break
  sleep 1
done
test "$(docker inspect -f '{{.State.Health.Status}}' "$DB")" = healthy
# Docker tmpfs is intentionally ephemeral and is cleared after container stop;
# reapply this image's exact migration set before checking recovered readiness.
if ! docker run --rm --network "$NETWORK" "${labels[@]}" --env-file "$API_ENV_FILE" \
  "${API_MOUNTS[@]}" --entrypoint node "$API_IMAGE" \
  --experimental-transform-types packages/database/src/cli.ts migrate \
  >"$OUT/.recovery-migrate.stdout" 2>"$OUT/.recovery-migrate.stderr"; then
  python3 - "$OUT/.recovery-migrate.stderr" "$OUT" <<'PY'
import hashlib,pathlib,sys
data=pathlib.Path(sys.argv[1]).read_bytes()
pathlib.Path(sys.argv[2],'recovery-migration-failed.json').write_text(
  '{"verdict":"FAIL","reason":"candidate_migration_cli_failed","stderr_sha256":"'+hashlib.sha256(data).hexdigest()+'"}\n')
PY
  exit 1
fi
rm -f "$OUT/.recovery-migrate.stdout" "$OUT/.recovery-migrate.stderr"
test "$(curl --max-time 5 -s -o /dev/null -w '%{http_code}' "$BASE_URL/ready")" = 200
sleep 2
sample service-recovered --window-seconds 1 --max-p95-ms 100000 --max-pending 100 --max-pending-age-seconds 300

# Insert one synthetic, unassigned event and close it with a delivered consumer
# record. These fixture writes are confined to this run's tmpfs database.
docker exec -i "$DB" sh -lc 'exec psql -X -qAt --no-psqlrc -v ON_ERROR_STOP=1 --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"' <<SQL
WITH company AS (
 INSERT INTO organizations(code,name,organization_type)
 VALUES('watch-$RUN_ID','runtime watch synthetic tenant','COMPANY') RETURNING id
)
INSERT INTO domain_event_outbox(tenant_id,event_type,event_version,aggregate_type,aggregate_id,aggregate_version,occurred_at,correlation_id,payload)
SELECT id,'runtime-watch.rehearsal',1,'RUNTIME_WATCH',gen_random_uuid(),1,now(),gen_random_uuid(),'{}'::jsonb FROM company;
SQL
sample queue-and-latency-triggered --max-p95-ms 0 --max-pending 0 --max-pending-age-seconds 0
docker exec -i "$DB" sh -lc 'exec psql -X -qAt --no-psqlrc -v ON_ERROR_STOP=1 --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"' <<SQL
INSERT INTO event_consumer_deliveries(tenant_id,consumer_name,event_id,state,attempts,delivered_at)
SELECT tenant_id,'runtime-watch',id,'DELIVERED',1,now()
FROM domain_event_outbox WHERE event_type='runtime-watch.rehearsal'
  AND tenant_id=(SELECT id FROM organizations WHERE code='watch-$RUN_ID');
SQL
sleep 2
sample queue-and-latency-recovered --window-seconds 1 --max-p95-ms 100000 --max-pending 100 --max-pending-age-seconds 300

python3 - "$OUT" <<'PY'
import json, pathlib, sys
root=pathlib.Path(sys.argv[1])
reports={p.stem:json.loads(p.read_text()) for p in root.glob('*.json') if p.name not in {'state.json','database-pool-failure.json','image-source-binding.json','runtime-binding.json'}}
required={'baseline','outage','service-recovered','queue-and-latency-triggered','queue-and-latency-recovered'}
assert set(reports)==required, 'missing runtime watch samples'
outage=reports['outage']
assert {'readiness_or_version_failed','api_5xx_rate_high','event_queue_unavailable'} <= set(outage['active_alerts'])
assert any(t['transition']=='TRIGGERED' and t['alert']=='api_5xx_rate_high' for t in outage['transitions'])
recovered=reports['service-recovered']
assert {'readiness_or_version_failed','api_5xx_rate_high','event_queue_unavailable'} <= {t['alert'] for t in recovered['transitions'] if t['transition']=='RECOVERED'}
queued=reports['queue-and-latency-triggered']
assert {'event_queue_backlog','api_p95_latency_high'} <= set(queued['active_alerts'])
cleared=reports['queue-and-latency-recovered']
assert {'event_queue_backlog','api_p95_latency_high'} <= {t['alert'] for t in cleared['transitions'] if t['transition']=='RECOVERED'}
print('isolated runtime alert rehearsal PASS; sanitized samples are retained in the supplied output directory')
PY
