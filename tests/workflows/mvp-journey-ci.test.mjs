import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildSelection } from '../../scripts/mvp-journey/select-changed-suites.mjs';
import { evaluateRequiredJobs } from '../../scripts/mvp-journey/summarize-required-jobs.mjs';

const manifest = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../../scripts/mvp-journey/manifest.json', import.meta.url)),
    'utf8',
  ),
);
const baseSha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);

const m0Only = { ...manifest, enabledSuites: ['m0-governance-smoke'] };

function select(paths, selectionManifest = m0Only) {
  return buildSelection({ baseSha, headSha, paths, manifest: selectionManifest });
}

test('changed code has a nonempty mandatory M0 suite and transparent future journey gaps', () => {
  const selection = select(['apps/web/src/crm/controller.ts']);
  assert.deepEqual(selection.selectedSuites, ['m0-governance-smoke']);
  assert.deepEqual(selection.affectedDomains, ['lead-conversion']);
  assert.deepEqual(selection.selectedBatchSuites, []);
  assert.deepEqual(selection.selectedJourneyIds, []);
  assert.deepEqual(selection.suiteContractsNotYetEnabled, ['T1']);
  assert.equal(selection.changedPathCount, 1);
  assert.equal(selection.unclassifiedPathCount, 0);
});

test('enabled T1 PR batch is selected for its changed domain while M4 stays release-only', () => {
  const selection = buildSelection({
    baseSha,
    headSha,
    paths: ['apps/web/src/crm/controller.ts'],
    manifest,
  });
  assert.deepEqual(selection.selectedSuites, ['m0-governance-smoke', 'mvp-t1-batch']);
  assert.deepEqual(selection.selectedBatchSuites, ['mvp-t1-batch']);
  assert.deepEqual(selection.selectedJourneyIds, ['T1']);
  assert.deepEqual(selection.suiteContractsNotYetEnabled, []);
  assert.equal(manifest.releaseSuites.includes('mvp-t1-batch'), false);
  assert.equal(manifest.releaseSuites.includes('mvp-full'), true);
});

test('complete T1–T7 browser journeys have a bounded long budget while M0 keeps the default', () => {
  const driver = readFileSync(
    fileURLToPath(new URL('../../tests/e2e/journey-driver.ts', import.meta.url)),
    'utf8',
  );
  assert.match(driver, /if \(\/\^T\[1-7\]\$\/u\.test\(journeyId\)\)/u);
  assert.match(driver, /testInfo\.setTimeout\(8 \* 60_000\)/u);
  assert.match(driver, /page\.setDefaultTimeout\(10_000\)/u);
  assert.match(driver, /page\.setDefaultNavigationTimeout\(10_000\)/u);
  assert.doesNotMatch(driver, /testInfo\.setTimeout\([^)]*\)[\s\S]{0,120}M0-GOV-PEOPLE/u);

  const baseConfig = readFileSync(
    fileURLToPath(new URL('../../playwright.config.ts', import.meta.url)),
    'utf8',
  );
  assert.match(baseConfig, /retries:\s*0/u);
  assert.doesNotMatch(baseConfig, /^\s*timeout:/mu);
});

test('docs-only and no-diff selections remain explicit and never yield an empty checklist', () => {
  assert.equal(select(['docs/CI.md']).selectedSuites.length, 1);
  const noDiff = select([]);
  assert.deepEqual(noDiff.affectedDomains, ['manual-or-no-diff']);
  assert.equal(noDiff.selectedSuites.length, 1);
});

test('unknown paths fail closed to full quality while preserving all enabled browser suites', () => {
  const selection = select(['new-unmapped-risk-surface/file.ts']);
  assert.equal(selection.unclassifiedPathCount, 1);
  assert.equal(selection.fallback, 'full-quality-plus-all-enabled-suites');
  assert.deepEqual(selection.selectedSuites, ['m0-governance-smoke']);
});

test('unclassified changes run every currently enabled PR batch and mandatory check', () => {
  const selection = select(['new-unmapped-risk-surface/file.ts'], manifest);
  const registered = manifest.enabledSuites.filter((id) => manifest.suites[id].prBatch);
  assert.deepEqual(selection.selectedBatchSuites, registered);
  assert.deepEqual(selection.selectedSuites, [
    ...new Set([...manifest.mandatorySuites, ...registered]),
  ]);
});

