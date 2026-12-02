import assert from 'node:assert/strict';
import { expectedJourneyDatabase, journeyIdsForSuite } from './suite-id.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/iu;
const safeRunId = (runId) =>
  String(runId)
    .replaceAll(/[^A-Za-z0-9-]/gu, '')
    .slice(-24);

/** T4 fixtures are labels/anchors only; invoices, payments, orders and allocations are UI/API writes. */
export async function seedMvpJourneyFixture(
  database,
  { companyId, runId, suiteId, journeyFixtures },
) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T4 requires explicit opt-in');
  assert.ok(journeyIdsForSuite(suiteId)?.includes('T4'), 'T4 requires a T4 dependency batch');
  assert.match(companyId, UUID);
  const target = await database.query('SELECT current_database() AS name');
  const databaseName = target.rows[0]?.name;
  const viewportId = process.env.MVP_JOURNEY_VIEWPORT;
  const t2 = journeyFixtures?.T2?.[viewportId];
  assert.ok(t2?.salesOrderNumber, `T2 ${viewportId} sales order number is required`);
  assert.ok(t2?.workOrderNumber, `T2 ${viewportId} work order number is required`);
  assert.equal(
    databaseName,
    expectedJourneyDatabase(suiteId, viewportId, process.env.E2E_LOCAL_DATABASE),
    'T4 fixture is restricted to the exact suite and disposable viewport database',
  );
  return {
    [viewportId]: {
      companyId,
      viewportId,
      targetOrderNumber: t2.salesOrderNumber,
      workOrderNumber: t2.workOrderNumber,
      commissionTestOrderNumber: `SO-T4-${safeRunId(runId)}-${viewportId}`,
      legacyInvoiceNumber: `T4-OLD-${safeRunId(runId)}-${viewportId}`,
      targetInvoiceNumber: `T4-TARGET-${safeRunId(runId)}-${viewportId}`,
      creditSaleInvoiceNumber: `T4-CREDIT-${safeRunId(runId)}-${viewportId}`,
      foreignCurrencyReference: `T4-FOREIGN-${safeRunId(runId)}-${viewportId}`,
    },
  };
}
