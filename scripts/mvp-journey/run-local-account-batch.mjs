#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeArtifactDigests } from './artifact-digests.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const manifestPath = fileURLToPath(new URL('./manifest.json', import.meta.url));
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const suiteId = 'account-self-service';
const suite = manifest.suites[suiteId];
assert.equal(process.env.MVP_JOURNEY_SUITE_ID, suiteId);
assert.ok(process.env.E2E_LOCAL_ADMIN_DATABASE_URL, 'isolated database target is required');
const out = resolve(process.env.E2E_LOCAL_OUT ?? mkdtempSync(join(tmpdir(), 'kt-account-')));
assert.ok(!out.startsWith(root), 'account evidence path must be outside the repository');
mkdirSync(out, { recursive: true, mode: 0o700 });

function run(command, args, env = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
  assert.equal(result.error, undefined, `${command} could not start`);
  assert.equal(result.status, 0, `${command} did not complete successfully`);
}

const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', cwd: root });
assert.equal(head.status, 0, 'could not determine tested tree');
const commitSha = head.stdout.trim();
if (process.env.MVP_JOURNEY_COMMIT_SHA)
  assert.equal(process.env.MVP_JOURNEY_COMMIT_SHA, commitSha, 'incorrect tested tree');

const runId = process.env.GITHUB_RUN_ID ?? `local-${randomUUID()}`;
const attempt = process.env.GITHUB_RUN_ATTEMPT ?? '1';
const job = process.env.GITHUB_JOB ?? 'local-account';
assert.match(runId, /^(?:[0-9]{1,20}|local-[a-z0-9-]{1,48})$/u);
assert.match(attempt, /^[1-9][0-9]*$/u);
run('pnpm', ['run', 'build']);
const { apiDigest, webDigest } = computeArtifactDigests(root);
const sharedArgs = [
  '--commit-sha',
  commitSha,
  '--control-sha',
  commitSha,
  '--run-id',
  runId,
  '--run-attempt',
  attempt,
  '--api-digest',
  apiDigest,
  '--web-digest',
  webDigest,
  '--manifest',
  manifestPath,
];
const reportPath = (viewport) => join(out, viewport, 'journey-evidence.json');
const bindingPath = (viewport) => join(out, viewport, 'account-binding.json');

for (const { id: viewport } of manifest.viewports) {
  const viewportOut = join(out, viewport);
  mkdirSync(viewportOut, { mode: 0o700 });
  const databaseName = `kingturf_test_account_${randomBytes(6).toString('hex')}_${viewport}`;
  run(
    process.execPath,
    [
      'scripts/e2e-local/e2e-local.mjs',
      'run',
      '--skip-build',
      '--',
      ...suite.specs,
      '--reporter=line,./scripts/mvp-journey/evidence-reporter.mjs',
    ],
    {
      E2E_LOCAL_MVP_JOURNEYS: '1',
      E2E_LOCAL_GOVERNANCE: '1',
      E2E_LOCAL_MVP_ACCEPTANCE: '1',
      E2E_LOCAL_DATABASE: databaseName,
      E2E_LOCAL_OUT: viewportOut,
      MVP_JOURNEY_SUITE_ID: suiteId,
      MVP_JOURNEY_VIEWPORT: viewport,
      MVP_JOURNEY_COMMIT_SHA: commitSha,
      MVP_JOURNEY_RUN_ID: runId,
      MVP_JOURNEY_API_DIGEST: apiDigest,
      MVP_JOURNEY_WEB_DIGEST: webDigest,
      MVP_JOURNEY_REPORT_PATH: reportPath(viewport),
    },
  );
  run(process.execPath, [
    'scripts/mvp-journey/account-report-binding.mjs',
    'bind',
    '--report',
    reportPath(viewport),
    '--viewport',
    viewport,
    '--job-id',
    job,
    '--out',
    bindingPath(viewport),
    ...sharedArgs,
  ]);
}
run(process.execPath, [
  'scripts/mvp-journey/account-report-binding.mjs',
  'aggregate',
  '--desktop-report',
  reportPath('desktop'),
  '--desktop-binding',
  bindingPath('desktop'),
  '--mobile-report',
  reportPath('mobile'),
  '--mobile-binding',
  bindingPath('mobile'),
  '--out',
  join(out, 'journey-evidence.json'),
  '--binding-out',
  join(out, 'account-aggregate-binding.json'),
  ...sharedArgs,
]);
