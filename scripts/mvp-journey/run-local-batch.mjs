#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
const suiteId = process.env.MVP_JOURNEY_SUITE_ID ?? '';
const batch = manifest.suites[suiteId]?.prBatch;
assert.ok(batch, 'selected suite has no PR batch contract');
const localAcceptance = process.env.MVP_JOURNEY_LOCAL_ACCEPTANCE === '1';
const enabled = manifest.enabledSuites.includes(suiteId);
assert.ok(
  enabled ||
    (localAcceptance &&
      process.env.E2E_LOCAL_MVP_ACCEPTANCE === '1' &&
      process.env.E2E_LOCAL_MVP_JOURNEYS === '1' &&
      Boolean(process.env.E2E_LOCAL_ADMIN_DATABASE_URL)),
  'journey batch must be enabled or explicitly authorized for isolated local acceptance',
);
assert.match(
  batch.runner ?? '',
  /^scripts\/mvp-journey\/run-local-[a-z0-9-]+\.mjs$/u,
  'suite runner must be an approved local journey runner path',
);
assert.ok(
  Array.isArray(batch.journeyIds) && batch.journeyIds.length > 0,
  'journey batch has no dependency scenarios',
);

const root = fileURLToPath(new URL('../..', import.meta.url));
const runner = spawnSync(process.execPath, [batch.runner], {
  cwd: root,
  env: process.env,
  stdio: 'inherit',
});
assert.equal(runner.error, undefined, 'journey batch runner could not start');
process.exitCode = runner.status ?? 1;
