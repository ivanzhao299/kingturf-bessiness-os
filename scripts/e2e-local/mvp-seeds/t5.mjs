import assert from 'node:assert/strict';

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/iu;
const safeRunId = (runId) =>
  String(runId)
    .replaceAll(/[^A-Za-z0-9-]/gu, '')
    .slice(-24);

/** T5 uses the real T1/T2/T3 objects; this seeder only provides stable identifiers. */
export async function seedMvpJourneyFixture(database, { companyId, runId, suiteId }) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T5 requires explicit opt-in');
  assert.equal(suiteId, 'mvp-full', 'T5 is release-suite-only');
  assert.match(companyId, UUID);
  const result = await database.query('SELECT current_database() AS name');
  const viewportId =
    result.rows[0]?.name === 'kingturf_test_gov_mvp_desktop'
      ? 'desktop'
      : result.rows[0]?.name === 'kingturf_test_gov_mvp_mobile'
        ? 'mobile'
        : null;
  assert.ok(viewportId, 'T5 requires an exact disposable viewport database');
  const suffix = `${safeRunId(runId)}-${viewportId}`;
  return {
    [viewportId]: {
      companyId,
      viewportId,
      workOrderNumber: `WO-T2-${suffix}`,
      salesOrderNumber: `SO-T1-${suffix}`,
    },
  };
}
