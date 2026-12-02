#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeArtifactDigests } from './artifact-digests.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
assert.ok(
  process.env.E2E_LOCAL_ADMIN_DATABASE_URL,
  'E2E_LOCAL_ADMIN_DATABASE_URL is required; its value is never printed',
);
const reportDirectory = mkdtempSync(join(tmpdir(), 'kingturf-mvp-t1-batch-'));
const out = resolve(process.env.E2E_LOCAL_OUT ?? join(reportDirectory, 'e2e-local'));
const reportPath = resolve(join(out, 'journey-evidence.json'));
assert.ok(!reportPath.startsWith(`${root}/`), 'journey report must be outside the repository');
assert.ok(reportPath.startsWith(`${out}/`), 'journey report must be inside E2E_LOCAL_OUT');
const runId = `local-${randomUUID()}`;

function run(command, args, env = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
  assert.equal(result.error, undefined, `${command} could not start`);
  return result.status ?? 1;
}

const buildStatus = run('pnpm', ['run', 'build']);
if (buildStatus !== 0) process.exit(buildStatus);
const digests = computeArtifactDigests(root);
const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
assert.equal(sha.status, 0, 'could not identify checked out source revision');
const commitSha = sha.stdout.trim();
const env = {
  E2E_LOCAL_ADMIN_DATABASE_URL: process.env.E2E_LOCAL_ADMIN_DATABASE_URL,
  E2E_LOCAL_DATABASE: 'kingturf_test_gov_mvp',
  E2E_LOCAL_GOVERNANCE: '1',
  E2E_LOCAL_MVP_ACCEPTANCE: '1',
  E2E_LOCAL_MVP_JOURNEYS: '1',
  E2E_LOCAL_OUT: out,
  MVP_JOURNEY_SUITE_ID: 'mvp-t1-batch',
  MVP_JOURNEY_COMMIT_SHA: commitSha,
  MVP_JOURNEY_RUN_ID: runId,
  MVP_JOURNEY_API_DIGEST: digests.apiDigest,
  MVP_JOURNEY_WEB_DIGEST: digests.webDigest,
  MVP_JOURNEY_REPORT_PATH: reportPath,
};
const browserStatus = run(
  'pnpm',
  [
    'exec',
    'node',
    'scripts/e2e-local/e2e-local.mjs',
    'run',
    '--skip-build',
    '--',
    'tests/e2e/mvp-journeys/t1.spec.ts',
    '--reporter=line,./scripts/mvp-journey/evidence-reporter.mjs',
  ],
  env,
);
const verifierStatus = run('pnpm', [
  'exec',
  'node',
  'scripts/mvp-journey/verify-evidence.mjs',
  '--report',
  reportPath,
  '--suite',
  'mvp-t1-batch',
  '--commit-sha',
  commitSha,
  '--run-id',
  runId,
  '--api-digest',
  digests.apiDigest,
  '--web-digest',
  digests.webDigest,
]);
process.stdout.write(`T1 batch evidence: ${reportPath}\n`);
process.exitCode = browserStatus === 0 && verifierStatus === 0 ? 0 : 1;
