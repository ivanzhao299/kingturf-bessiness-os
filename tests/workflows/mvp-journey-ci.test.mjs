import assert from 'node:assert/strict';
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

function select(paths, selectionManifest = manifest) {
  return buildSelection({ baseSha, headSha, paths, manifest: selectionManifest });
}

test('changed code has a nonempty mandatory M0 suite and transparent future journey gaps', () => {
  const selection = select(['apps/web/src/crm/controller.ts']);
  assert.deepEqual(selection.selectedSuites, ['m0-governance-smoke']);
  assert.deepEqual(selection.affectedDomains, ['lead-conversion']);
  assert.deepEqual(selection.suiteContractsNotYetEnabled, ['T1']);
  assert.equal(selection.changedPathCount, 1);
  assert.equal(selection.unclassifiedPathCount, 0);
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

test('cannot select an empty or missing required suite', () => {
  assert.throws(
    () => select([], { enabledSuites: ['m0-governance-smoke'], suites: {} }),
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

function validGate() {
  return {
    quality: 'success',
    browser: 'success',
    selectionJob: 'success',
    expectedHeadSha: headSha,
    checkedOutHeadSha: headSha,
    enabledSuites: ['m0-governance-smoke'],
    selection: {
      schemaVersion: 1,
      headSha,
      changedPathCount: 1,
      changedPathDigest: 'c'.repeat(64),
      selectedSuites: ['m0-governance-smoke'],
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
});

test('workflow wires unconditional report upload and an always-run aggregate check', () => {
  const workflow = readFileSync(
    fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url)),
    'utf8',
  );
  assert.match(workflow, /m0-browser:/u);
  assert.match(workflow, /journey:smoke:governance/u);
  assert.match(workflow, /merge-tree-summary:/u);
  assert.match(workflow, /if:\s*always\(\)/u);
  assert.match(workflow, /MVP_JOURNEY_REPORT_PATH/u);
  assert.match(workflow, /if-no-files-found:\s*error/u);
  assert.match(workflow, /select-changes/u);
  const release = readFileSync(
    fileURLToPath(new URL('../../.github/workflows/release.yml', import.meta.url)),
    'utf8',
  );
  assert.match(release, /journey:candidate-images/u);
  assert.match(release, /needs\.build\.outputs\.api_digest/u);
  assert.match(release, /needs\.build\.outputs\.web_digest/u);
  assert.match(release, /if-no-files-found:\s*error/u);
  assert.match(release, /T1–T7 business journeys remain disabled/u);
  assert.match(release, /MVP_JOURNEY_SUITE_ID: mvp-full/u);
  assert.match(release, /Run M4 T1–T7 in an isolated desktop database/u);
  assert.match(release, /needs: \[validate, build, verify\]/u);
  assert.match(release, /MVP_JOURNEY_VIEWPORT: desktop/u);
  assert.match(release, /MVP_JOURNEY_VIEWPORT: mobile/u);
  assert.match(release, /aggregate-viewports\.mjs/u);
  assert.deepEqual(manifest.enabledSuites, ['m0-governance-smoke']);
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
  assert.match(t1Runner, /E2E_LOCAL_DATABASE: 'kingturf_test_gov_mvp'/u);
  assert.match(t1Runner, /mvp-t1-batch/u);
});
