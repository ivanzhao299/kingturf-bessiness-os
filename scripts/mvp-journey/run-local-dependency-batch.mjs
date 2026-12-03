#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeArtifactDigests } from './artifact-digests.mjs';
import {
  combineViewportBatchReports,
  planLocalDependencyBatch,
  shouldAggregateViewportBatch,
} from './local-batch-contract.mjs';

const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
const suiteId = process.env.MVP_JOURNEY_SUITE_ID ?? '';
const localOverride = process.env.MVP_JOURNEY_LOCAL_ACCEPTANCE === '1';
assert.ok(
  !localOverride ||
    (process.env.E2E_LOCAL_MVP_ACCEPTANCE === '1' &&
      process.env.E2E_LOCAL_MVP_JOURNEYS === '1' &&
      Boolean(process.env.E2E_LOCAL_ADMIN_DATABASE_URL)),
  'disabled-suite override requires explicit local acceptance and disposable database mode',
);
const {
  suite,
  journeyIds: expectedIds,
  target,
  viewports,
} = planLocalDependencyBatch(manifest, suiteId, { allowDisabled: localOverride });
assert.ok(
  process.env.E2E_LOCAL_ADMIN_DATABASE_URL,
  'E2E_LOCAL_ADMIN_DATABASE_URL is required; its value is never printed',
);

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const out = resolve(process.env.E2E_LOCAL_OUT ?? `/tmp/kingturf-mvp-${suiteId}-${randomUUID()}`);
assert.ok(!out.startsWith(`${root}/`), 'journey artifacts must be outside the repository');
mkdirSync(out, { recursive: true, mode: 0o700 });
const reportPath = join(out, 'journey-evidence.json');
assert.ok(!existsSync(reportPath), 'journey report path already exists');
const runId = process.env.MVP_JOURNEY_RUN_ID ?? `local-${randomUUID()}`;
assert.match(runId, /^(?:[0-9]{1,20}|local-[a-z0-9-]{1,48})$/u, 'journey run ID is invalid');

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
const manifestSha256 = createHash('sha256')
  .update(readFileSync(new URL('./manifest.json', import.meta.url)))
  .digest('hex');
const candidate = {
  commitSha,
  runId,
  apiDigest: digests.apiDigest,
  webDigest: digests.webDigest,
  manifestSha256,
};
const reports = [];
let browserFailed = false;

for (const viewport of viewports) {
  const databaseToken = randomBytes(6).toString('hex');
  const databaseName = `kingturf_test_gov_mvp_t${target}_${databaseToken}_${viewport.id}`;
  const viewportOut = join(out, viewport.id);
  const viewportReport = join(viewportOut, 'journey-evidence.json');
  mkdirSync(viewportOut, { recursive: true, mode: 0o700 });
  assert.ok(!existsSync(viewportReport), `${viewport.id} report path already exists`);
  const env = {
    E2E_LOCAL_ADMIN_DATABASE_URL: process.env.E2E_LOCAL_ADMIN_DATABASE_URL,
    E2E_LOCAL_DATABASE: databaseName,
    E2E_LOCAL_GOVERNANCE: '1',
    E2E_LOCAL_MVP_ACCEPTANCE: '1',
    E2E_LOCAL_MVP_JOURNEYS: '1',
    E2E_LOCAL_OUT: viewportOut,
    MVP_JOURNEY_SUITE_ID: suiteId,
    MVP_JOURNEY_VIEWPORT: viewport.id,
    MVP_JOURNEY_COMMIT_SHA: commitSha,
    MVP_JOURNEY_RUN_ID: runId,
    MVP_JOURNEY_API_DIGEST: digests.apiDigest,
    MVP_JOURNEY_WEB_DIGEST: digests.webDigest,
    MVP_JOURNEY_REPORT_PATH: viewportReport,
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
      ...suite.specs,
      '--reporter=line,./scripts/mvp-journey/evidence-reporter.mjs',
    ],
    env,
  );
  if (browserStatus !== 0) browserFailed = true;
  if (!existsSync(viewportReport)) {
    browserFailed = true;
    continue;
  }
  const report = JSON.parse(readFileSync(viewportReport, 'utf8'));
  assert.equal(report.suiteId, suiteId, `${viewport.id} report uses another suite`);
  assert.deepEqual(report.candidate, candidate, `${viewport.id} candidate identity is stale`);
  reports.push(report);
}

if (shouldAggregateViewportBatch({ browserFailed, reports, viewports })) {
  const combined = combineViewportBatchReports({
    suiteId,
    journeyIds: expectedIds,
    viewports,
    candidate,
    reports,
  });
  writeFileSync(reportPath, `${JSON.stringify(combined, null, 2)}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
} else {
  browserFailed = true;
}

let verifierStatus = 1;
if (existsSync(reportPath)) {
  verifierStatus = run('pnpm', [
    'exec',
    'node',
    'scripts/mvp-journey/verify-evidence.mjs',
    '--report',
    reportPath,
    '--suite',
    suiteId,
    '--commit-sha',
    commitSha,
    '--run-id',
    runId,
    '--api-digest',
    digests.apiDigest,
    '--web-digest',
    digests.webDigest,
  ]);
}
process.stdout.write(
  existsSync(reportPath)
    ? `${suiteId} local dependency batch evidence: ${reportPath}\n`
    : `${suiteId} browser batch failed; no aggregate evidence was emitted. Raw viewport artifacts: ${out}\n`,
);
process.exitCode = browserFailed || verifierStatus !== 0 ? 1 : 0;