test('cannot select an empty or missing required suite', () => {
  assert.throws(
    () =>
      select([], {
        enabledSuites: ['m0-governance-smoke'],
        mandatorySuites: ['m0-governance-smoke'],
        suites: {},
      }),
    /required suite m0-governance-smoke/,
  );
  assert.throws(
    () =>
      buildSelection({
        baseSha,
        headSha,
        paths: [],
        manifest: {
          enabledSuites: ['m0-governance-smoke'],
          mandatorySuites: ['m0-governance-smoke'],
          suites: { 'm0-governance-smoke': { journeys: [] } },
        },
      }),
    /required suite m0-governance-smoke/,
  );
  assert.throws(
    () => select([], { enabledSuites: [], suites: manifest.suites }),
    /enabled browser checklist is missing or empty/,
  );
});

test('enabled journey batches are selected from manifest coverage and include their dependency chain', () => {
  const journeys = manifest.suites['mvp-full'].journeys;
  const selectedManifest = {
    ...manifest,
    enabledSuites: ['m0-governance-smoke', 'mvp-t1-batch', 'mvp-t2-batch'],
    suites: {
      ...manifest.suites,
      'mvp-t2-batch': {
        prBatch: {
          journeyIds: ['T1', 'T2'],
          requires: ['T1'],
          runner: 'scripts/mvp-journey/run-local-t1-batch.mjs',
        },
        specs: ['tests/e2e/mvp-journeys/t1.spec.ts', 'tests/e2e/mvp-journeys/t2.spec.ts'],
        journeys: journeys.filter((journey) => ['T1', 'T2'].includes(journey.id)),
      },
    },
  };
  const result = select(['apps/api/src/manufacturing/production-orders.ts'], selectedManifest);
  assert.deepEqual(result.selectedBatchSuites, ['mvp-t2-batch']);
  assert.deepEqual(result.selectedJourneyIds, ['T1', 'T2']);
  assert.deepEqual(result.selectedBatchDependencies, { 'mvp-t2-batch': ['T1'] });
  assert.deepEqual(result.suiteContractsNotYetEnabled, []);
  assert.deepEqual(result.selectedSuites, ['m0-governance-smoke', 'mvp-t2-batch']);
});

test('account changes require the independent account batch without dropping governance', () => {
  for (const path of [
    'apps/api/src/security.ts',
    'apps/api/src/routes/auth.ts',
    'apps/web/src/profile-self-service.ts',
    'apps/web/src/crm/shell-frame.ts',
    'apps/web/src/shared/forms.ts',
    'packages/database/migrations/0104_credential_change_attempts.sql',
    'tests/e2e/account-self-service.spec.ts',
  ])
    assert.ok(select([path], manifest).selectedBatchSuites.includes('account-self-service'), path);

  const identity = select(['apps/api/src/routes/identity-access.ts'], manifest);
  assert.ok(identity.selectedBatchSuites.includes('mvp-t7-batch'));
  assert.ok(identity.selectedBatchSuites.includes('account-self-service'));
  assert.deepEqual(select(['docs/CI.md'], manifest).selectedBatchSuites, []);
});

test('an affected journey without an enabled covering batch remains an explicit blocker', () => {
  const result = select(['apps/api/src/manufacturing/production-orders.ts']);
  assert.deepEqual(result.suiteContractsNotYetEnabled, ['T2']);
});

function validGate() {
  return {
    quality: 'success',
    browser: 'success',
    selectionJob: 'success',
    journeyBatches: 'skipped',
    expectedHeadSha: headSha,
    checkedOutHeadSha: headSha,
    mandatorySuites: manifest.mandatorySuites,
    enabledSuites: m0Only.enabledSuites,
    suites: manifest.suites,
    selection: {
      schemaVersion: 1,
      headSha,
      changedPathCount: 1,
      changedPathDigest: 'c'.repeat(64),
      selectedSuites: ['m0-governance-smoke'],
      selectedBatchSuites: [],
      selectedBatchDependencies: {},
      selectedJourneyIds: [],
      affectedDomains: ['governance'],
      suiteContractsNotYetEnabled: [],
      unclassifiedPathCount: 0,
      fallback: 'full-quality-plus-selected-suites',
    },
  };
}

