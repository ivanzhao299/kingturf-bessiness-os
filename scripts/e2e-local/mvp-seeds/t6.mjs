import assert from 'node:assert/strict';

export async function seedMvpJourneyFixture(database, { companyId, accounts, runId, suiteId }) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T6 requires explicit opt-in');
  assert.equal(suiteId, 'mvp-full', 'T6 is release-suite-only');
  assert.match(companyId, /^[0-9a-f-]{36}$/iu);
  assert.match(runId, /^[A-Za-z0-9._:-]{1,128}$/u);
  const target = await database.query('SELECT current_database() AS name');
  const viewportId =
    target.rows[0]?.name === 'kingturf_test_gov_mvp_desktop'
      ? 'desktop'
      : target.rows[0]?.name === 'kingturf_test_gov_mvp_mobile'
        ? 'mobile'
        : null;
  assert.ok(viewportId, 'T6 requires an exact disposable viewport database');
  const roleEmployee = (role) =>
    Object.values(accounts ?? {}).find((account) => account?.roleKey === role)?.employeeId;
  const fixture = {
    companyId,
    viewportId,
    beneficiaryEmployeeId: roleEmployee('KT_OPPORTUNITY_OWNER'),
    riskAssigneeEmployeeId: roleEmployee('KT_RISK_MANAGER'),
    collectionAssigneeEmployeeId: roleEmployee('KT_COLLECTION_SPECIALIST'),
    targetOrderNumber: `SO-T1-${String(runId)
      .replaceAll(/[^A-Za-z0-9-]/gu, '')
      .slice(-24)}-${viewportId}`,
    commissionTestOrderNumber: `SO-T4-${String(runId)
      .replaceAll(/[^A-Za-z0-9-]/gu, '')
      .slice(-24)}-${viewportId}`,
  };
  assert.ok(fixture.beneficiaryEmployeeId, 'T6 beneficiary employee is required');
  assert.ok(fixture.riskAssigneeEmployeeId, 'T6 risk assignee is required');
  assert.ok(fixture.collectionAssigneeEmployeeId, 'T6 collection assignee is required');
  return { [viewportId]: fixture };
}
