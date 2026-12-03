#!/usr/bin/env bash
set -euo pipefail

control_sha=${1:?fixed release control SHA required}
candidate_sha=${2:?fixed candidate SHA required}
control_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
[[ "$control_sha" =~ ^[0-9a-f]{40}$ && "$candidate_sha" =~ ^[0-9a-f]{40}$ ]]
test "$(git -C "$control_root" rev-parse HEAD)" = "$control_sha"
test "$(git rev-parse HEAD)" = "$candidate_sha"
git diff --quiet HEAD --

# Place only the fixed runner next to the candidate's manifest and harness
# imports. The candidate's tracked files continue to supply all test cases.
runner=$(mktemp --suffix=.mjs scripts/mvp-journey/.release-control-runner-XXXXXX)
trap 'rm -f -- "$runner"' EXIT
git -C "$control_root" show "$control_sha:scripts/mvp-journey/run-candidate-image-smoke.mjs" > "$runner"
node "$runner"
