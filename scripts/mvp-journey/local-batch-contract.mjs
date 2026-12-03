import assert from 'node:assert/strict';

export function planLocalDependencyBatch(manifest, suiteId, { allowDisabled = false } = {}) {
  const match = /^mvp-t([1-7])-batch$/u.exec(suiteId);
  assert.ok(match, 'MVP_JOURNEY_SUITE_ID must identify an enabled dependency batch');
  assert.ok(
    allowDisabled || manifest.enabledSuites.includes(suiteId),
    'journey batch suite is not enabled',
  );
  const suite = manifest.suites[suiteId];
  assert.ok(suite?.prBatch, 'selected suite has no PR batch contract');
  assert.ok(Array.isArray(suite.specs) && suite.specs.length > 0, 'batch has no registered specs');
  assert.ok(
    Array.isArray(suite.journeys) && suite.journeys.length > 0,
    'batch has no journey contracts',
  );
  const target = Number(match[1]);
  const journeyIds = Array.from({ length: target }, (_, index) => `T${index + 1}`);
  assert.deepEqual(
    suite.journeys.map((journey) => journey.id),
    journeyIds,
    'dependency batch must run the complete manifest T1..TN journey prefix in order',
  );
  assert.deepEqual(
    suite.prBatch.journeyIds,
    journeyIds,
    'batch coverage must match the manifest journey prefix',
  );
  for (const journeyId of journeyIds)
    assert.ok(
      suite.specs.includes(`tests/e2e/mvp-journeys/${journeyId.toLowerCase()}.spec.ts`),
      `${suiteId} is missing the ${journeyId} browser spec`,
    );
  assert.deepEqual(
    suite.specs,
    journeyIds.map((journeyId) => `tests/e2e/mvp-journeys/${journeyId.toLowerCase()}.spec.ts`),
    'batch specs must contain only the manifest T1..TN dependency prefix in order',
  );
  assert.ok(Array.isArray(manifest.viewports) && manifest.viewports.length > 0);
  return { suite, journeyIds, target, viewports: manifest.viewports };
}

export function shouldAggregateViewportBatch({ browserFailed, reports, viewports }) {
  return !browserFailed && reports.length === viewports.length;
}

export function combineViewportBatchReports({
  suiteId,
  journeyIds,
  viewports,
  candidate,
  reports,
}) {
  assert.equal(reports.length, viewports.length, 'every manifest viewport needs its own report');
  const journeys = [];
  for (const [index, viewport] of viewports.entries()) {
    const report = reports[index];
    assert.ok(report, `${viewport.id} report is missing`);
    assert.equal(report.suiteId, suiteId, `${viewport.id} report uses another suite`);
    assert.deepEqual(report.candidate, candidate, `${viewport.id} candidate identity is stale`);
    assert.equal(report.journeys.length, journeyIds.length, `${viewport.id} report is incomplete`);
    assert.deepEqual(
      report.journeys.map((journey) => journey.journeyId),
      journeyIds,
      `${viewport.id} report journeys must follow T1..TN order`,
    );
    assert.ok(
      report.journeys.every(
        (journey) =>
          journey.viewportId === viewport.id &&
          journey.innerWidth === viewport.width &&
          journey.innerHeight === viewport.height,
      ),
      `${viewport.id} report contains a foreign or incorrectly sized viewport`,
    );
    journeys.push(...report.journeys);
  }
  return { schemaVersion: 1, suiteId, candidate, journeys };
}
