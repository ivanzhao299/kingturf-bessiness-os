#!/usr/bin/env bash
# Reproduce a real 0082 schema prefix followed by the exact candidate image's
# embedded migration set, using the production migration CLI on a private tmpfs DB.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
API_IMAGE=${1:-}
TARGET_SHA=${2:-}
OUT=${3:-}
BASE_SHA=${4:-e7cd326e8e8d9a520027b64152caa49eaca0e3bd}
if [[ -z "$API_IMAGE" || -z "$TARGET_SHA" || -z "$OUT" ]]; then
  echo 'usage: scripts/operations/rehearse_0082_migration_prefix.sh <candidate-api-image-id-or-digest> <candidate-full-git-sha> <new-outside-repository-dir> [0082-prefix-git-sha]' >&2
  exit 2
fi
[[ "$TARGET_SHA" =~ ^[a-f0-9]{40}$ && "$BASE_SHA" =~ ^[a-f0-9]{40}$ ]]
git -C "$ROOT" cat-file -e "$TARGET_SHA^{commit}"
git -C "$ROOT" cat-file -e "$BASE_SHA^{commit}"
OUT=$(python3 -c 'import pathlib,sys;print(pathlib.Path(sys.argv[1]).resolve())' "$OUT")
case "$OUT" in "$ROOT"|"$ROOT"/*) echo 'output directory must be outside the repository' >&2; exit 2;; esac
test ! -e "$OUT"
mkdir -m 700 -p "$OUT"
TMP="$OUT/tmp"
PREFIX="$TMP/prefix"
mkdir -m 700 -p "$PREFIX"
RUN_ID=$(python3 -c 'import secrets;print(secrets.token_hex(6))')
NETWORK="kt-m4-mig-$RUN_ID-net"
DB="kt-m4-mig-$RUN_ID-db"
PG_ENV_FILE="$TMP/.pg-env"
CLI_ENV_FILE="$TMP/.cli-env"
PG_PASSWORD=$(python3 -c 'import secrets;print(secrets.token_urlsafe(32))')
cat > "$PG_ENV_FILE" <<EOF
POSTGRES_DB=kingturf_test_migration
POSTGRES_USER=ktmigration
POSTGRES_PASSWORD=$PG_PASSWORD
EOF
cat > "$CLI_ENV_FILE" <<EOF
DATABASE_URL=postgresql://ktmigration:$PG_PASSWORD@$DB:5432/kingturf_test_migration
NODE_ENV=test
EOF
chmod 600 "$PG_ENV_FILE" "$CLI_ENV_FILE"
cleanup() {
  docker rm -f "$DB" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
  rm -f "$PG_ENV_FILE" "$CLI_ENV_FILE"
  rm -rf "$TMP"
}
trap cleanup EXIT

python3 - "$ROOT" "$BASE_SHA" "$TARGET_SHA" "$PREFIX" "$OUT/source-manifest.json" <<'PY'
import hashlib, json, pathlib, subprocess, sys
root, base, target, prefix, output = sys.argv[1:]
def files(sha):
    raw = subprocess.check_output(['git','-C',root,'ls-tree','-r','--name-only',sha,'packages/database/migrations'])
    names = [name.decode() for name in raw.splitlines() if name.decode().endswith('.sql')]
    return names
base_files, target_files = files(base), files(target)
assert base_files and target_files, 'candidate or prefix has no migration SQL files'
assert base_files[-1] == 'packages/database/migrations/0082_tenant_setting_publish_receipt.sql', 'prefix commit does not end at fixed migration 0082'
assert not any(path.rsplit('/',1)[-1][:4].isdigit() and int(path.rsplit('/',1)[-1][:4]) > 82 for path in base_files), 'prefix contains post-0082 migrations'
assert set(base_files).issubset(target_files), 'candidate deleted a fixed-prefix migration'
subprocess.run(['git','-C',root,'archive',base,'packages/database/migrations'],check=True,stdout=open(pathlib.Path(prefix)/'archive.tar','wb'))
subprocess.run(['tar','-xf',str(pathlib.Path(prefix)/'archive.tar'),'-C',prefix],check=True)
(pathlib.Path(prefix)/'archive.tar').unlink()
def manifest(sha, names):
    result=[]
    for path in names:
        content=subprocess.check_output(['git','-C',root,'show',f'{sha}:{path}'])
        result.append({'path':path.removeprefix('packages/database/migrations/'),'sha256':hashlib.sha256(content).hexdigest()})
    return result
pathlib.Path(output).write_text(json.dumps({'prefix_sha':base,'candidate_sha':target,'prefix':manifest(base,base_files),'candidate':manifest(target,target_files)},indent=2,sort_keys=True)+'\n')
PY

IMAGE_ID=$(docker image inspect --format '{{.Id}}' "$API_IMAGE")
test "$IMAGE_ID" != '<no value>'
python3 "$ROOT/scripts/operations/verify_api_image_source.py" "$API_IMAGE" "$TARGET_SHA" > "$OUT/source-binding.json"
docker image inspect --format '{{.Config.WorkingDir}}' "$API_IMAGE" | grep -qx /app
python3 - "$API_IMAGE" "$TARGET_SHA" "$OUT/image-manifest.json" <<'PY'
import json, subprocess, sys
image, target, output=sys.argv[1:]
raw=subprocess.check_output(['docker','run','--rm','--entrypoint','sh',image,'-lc',
  'cd /app/packages/database/migrations && sha256sum *.sql'],text=True)
actual=[]
for line in raw.splitlines():
    digest, name=line.split(maxsplit=1)
    actual.append({'path':name.strip().lstrip('*'),'sha256':digest})
json.dump({'candidate_sha':target,'image_migrations':actual},open(output,'w'),indent=2,sort_keys=True)
with open(output,'a') as stream: stream.write('\n')
PY
python3 - "$OUT/source-manifest.json" "$OUT/image-manifest.json" <<'PY'
import json,sys
source=json.load(open(sys.argv[1]))['candidate']
image=json.load(open(sys.argv[2]))['image_migrations']
assert source == image, 'candidate git migration manifest differs from exact API image migration manifest'
PY

LABELS=(--label com.kingturf.scope=kingturf-m4-migration-rehearsal --label "com.kingturf.run-id=$RUN_ID")
PRIVATE_SUBNET=$(python3 "$ROOT/scripts/operations/private_docker_subnet.py")
docker network create --subnet "$PRIVATE_SUBNET" "${LABELS[@]}" "$NETWORK" >/dev/null
docker run -d --name "$DB" --network "$NETWORK" "${LABELS[@]}" \
  --tmpfs /var/lib/postgresql/data:rw,noexec,nosuid,size=2g --env-file "$PG_ENV_FILE" \
  --health-cmd 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  --health-interval 1s --health-timeout 2s --health-retries 45 postgres:17.7-alpine3.23 >/dev/null
for _ in $(seq 1 90); do
  [[ $(docker inspect -f '{{.State.Health.Status}}' "$DB" 2>/dev/null || true) == healthy ]] && break
  sleep 1
done
test "$(docker inspect -f '{{.State.Health.Status}}' "$DB")" = healthy

run_cli() {
  local phase=$1
  local operation=$2
  shift 2
  local mount=()
  local output_file="$OUT/.$phase.stdout"
  if [[ "$operation" == status ]]; then output_file="$OUT/$phase.json"; fi
  if [[ "$phase" == prefix-* ]]; then mount=(--mount "type=bind,src=$PREFIX/packages/database/migrations,dst=/app/packages/database/migrations,readonly"); fi
  local started ended code
  started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  set +e
  docker run --rm --network "$NETWORK" "${LABELS[@]}" "${mount[@]}" --env-file "$CLI_ENV_FILE" \
    --entrypoint node "$API_IMAGE" --experimental-transform-types packages/database/src/cli.ts "$operation" "$@" \
    >"$output_file" 2>"$OUT/.$phase.stderr"
  code=$?
  set -e
  ended=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  printf '%s %s\n' "$phase" "$code" >> "$OUT/.exit-codes"
  if [[ "$code" != 0 ]]; then
    python3 - "$OUT/.$phase.stderr" "$OUT" "$phase" "$started" "$ended" "$code" <<'PY'
import hashlib,json,pathlib,sys
error=pathlib.Path(sys.argv[1]).read_bytes()
out=pathlib.Path(sys.argv[2]); phase,started,ended,code=sys.argv[3:]
json.dump({'phase':phase,'started_utc':started,'finished_utc':ended,'exit_code':int(code),'stderr_sha256':hashlib.sha256(error).hexdigest()},open(out/f'{phase}-failure.json','w'),indent=2)
with open(out/f'{phase}-failure.json','a') as stream: stream.write('\n')
PY
    exit "$code"
  fi
  if [[ "$operation" != status ]]; then rm -f "$output_file"; fi
  rm -f "$OUT/.$phase.stderr"
}
run_cli prefix-migrate migrate
run_cli prefix-status status
python3 - "$OUT/prefix-status.json" "$OUT/source-manifest.json" "$OUT/prefix-result.json" <<'PY'
import json,pathlib,sys
status=json.loads(pathlib.Path(sys.argv[1]).read_text())
expected=[item['path'] for item in json.loads(pathlib.Path(sys.argv[2]).read_text())['prefix']]
rows={row['name']:row['state'] for row in status}
assert sorted(rows)==sorted(expected) and set(rows.values())=={'applied'}, '0082 baseline status is not exact and fully matched'
pathlib.Path(sys.argv[3]).write_text(json.dumps({'verdict':'FULLY_MATCHED','migration_count':len(rows),'last_migration':sorted(rows)[-1]},indent=2)+'\n')
PY
run_cli candidate-migrate migrate
run_cli candidate-status status
python3 - "$OUT/candidate-status.json" "$OUT/source-manifest.json" "$OUT/candidate-result.json" <<'PY'
import json,pathlib,sys
status=json.loads(pathlib.Path(sys.argv[1]).read_text())
expected=[item['path'] for item in json.loads(pathlib.Path(sys.argv[2]).read_text())['candidate']]
rows={row['name']:row['state'] for row in status}
assert sorted(rows)==sorted(expected) and set(rows.values())=={'applied'}, 'candidate status is not exact and fully matched'
pathlib.Path(sys.argv[3]).write_text(json.dumps({'verdict':'FULLY_MATCHED','migration_count':len(rows),'last_migration':sorted(rows)[-1]},indent=2)+'\n')
PY
rm -f "$OUT/.exit-codes"
python3 - "$OUT" "$IMAGE_ID" "$TARGET_SHA" "$BASE_SHA" <<'PY'
import json,pathlib,sys
out=pathlib.Path(sys.argv[1])
json.dump({'kind':'isolated_0082_migration_prefix_rehearsal_v1','verdict':'PASS','image_id':sys.argv[2],'candidate_sha':sys.argv[3],'prefix_sha':sys.argv[4],'prefix':'FULLY_MATCHED','candidate':'FULLY_MATCHED','production_accessed':False},open(out/'receipt.json','w'),indent=2,sort_keys=True)
with open(out/'receipt.json','a') as stream: stream.write('\n')
PY
echo 'isolated 0082 prefix -> candidate migration CLI rehearsal PASS; receipt retained in supplied output directory'
