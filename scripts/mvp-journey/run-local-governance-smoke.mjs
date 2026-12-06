#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeArtifactDigests } from './artifact-digests.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
assert.ok(
  process.env.E2E_LOCAL_ADMIN_DATABASE_URL,
  'E2E_LOCAL_ADMIN_DATABASE_URL is required; its value is never printed',
);
const reportDirectory = mkdtempSync(join(tmpdir(), 'kingturf-m0-governance-'));
const out = resolve(process.env.E2E_LOCAL_OUT ?? join(reportDirectory, 'e2e-local'));
const reportPath = resolve(
  process.env.MVP_JOURNEY_REPORT_PATH ?? join(out, 'journey-evidence.json'),
);
assert.ok(
  !reportPath.startsWith(`${root}/`),
  'journey report must be written outside the repository',
);
assert.ok(
  reportPath.startsWith(`${out}/`),
  'journey report must be inside the E2E_LOCAL_OUT mount',
);
const runId = process.env.GITHUB_RUN_ID ?? `local-${randomUUID()}`;
const databaseName = `kingturf_test_m0_${randomUUID().replaceAll('-', '').slice(0, 8)}`;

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
const digestPath = join(reportDirectory, 'artifact-digests.json');
writeFileSync(digestPath, JSON.stringify(digests), { mode: 0o600, flag: 'wx' });

const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
assert.equal(sha.status, 0, 'could not identify checked out commit');
const commitSha = sha.stdout.trim();
const journeyEnv = {
  E2E_LOCAL_ADMIN_DATABASE_URL: process.env.E2E_LOCAL_ADMIN_DATABASE_URL,
  E2E_LOCAL_DATABASE: databaseName,
  E2E_LOCAL_GOVERNANCE: '1',
  E2E_LOCAL_MVP_ACCEPTANCE: '1',
  E2E_LOCAL_OUT: out,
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
    '--skip-seed',
    '--',
    'tests/e2e/mvp-governance-smoke.spec.ts',
    'tests/e2e/mvp-d1-workflow.spec.ts',
    '--reporter=line,./scripts/mvp-journey/evidence-reporter.mjs',
  ],
  journeyEnv,
);
const verifierStatus = run('pnpm', [
  'exec',
  'node',
  'scripts/mvp-journey/verify-evidence.mjs',
  '--report',
  reportPath,
  '--suite',
  'm0-governance-smoke',
  '--commit-sha',
  commitSha,
  '--run-id',
  runId,
  '--api-digest',
  digests.apiDigest,
  '--web-digest',
  digests.webDigest,
]);
process.stdout.write(`Evidence file: ${reportPath}\n`);
process.exitCode = browserStatus === 0 && verifierStatus === 0 ? 0 : 1;
