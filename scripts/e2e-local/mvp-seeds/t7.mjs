import assert from 'node:assert/strict';

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/iu;
const roleEmployee = (accounts, roleCode) =>
  Object.values(accounts ?? {}).find((account) => account?.roleKey === roleCode)?.employeeId;

/**
 * Supplies only the non-delivering email connector precondition for T7's real UI queue flow.
 * The local suite has no delivery worker and the secret reference is a symbolic, non-secret value.
 */
export async function seedMvpJourneyFixture(database, { companyId, accounts, runId, suiteId }) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T7 requires explicit opt-in');
  assert.ok(['mvp-full', 'mvp-t7-batch'].includes(suiteId), 'T7 requires the full journey prefix');
  assert.match(companyId, UUID);
  const databaseName = (await database.query('SELECT current_database() AS name')).rows[0]?.name;
  const viewportMatch = /^kingturf_test_gov_mvp_(?:t7_[a-f0-9]{12}_)?(desktop|mobile)$/u.exec(
    databaseName,
  );
  const viewportId = viewportMatch?.[1];
  assert.ok(viewportId, 'T7 requires an exact disposable viewport database');
  const orderOperatorId = roleEmployee(accounts, 'KT_ORDER_OPERATOR');
  const complaintCoordinatorEmployeeId = roleEmployee(accounts, 'KT_COMPLAINT_COORDINATOR');
  const qualityInvestigatorEmployeeId = roleEmployee(accounts, 'KT_QUALITY_INVESTIGATOR');
  const qualityManagerEmployeeId = roleEmployee(accounts, 'KT_QUALITY_MANAGER');
  const capaOwnerEmployeeId = roleEmployee(accounts, 'KT_CAPA_OWNER');
  const revokeeEmployeeId = roleEmployee(accounts, 'KT_SYSTEM_AUDITOR');
  const unaffectedEmployeeId = roleEmployee(accounts, 'KT_EXECUTIVE_VIEWER');
  assert.match(orderOperatorId ?? '', UUID, 'T7 requires the order operator fixture');
  assert.match(
    complaintCoordinatorEmployeeId ?? '',
    UUID,
    'T7 requires the complaint coordinator fixture',
  );
  assert.match(
    qualityInvestigatorEmployeeId ?? '',
    UUID,
    'T7 requires the quality investigator fixture',
  );
  assert.match(qualityManagerEmployeeId ?? '', UUID, 'T7 requires the quality manager fixture');
  assert.match(capaOwnerEmployeeId ?? '', UUID, 'T7 requires the CAPA owner fixture');
  assert.match(revokeeEmployeeId ?? '', UUID, 'T7 requires the auditor fixture');
  assert.match(unaffectedEmployeeId ?? '', UUID, 'T7 requires the unaffected viewer fixture');

  // The directory acceptance uses only disposable employees in this isolated T7 database.
  const directoryPrefix = `MVP3B-${runId}-${viewportId}-`;
  const existingDirectory = await database.query(
    'SELECT count(*)::int AS count FROM employees WHERE company_id=$1 AND employee_number LIKE $2',
    [companyId, `${directoryPrefix}%`],
  );
  const existingCount = Number(existingDirectory.rows[0]?.count ?? 0);
  assert.ok(
    existingCount === 0 || existingCount === 10000,
    '3B directory fixture must be absent or complete',
  );
  if (existingCount === 0) {
    await database.query(
      `INSERT INTO employees(company_id,organization_id,employee_number,display_name,normalized_email)
       SELECT $1,$2,$3 || lpad(n::text,5,'0'),$4 || lpad(n::text,5,'0'),
              lower($3 || lpad(n::text,5,'0')) || '@kingturf.invalid'
       FROM generate_series(1,10000) AS n`,
      [companyId, companyId, directoryPrefix, 'MVP3B directory employee '],
    );
  }

  const existing = await database.query(
    'SELECT provider,status,secret_reference FROM business_document_connectors WHERE tenant_id=$1 AND connector=$2',
    [companyId, 'EMAIL'],
  );
  if (existing.rowCount === 0) {
    await database.query(
      `INSERT INTO business_document_connectors(
        tenant_id,connector,provider,display_name,sender_identity,secret_reference,configuration,status,configured_by
       ) VALUES($1,'EMAIL','E2E_QUEUE_ONLY','隔离测试队列','mvp-no-delivery@kingturf.invalid',
         'KINGTURF_CONNECTOR_E2E_TEST','{}'::jsonb,'READY',$2)`,
      [companyId, orderOperatorId],
    );
  } else {
    assert.deepEqual(
      existing.rows[0],
      {
        provider: 'E2E_QUEUE_ONLY',
        status: 'READY',
        secret_reference: 'KINGTURF_CONNECTOR_E2E_TEST',
      },
      'T7 may only run against its non-delivering email queue connector',
    );
  }
  return {
    [viewportId]: {
      companyId,
      viewportId,
      directoryPrefix,
      revokeeEmployeeId,
      unaffectedEmployeeId,
      complaintCoordinatorEmployeeId,
      qualityInvestigatorEmployeeId,
      qualityManagerEmployeeId,
      capaOwnerEmployeeId,
    },
  };
}
