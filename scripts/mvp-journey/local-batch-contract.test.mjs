import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  combineViewportBatchReports,
  planLocalDependencyBatch,
  shouldAggregateViewportBatch,
} from './local-batch-contract.mjs';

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

test('manifest registers every ordered dependency batch and enables the accepted prefix', () => {
  const manifestPath = fileURLToPath(new URL('./manifest.json', import.meta.url));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const fullRoles = new Set(manifest.suites['mvp-full'].roles);
  const acceptedThrough = 7;

  for (let target = 1; target <= 7; target += 1) {
    const suiteId = `mvp-t${target}-batch`;
    const suite = manifest.suites[suiteId];
    assert.ok(suite, `${suiteId} must be explicitly registered`);
    assert.deepEqual(
      suite.journeys.map(({ id }) => id),
      Array.from({ length: target }, (_, index) => `T${index + 1}`),
      `${suiteId} must include the complete dependency prefix`,
    );
    assert.deepEqual(
      suite.journeys,
      manifest.suites['mvp-full'].journeys.slice(0, target),
      `${suiteId} must not drift from the release journey definitions`,
    );
    assert.deepEqual(
      suite.prBatch.journeyIds,
      suite.journeys.map(({ id }) => id),
    );
    assert.deepEqual(
      suite.prBatch.requires,
      Array.from({ length: target - 1 }, (_, index) => `T${index + 1}`),
      `${suiteId} must declare every prior journey as a dependency`,
    );
    assert.deepEqual(
      suite.specs,
      suite.journeys.map(({ id }) => `tests/e2e/mvp-journeys/${id.toLowerCase()}.spec.ts`),
    );
    const expectedRoles = manifest.suites['mvp-full'].roles.filter((role) =>
      suite.journeys.some((journey) =>
        journey.steps.some((step) => step.actorRoles?.includes(role)),
      ),
    );
    assert.ok(
      expectedRoles.every((role) => suite.roles.includes(role)),
      `${suiteId} role roster must cover every actor in its prefix`,
    );
    assert.equal(new Set(suite.roles).size, suite.roles.length, `${suiteId} roles must be unique`);
    assert.equal(
      suite.prBatch.runner,
      target === 1
        ? 'scripts/mvp-journey/run-local-t1-batch.mjs'
        : 'scripts/mvp-journey/run-local-dependency-batch.mjs',
    );
    assert.equal(manifest.enabledSuites.includes(suiteId), target <= acceptedThrough);
    assert.equal(manifest.releaseSuites.includes(suiteId), false);
    for (const journey of suite.journeys)
      for (const step of journey.steps)
        for (const role of step.actorRoles ?? []) {
          assert.ok(fullRoles.has(role), `${suiteId} uses a role absent from mvp-full: ${role}`);
          assert.ok(suite.roles.includes(role), `${suiteId} omits actor role ${role}`);
        }
    if (target <= acceptedThrough) {
      assert.deepEqual(
        planLocalDependencyBatch(manifest, suiteId).journeyIds,
        suite.prBatch.journeyIds,
      );
    } else {
      assert.throws(
        () => planLocalDependencyBatch(manifest, suiteId),
        /not enabled/u,
        `${suiteId} must remain fail-closed until its batch is actually accepted`,
      );
    }
  }

  assert.deepEqual(manifest.releaseSuites, [
    'm0-governance-smoke',
    'mvp-full',
    'mvp-j04-specialty',
    'account-self-service',
  ]);
  const account = manifest.suites['account-self-service'];
  assert.equal(account.prBatch.runner, 'scripts/mvp-journey/run-local-account-batch.mjs');
  assert.deepEqual(account.prBatch.journeyIds, ['A01', 'A02', 'A03', 'A04', 'A05']);
  assert.deepEqual(
    account.journeys.map(({ id }) => id),
    account.prBatch.journeyIds,
  );
  assert.ok(manifest.releaseSuites.every((suiteId) => manifest.enabledSuites.includes(suiteId)));
  assert.equal(manifest.suites['mvp-full'].journeys.length, 7);
  assert.equal(manifest.suites['mvp-full'].specs.length, 7);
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

test('failed or incomplete browser batches never enter the evidence aggregation path', () => {
  assert.equal(
    shouldAggregateViewportBatch({ browserFailed: false, reports: [{}, {}], viewports }),
    true,
  );
  assert.equal(
    shouldAggregateViewportBatch({ browserFailed: true, reports: [{}, {}], viewports }),
    false,
  );
  assert.equal(
    shouldAggregateViewportBatch({ browserFailed: false, reports: [{}], viewports }),
    false,
  );
});

test('every T1 suite requires two area-specific cost decisions and the intervening recalculation', () => {
  const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
  for (const [suiteId, suite] of Object.entries(manifest.suites)) {
    const commercial = suite.journeys.find(({ id }) => id === 'T1');
    if (!commercial) continue;
    const start = commercial.steps.findIndex(({ id }) => id === 'cost.calculate');
    assert.notEqual(start, -1, suiteId);
    const steps = commercial.steps.slice(start, start + 4);
    assert.deepEqual(
      steps.map(({ id }) => id),
      [
        'cost.calculate',
        'cost.decision.create',
        'cost.calculate-approval',
        'cost.decision.create-approval',
      ],
      suiteId,
    );
    for (const step of steps) {
      assert.deepEqual(step.outcomes, ['committed'], suiteId);
      assert.deepEqual(step.actorRoles, ['KT_COST_ANALYST'], suiteId);
      assert.notEqual(step.requireReceipt, false, suiteId);
      assert.ok(step.requiredAssertionNames?.length, suiteId);
    }
  }
});
