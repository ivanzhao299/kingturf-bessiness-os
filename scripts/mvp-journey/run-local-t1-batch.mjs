#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

assert.ok(
  !process.env.MVP_JOURNEY_SUITE_ID || process.env.MVP_JOURNEY_SUITE_ID === 'mvp-t1-batch',
  'T1 compatibility runner only accepts mvp-t1-batch',
);
const root = fileURLToPath(new URL('../..', import.meta.url));
const result = spawnSync(process.execPath, ['scripts/mvp-journey/run-local-dependency-batch.mjs'], {
  cwd: root,
  env: {
    ...process.env,
    E2E_LOCAL_GOVERNANCE: '1',
    E2E_LOCAL_MVP_ACCEPTANCE: '1',
    E2E_LOCAL_MVP_JOURNEYS: '1',
    MVP_JOURNEY_LOCAL_ACCEPTANCE: '1',
    MVP_JOURNEY_SUITE_ID: 'mvp-t1-batch',
  },
  stdio: 'inherit',
});
assert.equal(result.error, undefined, 'T1 local dependency runner could not start');
process.exitCode = result.status ?? 1;
