import assert from 'node:assert/strict';
import { expectedJourneyDatabase, journeyIdsForSuite } from './suite-id.mjs';

export async function seedMvpJourneyFixture(
  database,
  { companyId, accounts, runId, suiteId, journeyFixtures },
) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T6 requires explicit opt-in');
  assert.ok(journeyIdsForSuite(suiteId)?.includes('T6'), 'T6 requires its full dependency prefix');
  assert.match(companyId, /^[0-9a-f-]{36}$/iu);
  assert.match(runId, /^[A-Za-z0-9._:-]{1,128}$/u);
  const target = await database.query('SELECT current_database() AS name');
  const viewportId = process.env.MVP_JOURNEY_VIEWPORT;
  assert.ok(['desktop', 'mobile'].includes(viewportId), 'T6 requires a known disposable viewport');
  assert.equal(
    target.rows[0]?.name,
    expectedJourneyDatabase(suiteId, viewportId, process.env.E2E_LOCAL_DATABASE),
    'T6 requires the exact suite and disposable viewport database',
  );
  const t2 = journeyFixtures?.T2?.[viewportId];
  assert.ok(t2?.salesOrderNumber, `T2 ${viewportId} sales order number is required`);
  const t4 = journeyFixtures?.T4?.[viewportId];
  assert.ok(t4?.commissionTestOrderNumber, `T4 ${viewportId} commission order number is required`);
  const roleEmployee = (role) =>
    Object.values(accounts ?? {}).find((account) => account?.roleKey === role)?.employeeId;
  const fixture = {
    companyId,
    viewportId,
    beneficiaryEmployeeId: roleEmployee('KT_OPPORTUNITY_OWNER'),
    riskAssigneeEmployeeId: roleEmployee('KT_RISK_MANAGER'),
    collectionAssigneeEmployeeId: roleEmployee('KT_COLLECTION_SPECIALIST'),
    targetOrderNumber: t2.salesOrderNumber,
    commissionTestOrderNumber: t4.commissionTestOrderNumber,
  };
  assert.ok(fixture.beneficiaryEmployeeId, 'T6 beneficiary employee is required');
  assert.ok(fixture.riskAssigneeEmployeeId, 'T6 risk assignee is required');
  assert.ok(fixture.collectionAssigneeEmployeeId, 'T6 collection assignee is required');
  return { [viewportId]: fixture };
}
