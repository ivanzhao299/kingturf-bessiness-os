import assert from 'node:assert/strict';
import { expectedJourneyDatabase, journeyIdsForSuite } from './suite-id.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/iu;
const roleEmployee = (accounts, roleCode) =>
  Object.values(accounts ?? {}).find((account) => account?.roleKey === roleCode)?.employeeId;

/**
 * Supplies only the non-delivering email connector precondition for T7's real UI queue flow.
 * The local suite has no delivery worker and the secret reference is a symbolic, non-secret value.
 */
export async function seedMvpJourneyFixture(
  database,
  { companyId, accounts, suiteId, journeyFixtures },
) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T7 requires explicit opt-in');
  assert.ok(
    journeyIdsForSuite(suiteId)?.includes('T7'),
    'T7 requires its complete dependency prefix',
  );
  assert.match(companyId, UUID);
  const databaseName = (await database.query('SELECT current_database() AS name')).rows[0]?.name;
  const viewportId = process.env.MVP_JOURNEY_VIEWPORT;
  assert.ok(['desktop', 'mobile'].includes(viewportId), 'T7 requires a known disposable viewport');
  assert.equal(
    databaseName,
    expectedJourneyDatabase(suiteId, viewportId, process.env.E2E_LOCAL_DATABASE),
    'T7 requires the exact suite and disposable viewport database',
  );
  const t1 = journeyFixtures?.T1?.[viewportId];
  const t2 = journeyFixtures?.T2?.[viewportId];
  assert.match(t1?.leadId ?? '', UUID, 'T7 requires the real T1 primary lead fixture');
  assert.match(
    t2?.salesOrderNumber ?? '',
    /^[A-Za-z0-9-]+$/u,
    'T7 requires the real T2 sales order name',
  );
  const orderOperatorId = roleEmployee(accounts, 'KT_ORDER_OPERATOR');
  const complaintRegistrarEmployeeId = roleEmployee(accounts, 'KT_COMPLAINT_REGISTRAR');
  const complaintCoordinatorEmployeeId = roleEmployee(accounts, 'KT_COMPLAINT_COORDINATOR');
  const qualityInvestigatorEmployeeId = roleEmployee(accounts, 'KT_QUALITY_INVESTIGATOR');
  const qualityManagerEmployeeId = roleEmployee(accounts, 'KT_QUALITY_MANAGER');
  const capaOwnerEmployeeId = roleEmployee(accounts, 'KT_CAPA_OWNER');
  const capaVerifierEmployeeId = roleEmployee(accounts, 'KT_CAPA_VERIFIER');
  const revokeeEmployeeId = roleEmployee(accounts, 'KT_SYSTEM_AUDITOR');
  const unaffectedEmployeeId = roleEmployee(accounts, 'KT_EXECUTIVE_VIEWER');
  assert.match(orderOperatorId ?? '', UUID, 'T7 requires the order operator fixture');
  assert.match(
    complaintRegistrarEmployeeId ?? '',
    UUID,
    'T7 requires the complaint registrar fixture',
  );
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
  assert.match(capaVerifierEmployeeId ?? '', UUID, 'T7 requires the independent CAPA verifier');
  assert.notEqual(capaOwnerEmployeeId, capaVerifierEmployeeId, 'T7 requires distinct CAPA actors');
  assert.match(revokeeEmployeeId ?? '', UUID, 'T7 requires the auditor fixture');
  assert.match(unaffectedEmployeeId ?? '', UUID, 'T7 requires the unaffected viewer fixture');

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
      salesOrderNumber: t2.salesOrderNumber,
      primaryLeadId: t1.leadId,
      revokeeEmployeeId,
      unaffectedEmployeeId,
      complaintRegistrarEmployeeId,
      complaintCoordinatorEmployeeId,
      qualityInvestigatorEmployeeId,
      qualityManagerEmployeeId,
      capaOwnerEmployeeId,
      capaVerifierEmployeeId,
    },
  };
}
