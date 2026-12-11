#!/usr/bin/env bash
set -euo pipefail

test "$GITHUB_REPOSITORY" = 'ivanzhao299/kingturf-bessiness-os'
test "$GITHUB_REF" = 'refs/heads/codex/docker-actions-acceptance-pr129'
test "$PACKAGE_PREFIX" = "ghcr.io/ivanzhao299/kingturf-docker-actions-check-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
test "$DATABASE_URL" = 'postgresql://kingturf_test:ephemeral-docker-actions-test-only@127.0.0.1:5432/kingturf_test'
[[ "$PG_CONTAINER" =~ ^[a-f0-9]{64}$ ]]
cd "$1"
test "$(git rev-parse HEAD)" = "$CANDIDATE_SHA"

scratch="$RUNNER_TEMP/docker-actions-test"
evidence="$RUNNER_TEMP/docker-actions-evidence"
mkdir -m 700 "$scratch" "$evidence"
exec > >(tee "$evidence/restore.log") 2>&1

# Redirect only the exact repository prefix in runner-local copies of the
# existing preparation and transport tools. Never feed a production repo here.
python3 - "$scratch" <<'PY'
import os
import pathlib
import sys

target = pathlib.Path(sys.argv[1])
old_prefix = 'ghcr.io/ivanzhao299/kingturf-erp-'
new_prefix = os.environ['PACKAGE_PREFIX'] + '-'
for name, expected_count in {'prepare_release_bundle.sh': 2, 'oci_image_transport.py': 1}.items():
    source = (pathlib.Path('scripts') / name).read_text()
    assert source.count(old_prefix) == expected_count, name
    (target / name).write_text(source.replace(old_prefix, new_prefix))
PY

resolve() {
  local service=$1 revision=$2
  docker buildx imagetools inspect --raw "$PACKAGE_PREFIX-$service:$revision" |
    sha256sum | cut -d ' ' -f 1 | sed 's/^/sha256:/'
}
# Recovery consumes explicitly approved digests. Rollback resolves a previously
# published revision from GHCR, then cross-checks the original publish receipt.
old_api=$(resolve api "$PREVIOUS_SHA")
old_web=$(resolve web "$PREVIOUS_SHA")
test "$old_api" = "$OLD_API"
test "$old_web" = "$OLD_WEB"

bash "$scratch/prepare_release_bundle.sh" "$PREVIOUS_SHA" "$old_api" "$old_web" "$scratch/previous"
bash "$scratch/prepare_release_bundle.sh" "$CANDIDATE_SHA" "$NEW_API" "$NEW_WEB" "$scratch/candidate"
cmp "$scratch/previous/migrations.json" "$scratch/candidate/migrations.json"

python3 - "$scratch" "$evidence" <<'PY'
import json
import pathlib
import sys

scratch, evidence = map(pathlib.Path, sys.argv[1:])
sys.path.insert(0, str(scratch))
from oci_image_transport import load_bundle

report = {}
for variant in ('previous', 'candidate'):
    approval, identities, content = load_bundle(scratch / variant)
    report[variant] = {}
    for service, identity in identities.items():
        blobs = content['kingturf-erp-' + service]
        read = lambda digest: json.loads(blobs[digest]['path'].read_bytes())
        root = read(identity['approved_digest'])
        config = read(identity['config_digest'])
        assert config['config']['Labels']['org.opencontainers.image.revision'] == approval['release_sha']
        attest = [
            entry for entry in root['manifests']
            if entry.get('annotations', {}).get('vnd.docker.reference.type') == 'attestation-manifest'
            and entry['annotations'].get('vnd.docker.reference.digest') == identity['manifest_digest']
        ]
        predicates = {}
        for entry in attest:
            for layer in read(entry['digest'])['layers']:
                statement = read(layer['digest'])
                assert any(subject['digest'].get('sha256') == identity['manifest_digest'][7:]
                           for subject in statement['subject'])
                predicates[statement['predicateType']] = statement['predicate']
        sbom = predicates['https://spdx.dev/Document']
        assert sbom['spdxVersion'].startswith('SPDX-') and sbom['packages']
        provenance = [p for key, p in predicates.items() if key.startswith('https://slsa.dev/provenance/')]
        assert provenance and all(p for p in provenance)
        report[variant][service] = {
            'release_sha': approval['release_sha'],
            'root_digest': identity['approved_digest'],
            'manifest_digest': identity['manifest_digest'],
            'sbom_packages': len(sbom['packages']),
            'predicates': sorted(predicates),
        }
(evidence / 'oci-evidence.json').write_text(json.dumps(report, indent=2) + '\n')
print(json.dumps(report, indent=2))
PY

import_bundle() {
  python3 "$scratch/oci_image_transport.py" import "$scratch/$1" > "$scratch/$1/transport.json"
  cp "$scratch/$1/transport.json" "$evidence/$1-transport.json"
}
import_bundle previous
import_bundle candidate
api=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["images"]["api"]["local_ref"])' "$scratch/previous/transport.json")
case "$api" in 127.0.0.1:15432/kingturf-erp-api@sha256:*) ;; *) exit 1;; esac
db_in_image() {
  docker run --rm --pull never --network host -e NODE_ENV=test -e DATABASE_URL \
    --entrypoint node "$api" --experimental-strip-types packages/database/src/cli.ts "$@"
}

db_in_image guard-test-target
db_in_image migrate
db_in_image status > "$evidence/initial-database-status.json"
sql() {
  docker exec "$PG_CONTAINER" psql -X -qAt -v ON_ERROR_STOP=1 \
    -U kingturf_test -d kingturf_test -c "$1"
}
sql "CREATE SCHEMA docker_actions_test; CREATE TABLE docker_actions_test.witness (value text NOT NULL); INSERT INTO docker_actions_test.witness VALUES ('preserve-across-recovery-and-rollback');"
snapshot() {
  sql 'SELECT coalesce(json_agg(json_build_array(name, checksum, applied_at) ORDER BY name)::text, '\''[]'\'') FROM schema_migrations; SELECT value FROM docker_actions_test.witness;'
}
snapshot > "$evidence/before-state.txt"
grep -q 'preserve-across-recovery-and-rollback' "$evidence/before-state.txt"

for stage in baseline recovery rollback; do
  variant=previous
  if [ "$stage" = recovery ]; then variant=candidate; fi
  printf '\n=== %s using %s OCI bundle ===\n' "$stage" "$variant"
  if [ "$stage" = rollback ]; then
    import_bundle previous
  fi
  bash scripts/smoke_release_images.sh "$scratch/$variant"
  snapshot > "$evidence/$stage-state.txt"
  cmp "$evidence/before-state.txt" "$evidence/$stage-state.txt"
  printf '%s: health/ready/version, API and Web image identities, write fence and database state matched\n' "$stage"
done
printf 'Isolation evidence complete for candidate %s and previous %s\n' "$CANDIDATE_SHA" "$PREVIOUS_SHA"
