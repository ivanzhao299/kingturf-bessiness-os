import assert from 'node:assert/strict';
import { test } from 'node:test';
import { combineViewportBatchReports, planLocalDependencyBatch } from './local-batch-contract.mjs';

const viewports = [
  { id: 'desktop', width: 1440, height: 900 },
  { id: 'mobile', width: 390, height: 844 },
];

function manifestFor(count = 3) {
  const journeys = Array.from({ length: count }, (_, index) => ({
    id: `T${index + 1}`,
    steps: [],
  }));
  return {
    enabledSuites: [`mvp-t${count}-batch`],
    viewports,
    suites: {
      [`mvp-t${count}-batch`]: {
        prBatch: { journeyIds: journeys.map(({ id }) => id) },
        journeys,
        specs: journeys.map(({ id }) => `tests/e2e/mvp-journeys/${id.toLowerCase()}.spec.ts`),
      },
    },
  };
}

test('local batch plan requires the ordered full T1..TN prefix and every spec', () => {
  const manifest = manifestFor();
  assert.deepEqual(planLocalDependencyBatch(manifest, 'mvp-t3-batch').journeyIds, [
    'T1',
    'T2',
    'T3',
  ]);
  const reversed = manifestFor();
  reversed.suites['mvp-t3-batch'].journeys.reverse();
  assert.throws(() => planLocalDependencyBatch(reversed, 'mvp-t3-batch'), /prefix in order/u);
  const missingSpec = manifestFor();
  missingSpec.suites['mvp-t3-batch'].specs.pop();
  assert.throws(() => planLocalDependencyBatch(missingSpec, 'mvp-t3-batch'), /missing the T3/u);
  const extraSpec = manifestFor();
  extraSpec.suites['mvp-t3-batch'].specs.push('tests/e2e/mvp-journeys/t4.spec.ts');
  assert.throws(() => planLocalDependencyBatch(extraSpec, 'mvp-t3-batch'), /only the manifest/u);
});

test('disabled suite can be planned only through explicit local acceptance override', () => {
  const manifest = manifestFor(1);
  manifest.enabledSuites = [];
  assert.throws(() => planLocalDependencyBatch(manifest, 'mvp-t1-batch'), /not enabled/u);
  assert.deepEqual(
    planLocalDependencyBatch(manifest, 'mvp-t1-batch', { allowDisabled: true }).journeyIds,
    ['T1'],
  );
});

test('viewport reports combine only with identical candidate and exact viewport identity', () => {
  const candidate = {
    commitSha: 'a'.repeat(40),
    runId: 'local-abcd',
    apiDigest: `sha256:${'b'.repeat(64)}`,
    webDigest: `sha256:${'c'.repeat(64)}`,
    manifestSha256: 'd'.repeat(64),
  };
  const reports = viewports.map((viewport) => ({
    suiteId: 'mvp-t1-batch',
    candidate,
    journeys: [
      {
        journeyId: 'T1',
        viewportId: viewport.id,
        innerWidth: viewport.width,
        innerHeight: viewport.height,
      },
    ],
  }));
  const combined = combineViewportBatchReports({
    suiteId: 'mvp-t1-batch',
    journeyIds: ['T1'],
    viewports,
    candidate,
    reports,
  });
  assert.equal(combined.journeys.length, 2);
  const badCandidate = structuredClone(reports);
  badCandidate[1].candidate.runId = 'local-other';
  assert.throws(
    () =>
      combineViewportBatchReports({
        suiteId: 'mvp-t1-batch',
        journeyIds: ['T1'],
        viewports,
        candidate,
        reports: badCandidate,
      }),
    /candidate identity is stale/u,
  );
  const wrongViewport = structuredClone(reports);
  wrongViewport[1].journeys[0].viewportId = 'desktop';
  assert.throws(
    () =>
      combineViewportBatchReports({
        suiteId: 'mvp-t1-batch',
        journeyIds: ['T1'],
        viewports,
        candidate,
        reports: wrongViewport,
      }),
    /foreign or incorrectly sized viewport/u,
  );
});