test('merged-tree aggregate accepts only successful required jobs bound to an explicit checklist', () => {
  assert.equal(evaluateRequiredJobs(validGate()).accepted, true);
});

test('merged-tree aggregate accepts an enabled dependency batch only after its job succeeds', () => {
  const enabledManifest = {
    ...manifest,
    enabledSuites: ['m0-governance-smoke', 'mvp-t1-batch'],
  };
  const selection = select(['apps/web/src/crm/controller.ts'], enabledManifest);
  assert.deepEqual(selection.suiteContractsNotYetEnabled, []);
  const input = validGate();
  input.journeyBatches = 'success';
  input.mandatorySuites = enabledManifest.mandatorySuites;
  input.enabledSuites = enabledManifest.enabledSuites;
  input.suites = enabledManifest.suites;
  input.selection = selection;
  assert.equal(evaluateRequiredJobs(input).accepted, true);
  input.journeyBatches = 'skipped';
  assert.equal(evaluateRequiredJobs(input).accepted, false);
});

test('successful matrix conclusion cannot stand in for verified account attempt evidence', () => {
  const selection = select(['apps/api/src/routes/auth.ts'], manifest);
  const input = {
    ...validGate(),
    selection,
    enabledSuites: manifest.enabledSuites,
    journeyBatches: 'success',
  };
  assert.equal(evaluateRequiredJobs(input).accepted, false);
  assert.equal(evaluateRequiredJobs({ ...input, accountEvidence: 'failure' }).accepted, false);
  assert.equal(evaluateRequiredJobs({ ...input, accountEvidence: 'success' }).accepted, true);
});

test('merged-tree aggregate blocks skipped/missing jobs, wrong tree, missing selection, and empty checklist', () => {
  for (const field of ['quality', 'browser', 'selectionJob']) {
    const input = validGate();
    input[field] = 'skipped';
    assert.equal(evaluateRequiredJobs(input).accepted, false);
  }
  const wrongTree = validGate();
  wrongTree.expectedHeadSha = 'd'.repeat(40);
  assert.equal(evaluateRequiredJobs(wrongTree).accepted, false);
  const noSelection = validGate();
  noSelection.selection = null;
  assert.equal(evaluateRequiredJobs(noSelection).accepted, false);
  const emptyChecklist = validGate();
  emptyChecklist.selection.selectedSuites = [];
  assert.equal(evaluateRequiredJobs(emptyChecklist).accepted, false);
  const unexpectedSuite = validGate();
  unexpectedSuite.selection.selectedSuites.push('mvp-full');
  assert.equal(evaluateRequiredJobs(unexpectedSuite).accepted, false);
  const missingBatch = validGate();
  missingBatch.selection.suiteContractsNotYetEnabled = ['T1'];
  assert.equal(evaluateRequiredJobs(missingBatch).accepted, false);
});

test('workflow leaves a 45-minute budget for the full quality command', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const quality = workflow.slice(
    workflow.indexOf('  quality:'),
    workflow.indexOf('  select-changes:'),
  );
  const minutes = quality.match(/^ {4}timeout-minutes: (\d+)/mu)?.[1];
  assert.ok(Number(minutes) >= 45);
  assert.match(quality, /run: pnpm ci:local/u);
});

