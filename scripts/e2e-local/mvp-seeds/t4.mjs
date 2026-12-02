import assert from 'node:assert/strict';

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/iu;
const safeRunId = (runId) =>
  String(runId)
    .replaceAll(/[^A-Za-z0-9-]/gu, '')
    .slice(-24);

/** T4 fixtures are labels/anchors only; invoices, payments, orders and allocations are UI/API writes. */
export async function seedMvpJourneyFixture(database, { companyId, runId, suiteId }) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T4 requires explicit opt-in');
  assert.equal(suiteId, 'mvp-full', 'T4 is release-suite-only');
  assert.match(companyId, UUID);
  const target = await database.query('SELECT current_database() AS name');
  const databaseName = target.rows[0]?.name;
  const viewportId =
    databaseName === 'kingturf_test_gov_mvp_desktop'
      ? 'desktop'
      : databaseName === 'kingturf_test_gov_mvp_mobile'
        ? 'mobile'
        : null;
  assert.ok(viewportId, 'T4 requires an exact disposable viewport database');
  return {
    [viewportId]: {
      companyId,
      viewportId,
      targetOrderNumber: `SO-T1-${safeRunId(runId)}-${viewportId}`,
      legacyInvoiceNumber: `T4-OLD-${safeRunId(runId)}-${viewportId}`,
      targetInvoiceNumber: `T4-TARGET-${safeRunId(runId)}-${viewportId}`,
      creditSaleInvoiceNumber: `T4-CREDIT-${safeRunId(runId)}-${viewportId}`,
      foreignCurrencyReference: `T4-FOREIGN-${safeRunId(runId)}-${viewportId}`,
    },
  };
}