test('candidate image runner resolves the local harness before input validation', () => {
  const runner = fileURLToPath(
    new URL('../../scripts/mvp-journey/run-candidate-image-smoke.mjs', import.meta.url),
  );
  const result = spawnSync(process.execPath, [runner], {
    env: { ...process.env, MVP_JOURNEY_COMMIT_SHA: '' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /MVP_JOURNEY_COMMIT_SHA must be 40 lowercase hex characters/u);
});

test('workflow wires unconditional report upload and an always-run aggregate check', () => {
  const workflow = readFileSync(
    fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url)),
    'utf8',
  );
  for (const [start, end, run] of [
    ['  m0-browser:', '  journey-batches:', 'run: pnpm journey:smoke:governance'],
    ['  journey-batches:', '  merge-tree-summary:', 'run: pnpm journey:batch:local'],
  ]) {
    const job = workflow.slice(workflow.indexOf(start), workflow.indexOf(end));
    const install = job.indexOf('pnpm install --frozen-lockfile');
    const resolveImage = job.indexOf('console.log(resolveImage())');
    const pull = job.indexOf('docker pull "$image"');
    assert.ok(
      install >= 0 && install < resolveImage && resolveImage < pull && pull < job.indexOf(run),
    );
  }
  assert.match(workflow, /m0-browser:/u);
  assert.match(workflow, /journey:smoke:governance/u);
  assert.match(workflow, /merge-tree-summary:/u);
  assert.match(workflow, /if:\s*always\(\)/u);
  assert.match(workflow, /MVP_JOURNEY_REPORT_PATH/u);
  assert.match(workflow, /if-no-files-found:\s*error/u);
  assert.match(workflow, /select-changes/u);
  assert.match(workflow, /journey-batches:/u);
  assert.match(workflow, /fromJSON\(needs\.select-changes\.outputs\.batch_suites\)/u);
  assert.match(workflow, /NEEDS_JOURNEY_BATCHES_RESULT/u);
  const release = readFileSync(
    fileURLToPath(new URL('../../.github/workflows/release.yml', import.meta.url)),
    'utf8',
  );
  for (const [start, end, installed, run] of [
    ['  verify:', '  m4-viewport:', 'pnpm ci:local', 'run-release-control-candidate.sh'],
    [
      '  m4-viewport:',
      '  m4-report:',
      'pnpm install --frozen-lockfile',
      'run-release-control-candidate.sh',
    ],
  ]) {
    const job = release.slice(release.indexOf(start), release.indexOf(end));
    const install = job.indexOf(installed);
    const resolveImage = job.indexOf('console.log(resolveImage())');
    const pull = job.indexOf('docker pull "$image"');
    assert.ok(
      install >= 0 && install < resolveImage && resolveImage < pull && pull < job.indexOf(run),
    );
  }
  const controlRunner = readFileSync(
    new URL('../../scripts/mvp-journey/run-release-control-candidate.sh', import.meta.url),
    'utf8',
  );
  assert.match(
    controlRunner,
    /git -C "\$control_root" show "\$control_sha:scripts\/mvp-journey\/run-candidate-image-smoke.mjs"/u,
  );
  assert.match(controlRunner, /git diff --quiet HEAD --/u);
  assert.doesNotMatch(release, /^\s*cache:\s*pnpm\s*$/mu);
  assert.doesNotMatch(release, /actions\/cache@/u);
  assert.match(release, /actions\/upload-artifact@v4/u);
  assert.match(release, /actions\/download-artifact@v4/u);
  assert.match(release, /needs\.build\.outputs\.api_digest/u);
  assert.match(release, /needs\.build\.outputs\.web_digest/u);
  assert.match(release, /if-no-files-found:\s*error/u);
  assert.match(release, /MVP_JOURNEY_SUITE_ID: mvp-full/u);
  const verifyJob = release.slice(release.indexOf('  verify:'), release.indexOf('  m4-viewport:'));
  assert.match(verifyJob, /rehearse_0082_migration_prefix\.sh/u);
  assert.match(verifyJob, /rehearse_runtime_alerts\.sh/u);
  assert.match(verifyJob, /bind_candidate_rehearsals\.py/u);
  assert.match(verifyJob, /compatible R evidence to this B\/R\/C candidate run/u);
  assert.match(verifyJob, /--recovery-dir "\$RUNNER_TEMP\/recovery-bundle\/compatible-recovery"/u);
  assert.match(verifyJob, /PREFIX_SHA: \$\{\{ needs\.build\.outputs\.prefix_sha \}\}/u);
  assert.match(
    verifyJob,
    /name: candidate-rehearsals-\$\{\{ needs\.validate\.outputs\.commit_sha \}\}-\$\{\{ github\.run_id \}\}/u,
  );
  assert.match(
    verifyJob,
    /--control-sha "\$CONTROL_SHA"[\s\S]*--run-id "\$GITHUB_RUN_ID"[\s\S]*--api-digest "\$API_DIGEST"[\s\S]*--web-digest "\$WEB_DIGEST"/u,
  );
  assert.match(verifyJob, /"\$API_IMAGE_REF" "\$RELEASE_SHA"/u);
  const viewportJob = release.slice(
    release.indexOf('  m4-viewport:'),
    release.indexOf('  m4-report:'),
  );
  assert.match(
    viewportJob,
    /needs: \[validate, build\]/u,
    'viewport runs must be parallel to source quality',
  );
  assert.match(viewportJob, /matrix:\s+viewport: \[desktop, mobile\]/u);
  assert.match(
    viewportJob,
    /services:\s+postgres:/u,
    'each viewport matrix job needs its own PG service',
  );
  assert.match(
    viewportJob,
    /MVP_JOURNEY_COMMIT_SHA: \$\{\{ needs\.validate\.outputs\.commit_sha \}\}/u,
  );
  assert.match(viewportJob, /MVP_JOURNEY_RUN_ID: \$\{\{ github\.run_id \}\}/u);
  assert.match(
    viewportJob,
    /MVP_JOURNEY_API_DIGEST: \$\{\{ needs\.build\.outputs\.api_digest \}\}/u,
  );
  assert.match(
    viewportJob,
    /MVP_JOURNEY_WEB_DIGEST: \$\{\{ needs\.build\.outputs\.web_digest \}\}/u,
  );
  assert.match(viewportJob, /mvp-m4-\$\{\{ matrix\.viewport \}\}-/u);
  const reportJob = release.slice(release.indexOf('  m4-report:'), release.indexOf('  deploy:'));
  assert.match(reportJob, /needs: \[validate, build, verify, m4-viewport\]/u);
  assert.match(
    reportJob,
    /node \.release-control\/scripts\/mvp-journey\/aggregate-viewports\.mjs/u,
  );
  assert.match(
    reportJob,
    /node \.release-control\/scripts\/mvp-journey\/verify-m4-release-report\.mjs/u,
  );
  assert.match(reportJob, /path: \.release-control/u);
  assert.match(reportJob, /--output \.candidate/u);
  assert.match(
    reportJob,
    /--manifest "\$GITHUB_WORKSPACE\/\.candidate\/scripts\/mvp-journey\/manifest\.json"/u,
  );
  assert.match(reportJob, /journey\/viewport cases/iu);
  assert.match(reportJob, /report_sha256: \$\{\{ steps\.bind\.outputs\.report_sha256 \}\}/u);
  const deployJob = release.slice(release.indexOf('  deploy:'), release.indexOf('  post:'));
  assert.match(
    deployJob,
    /needs: \[validate, build, verify, m4-viewport, m4-report, account-self-service-report\]/u,
  );
  assert.match(
    deployJob,
    /name: mvp-m4-report-\$\{\{ needs\.validate\.outputs\.commit_sha \}\}-\$\{\{ github\.run_id \}\}/u,
  );
  assert.match(deployJob, /verify-m4-release-report\.mjs/u);
  assert.match(
    deployJob,
    /candidate-rehearsals-\$\{\{ needs\.validate\.outputs\.commit_sha \}\}-\$\{\{ github\.run_id \}\}/u,
  );
  assert.match(deployJob, /bind_candidate_rehearsals\.py/u);
  assert.match(
    deployJob,
    /--recovery-dir "\$RUNNER_TEMP\/approved-bundle\/extracted\/compatible-recovery"/u,
  );
  assert.match(
    deployJob,
    /needs: \[validate, build, verify, m4-viewport, m4-report, account-self-service-report\]/u,
    'candidate migration/runtime rehearsal in verify must gate deploy',
  );
  assert.match(
    deployJob,
    /--manifest "\$GITHUB_WORKSPACE\/\.candidate\/scripts\/mvp-journey\/manifest\.json"/u,
  );
  assert.doesNotMatch(
    deployJob,
    /node \.candidate\/scripts\/mvp-journey\/verify-m4-release-report\.mjs/u,
    'deploy must use the immutable control verifier, not candidate-owned verification logic',
  );
  const m4VerificationIndex = deployJob.indexOf(
    'Reverify M4 bytes and all 14 cases before production access',
  );
  const productionReadIndex = deployJob.indexOf('Read production migration registry (read-only)');
  const candidateVerificationIndex = deployJob.indexOf(
    'Reverify migration prefix and runtime recovery bindings before production access',
  );
  assert.notEqual(m4VerificationIndex, -1, 'deploy must have the M4 release gate');
  assert.notEqual(productionReadIndex, -1, 'deploy must retain its production registry gate');
  assert.notEqual(
    candidateVerificationIndex,
    -1,
    'deploy must reverify B/R/C-bound rehearsal evidence',
  );
  assert.ok(
    m4VerificationIndex < productionReadIndex,
    'M4 summary verification must precede every production SSH step',
  );
  assert.ok(
    candidateVerificationIndex < productionReadIndex,
    'candidate migration/runtime binding must precede every production SSH step',
  );
  const postJob = release.slice(release.indexOf('  post:'));
  assert.match(postJob, /m4ReportSha256/iu);
  assert.match(postJob, /candidateRehearsalSha256/iu);
  assert.match(postJob, /compatibleRecoverySha/iu);
  assert.match(postJob, /release-verification-receipt-/u);
  assert.match(postJob, /M4_REPORT_SHA256/u);
  assert.match(postJob, /CANDIDATE_REHEARSAL_SHA256/u);
  assert.match(reportJob, /controlSha/u, 'M4 sidecar must bind the immutable release control B');
  assert.match(deployJob, /--control-sha "\$RELEASE_CONTROL_SHA"/u);
  assert.doesNotMatch(
    release,
    /MVP_JOURNEY_RELEASE_GATE/u,
    'do not bypass the manifest release gate',
  );
  assert.ok(
    manifest.mandatorySuites.every((suiteId) => manifest.enabledSuites.includes(suiteId)),
    'all mandatory suites must be enabled',
  );
  assert.ok(manifest.enabledSuites.length > 0);
  assert.ok(manifest.releaseSuites.includes('mvp-full'));
  assert.ok(manifest.suites['mvp-full'].roles.length > 0);
  assert.equal(
    new Set(manifest.suites['mvp-full'].roles).size,
    manifest.suites['mvp-full'].roles.length,
  );
  assert.deepEqual(
    manifest.suites['mvp-t1-batch'].journeys.map((journey) => journey.id),
    ['T1'],
    'the isolated T1 batch must not claim the complete T1–T7 suite',
  );
  assert.equal(manifest.releaseSuites.includes('mvp-t1-batch'), false);
  assert.match(
    readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'),
    /journey:t1:local/u,
  );
  const t1Runner = readFileSync(
    fileURLToPath(new URL('../../scripts/mvp-journey/run-local-t1-batch.mjs', import.meta.url)),
    'utf8',
  );
  assert.match(t1Runner, /run-local-dependency-batch\.mjs/u);
  assert.match(t1Runner, /mvp-t1-batch/u);
  const dependencyRunner = readFileSync(
    fileURLToPath(
      new URL('../../scripts/mvp-journey/run-local-dependency-batch.mjs', import.meta.url),
    ),
    'utf8',
  );
  assert.match(dependencyRunner, /planLocalDependencyBatch\(manifest,/u);
  assert.match(dependencyRunner, /for \(const viewport of viewports\)/u);
  assert.match(dependencyRunner, /E2E_LOCAL_DATABASE: databaseName/u);
  assert.match(dependencyRunner, /kingturf_test_gov_mvp_t\$\{target\}_/u);
});

test('runner temp paths are evaluated inside steps after a runner is assigned', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const release = readFileSync(
    new URL('../../.github/workflows/release.yml', import.meta.url),
    'utf8',
  );
  for (const source of [workflow, release]) {
    for (const block of source.matchAll(/^ {4}env:\n((?: {6}.*\n)+)/gmu)) {
      assert.doesNotMatch(block[1], /\$\{\{\s*runner\./u);
    }
  }
});
