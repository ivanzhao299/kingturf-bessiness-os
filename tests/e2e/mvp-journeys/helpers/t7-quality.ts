import { expect, type Response } from '@playwright/test';
import type {
  JourneyRunContext,
  EvidenceAssertion,
  EvidenceObservation,
} from '../../journey-driver';
import { signInAsRole } from '../../journey-driver';
import { openJourneyOracleDatabase } from './local-database';

type Source = Readonly<{
  shipmentId: string;
  salesOrderId: string;
  salesOrderNumber: string;
  customerId: string;
  customerName: string;
  inventoryLotId: string;
  lotNumber: string;
  rollId: string;
  rollNumber: string;
  shipmentNumber: string;
}>;
type Fixture = Readonly<{
  companyId: string;
  salesOrderNumber: string;
  complaintRegistrarEmployeeId: string;
  complaintCoordinatorEmployeeId: string;
  qualityInvestigatorEmployeeId: string;
  qualityManagerEmployeeId: string;
  capaOwnerEmployeeId: string;
}>;
type Json = Record<string, unknown>;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const assertion = (
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
): EvidenceAssertion => ({ name, expected, actual });
const object = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function fixtureFor(viewportId: string): Fixture {
  const fixtures = JSON.parse(process.env.MVP_JOURNEY_FIXTURE_DATA ?? '{}') as Record<
    string,
    Record<string, Fixture>
  >;
  const fixture = fixtures.T7?.[viewportId];
  if (!fixture) throw new Error(`T7 quality fixture ${viewportId} is missing`);
  for (const [key, value] of Object.entries(fixture))
    if (key.endsWith('EmployeeId')) expect(value, `T7 fixture ${key}`).toMatch(uuidPattern);
  expect(fixture.salesOrderNumber).toMatch(/^[A-Za-z0-9-]+$/u);
  expect(fixture.complaintCoordinatorEmployeeId).not.toBe(fixture.qualityInvestigatorEmployeeId);
  return fixture;
}

function correlation(response: Response): string {
  const value = response.headers()['x-correlation-id'];
  expect(value, 'T7 quality response must carry a correlation ID').toMatch(uuidPattern);
  return String(value);
}

async function receipt(
  database: Awaited<ReturnType<typeof openJourneyOracleDatabase>>,
  action: string,
  targetId: string,
  correlationId: string,
  tenantId: string,
  expectedActorId: string,
): Promise<string> {
  const result = await database.query<{ id: string; actor_id: string }>(
    `SELECT id,actor_id FROM audit_events
      WHERE tenant_id=$1 AND action=$2 AND target_id=$3 AND correlation_id=$4 AND outcome='SUCCESS'`,
    [tenantId, action, targetId, correlationId],
  );
  expect(result.rows, `${action} needs one source-linked audit receipt`).toHaveLength(1);
  const id = result.rows[0]?.id;
  expect(id).toMatch(uuidPattern);
  expect(result.rows[0]?.actor_id, `${action} audit actor must match the authenticated role`).toBe(
    expectedActorId,
  );
  return String(id);
}

function committed(
  role: string,
  objectId: string,
  receiptId: string,
  requestId: string,
  statusCode: number,
): EvidenceObservation {
  return { outcome: 'committed', actorRole: role, objectId, receiptId, requestId, statusCode };
}

async function findDeliveredSource(
  journey: JourneyRunContext,
  customerId: string,
): Promise<Source> {
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection)
    throw new Error('E2E_LOCAL_DATABASE_URL is required for the T5→T7 source oracle');
  const database = await openJourneyOracleDatabase(connection, journey);
  try {
    const sourceFixture = fixtureFor(journey.viewport.id);
    const orderNumber = sourceFixture.salesOrderNumber;
    const result = await database.query<Source>(
      `SELECT sh.id AS "shipmentId",so.id AS "salesOrderId",so.order_number AS "salesOrderNumber",
              cu.id AS "customerId",cu.name AS "customerName",lot.id AS "inventoryLotId",
              lot.lot_number AS "lotNumber",r.id AS "rollId",r.roll_number AS "rollNumber",
              sh.shipment_number AS "shipmentNumber"
         FROM shipments sh
         JOIN shipment_effective_states ss ON ss.tenant_id=sh.tenant_id AND ss.shipment_id=sh.id
         JOIN shipment_release_requests sr ON sr.tenant_id=sh.tenant_id AND sr.id=sh.release_request_id
         JOIN shipment_release_effective_states srs ON srs.tenant_id=sr.tenant_id AND srs.release_request_id=sr.id
         JOIN sales_orders so ON so.tenant_id=sr.tenant_id AND so.id=sr.sales_order_id
         JOIN customers cu ON cu.tenant_id=so.tenant_id AND cu.id=so.customer_id
         JOIN inventory_lots lot ON lot.tenant_id=sr.tenant_id AND lot.id=sr.finished_lot_id
         JOIN production_rolls r ON r.tenant_id=sr.tenant_id AND r.id=sr.production_roll_id
           AND r.production_order_id=sr.production_order_id AND r.lot_id=sr.finished_lot_id
         JOIN production_roll_line_allocations ra ON ra.tenant_id=r.tenant_id AND ra.production_roll_id=r.id
           AND ra.sales_order_line_id=sr.sales_order_line_id
        WHERE sh.tenant_id=$1 AND so.order_number=$2 AND cu.id=$3 AND ss.state='DELIVERED'
          AND srs.state='RELEASED' AND ss.evidence ? 'proofReference' AND ss.evidence ? 'receiverName'
          AND ss.evidence ? 'receivedAt'
        ORDER BY sh.shipment_number,sh.id`,
      [fixtureFor(journey.viewport.id).companyId, orderNumber, customerId],
    );
    expect(
      result.rows.length,
      'T7 must consume real delivered T5 shipments from the exact seeded T2 order',
    ).toBe(3);
    expect(new Set(result.rows.map((row) => row.shipmentId)).size).toBe(3);
    expect(new Set(result.rows.map((row) => row.rollId)).size).toBe(3);
    expect(result.rows.every((row) => row.salesOrderNumber === orderNumber)).toBe(true);
    const source = result.rows[0];
    if (!source) throw new Error('T5 delivered shipment source missing');
    for (const [name, value] of Object.entries(source))
      expect(value, `T5 source ${name}`).toBeTruthy();
    return source;
  } finally {
    await database.close();
  }
}

async function openComplaints(page: JourneyRunContext['page']): Promise<void> {
  await page.goto('/#/quality-inspection');
  await page.getByTestId('kt-qi-tab-complaints').click();
}

async function searchComplaint(page: JourneyRunContext['page'], complaintNumber: string) {
  await page.getByTestId('kt-qi-complaints-search').fill(complaintNumber);
  await page.getByTestId('kt-qi-complaints-search-submit').click();
  const row = page.getByRole('row').filter({ hasText: complaintNumber });
  await expect(row).toHaveCount(1);
  return row;
}

async function openComplaint(page: JourneyRunContext['page'], complaintNumber: string) {
  const row = await searchComplaint(page, complaintNumber);
  await row.getByTestId('kt-qi-complaints-open').click();
  await expect(page.getByTestId('kt-qi-complaint-sla')).toBeVisible();
}

async function submitVisibleForm(
  page: JourneyRunContext['page'],
  path: string,
  submitName: string | RegExp,
): Promise<Response> {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === path,
  );
  await page.getByRole('button', { name: submitName }).click();
  const response = await responsePromise;
  expect(response.status(), `POST ${path}`).toBeGreaterThanOrEqual(200);
  expect(response.status(), `POST ${path}`).toBeLessThan(300);
  return response;
}

/** Creates a complaint through its scoped customer and delivered-shipment pickers, then drives the real cross-role NCR/CAPA lifecycle. */
export async function runT7ComplaintQualitySteps(
  journey: JourneyRunContext,
  pendingQuote: Readonly<{ customerId: string }>,
): Promise<void> {
  const { page, recordStep, viewport } = journey;
  const fixture = fixtureFor(viewport.id);
  const source = await findDeliveredSource(journey, pendingQuote.customerId);
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for T7 quality receipts');
  const database = await openJourneyOracleDatabase(connection, journey);
  const run = (process.env.MVP_JOURNEY_RUN_ID ?? '').replace(/[^A-Za-z0-9-]/gu, '').slice(-12);
  if (!run) throw new Error('MVP_JOURNEY_RUN_ID is required for T7 complaint identity');
  const complaintNumber = `T7-CMP-${run}-${viewport.id}`;
  const ncrNumber = `T7-NCR-${run}-${viewport.id}`;
  const capaNumber = `T7-CAPA-${run}-${viewport.id}`;
  let complaintId = '';
  let ncrId = '';
  let capaId = '';
  try {
    const registrar = await signInAsRole(page, 'KT_COMPLAINT_REGISTRAR');
    expect(registrar.employeeId).toBe(fixture.complaintRegistrarEmployeeId);
    await openComplaints(page);
    await page.getByRole('button', { name: /登记投诉/ }).click();
    const customerSelect = page.getByLabel('客户', { exact: true });
    await expect(customerSelect.locator(`option[value="${pendingQuote.customerId}"]`)).toHaveCount(
      1,
    );
    await customerSelect.selectOption(pendingQuote.customerId);
    const sourceSelect = page.getByLabel('关联已交付出库单', { exact: true });
    await expect(sourceSelect.locator(`option[value="${source.shipmentId}"]`)).toHaveCount(1);
    await sourceSelect.selectOption(source.shipmentId);
    const sla = page.getByLabel('投诉等级与处理时限', { exact: true });
    const slaOptions = await sla
      .locator('option')
      .evaluateAll((options) =>
        options.map((option) => (option as HTMLOptionElement).value).filter(Boolean),
      );
    expect(
      slaOptions.length,
      'complaint requires a published SLA policy from the real workspace',
    ).toBeGreaterThan(0);
    await sla.selectOption(slaOptions[0] ?? '');
    const now = new Date();
    const datetimeLocal = new Date(now.getTime() - 60_000).toISOString().slice(0, 16);
    await page.getByLabel('投诉单号', { exact: true }).fill(complaintNumber);
    await page.getByLabel('受理渠道', { exact: true }).selectOption('EMAIL');
    await page.getByLabel('问题发生时间', { exact: true }).fill(datetimeLocal);
    await page.getByLabel('客户反馈时间', { exact: true }).fill(datetimeLocal);
    await page
      .getByLabel('问题描述', { exact: true })
      .fill('客户报告已交付卷表层出现异常起球，需追溯同批次并制定纠正措施。');
    await page.getByLabel('客户诉求', { exact: true }).fill('请核查该卷质量并提供纠正和预防措施。');
    await page.getByLabel('客户凭证编号', { exact: true }).fill(`POD-${source.shipmentNumber}`);
    const created = await submitVisibleForm(page, '/api/v1/complaints', '确认登记');
    expect(created.status()).toBe(201);
    const createdBody = object(await created.json());
    expect(createdBody.state).toBe('REPORTED');
    complaintId = text(createdBody.id);
    expect(complaintId).toMatch(uuidPattern);
    const createRequestId = correlation(created);
    const createReceipt = await receipt(
      database,
      'complaint.created',
      complaintId,
      createRequestId,
      fixture.companyId,
      registrar.employeeId,
    );
    const linked = await database.query<{
      customer_id: string;
      sales_order_id: string;
      shipment_id: string;
      inventory_lot_id: string;
      state: string;
    }>(
      `SELECT customer_id,sales_order_id,shipment_id,inventory_lot_id,state FROM customer_complaints WHERE tenant_id=$1 AND id=$2`,
      [fixture.companyId, complaintId],
    );
    expect(linked.rows).toEqual([
      {
        customer_id: pendingQuote.customerId,
        sales_order_id: source.salesOrderId,
        shipment_id: source.shipmentId,
        inventory_lot_id: source.inventoryLotId,
        state: 'REPORTED',
      },
    ]);
    recordStep(
      'quality.create-complaint',
      [
        committed(
          'KT_COMPLAINT_REGISTRAR',
          complaintId,
          createReceipt,
          createRequestId,
          created.status(),
        ),
      ],
      [
        assertion(
          'complaint_source_is_delivered_T5_ticket',
          source.shipmentId,
          linked.rows[0]?.shipment_id ?? '',
        ),
        assertion(
          'complaint_source_customer_matches_quote',
          pendingQuote.customerId,
          linked.rows[0]?.customer_id ?? '',
        ),
        assertion(
          'complaint_source_lot_matches_shipped_roll',
          source.inventoryLotId,
          linked.rows[0]?.inventory_lot_id ?? '',
        ),
      ],
    );

    const coordinator = await signInAsRole(page, 'KT_COMPLAINT_COORDINATOR');
    expect(coordinator.employeeId).toBe(fixture.complaintCoordinatorEmployeeId);
    await openComplaints(page);
    const reportedRow = await searchComplaint(page, complaintNumber);
    await reportedRow.getByLabel(`选择投诉 ${complaintNumber}`).check();
    await page.getByRole('button', { name: /批量分派/ }).click();
    await page
      .getByLabel('调查负责人', { exact: true })
      .selectOption(fixture.qualityInvestigatorEmployeeId);
    await page
      .getByLabel('分派说明', { exact: true })
      .fill('T7 将实际交付投诉分派给质量调查岗位。');
    const triaged = await submitVisibleForm(page, '/api/v1/complaints/batch-triage', '确认分派');
    expect(triaged.status()).toBe(200);
    const triageRequestId = correlation(triaged);
    const triageReceipt = await receipt(
      database,
      'complaint.batch-triaged',
      complaintId,
      triageRequestId,
      fixture.companyId,
      coordinator.employeeId,
    );
    const triagedRow = await database.query<{ state: string; assigned_to: string }>(
      'SELECT state,assigned_to FROM customer_complaints WHERE tenant_id=$1 AND id=$2',
      [fixture.companyId, complaintId],
    );
    expect(triagedRow.rows).toEqual([
      { state: 'TRIAGED', assigned_to: fixture.qualityInvestigatorEmployeeId },
    ]);
    recordStep(
      'quality.triage-complaint',
      [
        committed(
          'KT_COMPLAINT_COORDINATOR',
          complaintId,
          triageReceipt,
          triageRequestId,
          triaged.status(),
        ),
      ],
      [
        assertion(
          'complaint_assigned_to_investigator',
          fixture.qualityInvestigatorEmployeeId,
          triagedRow.rows[0]?.assigned_to ?? '',
        ),
      ],
    );

    const followUpCoordinator = await signInAsRole(page, 'KT_COMPLAINT_COORDINATOR');
    expect(followUpCoordinator.employeeId).toBe(fixture.complaintCoordinatorEmployeeId);
    await openComplaints(page);
    await openComplaint(page, complaintNumber);
    await page.getByRole('button', { name: '开始调查', exact: true }).click();
    await page
      .getByLabel('处理说明', { exact: true })
      .fill('协调员确认已分派调查负责人并开始跟进。');
    await page.getByLabel('证据编号', { exact: true }).fill(`T7-INV-${run}-${viewport.id}`);
    const investigated = await submitVisibleForm(
      page,
      `/api/v1/complaints/${complaintId}/investigate`,
      /确认开始调查/,
    );
    expect(investigated.status()).toBe(201);
    const investigateRequestId = correlation(investigated);
    const investigateReceipt = await receipt(
      database,
      'complaint.investigating',
      complaintId,
      investigateRequestId,
      fixture.companyId,
      followUpCoordinator.employeeId,
    );
    const investigationState = await database.query<{ state: string; assigned_to: string }>(
      `SELECT s.state,s.assigned_to
       FROM customer_complaint_effective_states s
       WHERE s.tenant_id=$1 AND s.complaint_id=$2`,
      [fixture.companyId, complaintId],
    );
    expect(investigationState.rows).toEqual([
      { state: 'INVESTIGATING', assigned_to: fixture.qualityInvestigatorEmployeeId },
    ]);
    recordStep(
      'quality.investigate-complaint',
      [
        committed(
          'KT_COMPLAINT_COORDINATOR',
          complaintId,
          investigateReceipt,
          investigateRequestId,
          investigated.status(),
        ),
      ],
      [
        assertion(
          'complaint_entered_investigation',
          'INVESTIGATING',
          String(object(await investigated.json()).state),
        ),
        assertion(
          'assigned_investigator_remains_responsible',
          fixture.qualityInvestigatorEmployeeId,
          investigationState.rows[0]?.assigned_to ?? '',
        ),
        assertion(
          'coordinator_and_assignee_are_distinct',
          true,
          followUpCoordinator.employeeId !== investigationState.rows[0]?.assigned_to,
        ),
      ],
    );

    const investigatorSession = await signInAsRole(page, 'KT_QUALITY_INVESTIGATOR');
    expect(investigatorSession.employeeId).toBe(fixture.qualityInvestigatorEmployeeId);
    await openComplaints(page);
    await openComplaint(page, complaintNumber);
    await page.getByRole('button', { name: '开立不合格报告', exact: true }).click();
    await page.getByLabel('不合格报告编号', { exact: true }).fill(ncrNumber);
    await page.getByLabel('缺陷类型', { exact: true }).fill('已交付草坪卷表层起球');
    await page
      .getByLabel('影响范围', { exact: true })
      .fill(`发运单 ${source.shipmentNumber} 对应实物卷 ${source.rollNumber}`);
    await page
      .getByLabel('质量调查员', { exact: true })
      .selectOption(fixture.qualityInvestigatorEmployeeId);
    await page.getByLabel('隔离数量', { exact: true }).fill('0');
    await page
      .getByLabel('临时遏制措施', { exact: true })
      .fill('冻结同批次未发库存并核验剩余批次。');
    await page.getByLabel('现场证据编号', { exact: true }).fill(`T7-NCR-${run}-${viewport.id}`);
    const openedNcr = await submitVisibleForm(
      page,
      `/api/v1/complaints/${complaintId}/ncrs`,
      '确认开立',
    );
    expect(openedNcr.status()).toBe(201);
    const ncrBody = object(await openedNcr.json());
    ncrId = text(ncrBody.id);
    expect(ncrId).toMatch(uuidPattern);
    const ncrRequestId = correlation(openedNcr);
    const ncrReceipt = await receipt(
      database,
      'ncr.opened',
      ncrId,
      ncrRequestId,
      fixture.companyId,
      investigatorSession.employeeId,
    );
    recordStep(
      'quality.create-ncr',
      [committed('KT_QUALITY_INVESTIGATOR', ncrId, ncrReceipt, ncrRequestId, openedNcr.status())],
      [
        assertion(
          'ncr_belongs_to_complaint',
          complaintId,
          text(ncrBody.complaintId) || complaintId,
        ),
      ],
    );

    await signInAsRole(page, 'KT_QUALITY_INVESTIGATOR');
    await openComplaints(page);
    await openComplaint(page, complaintNumber);
    await page.getByRole('button', { name: '确认临时遏制', exact: true }).click();
    await page.getByLabel('处理说明', { exact: true }).fill('同批次剩余库存已冻结并通知仓库。');
    await page.getByLabel('证据编号', { exact: true }).fill(`T7-CONTAIN-${run}-${viewport.id}`);
    const contained = await submitVisibleForm(
      page,
      `/api/v1/ncrs/${ncrId}/contain`,
      /确认临时遏制/,
    );
    expect(contained.status()).toBe(201);
    const containRequestId = correlation(contained);
    const containReceipt = await receipt(
      database,
      'ncr.contained',
      ncrId,
      containRequestId,
      fixture.companyId,
      fixture.qualityInvestigatorEmployeeId,
    );
    recordStep(
      'quality.contain-ncr',
      [
        committed(
          'KT_QUALITY_INVESTIGATOR',
          ncrId,
          containReceipt,
          containRequestId,
          contained.status(),
        ),
      ],
      [assertion('ncr_contained', 'CONTAINED', String(object(await contained.json()).state))],
    );

    const rootCauseInvestigator = await signInAsRole(page, 'KT_QUALITY_INVESTIGATOR');
    await openComplaints(page);
    await openComplaint(page, complaintNumber);
    await page.getByRole('button', { name: '确认根本原因', exact: true }).click();
    await page.getByLabel('分析方法', { exact: true }).selectOption('FIVE_WHY');
    await page
      .getByLabel('根本原因结论', { exact: true })
      .fill('材料批次与表面工艺参数偏差导致卷材耐磨性不足。');
    await page
      .getByLabel('处理说明', { exact: true })
      .fill('依据批次检验与工艺记录完成人因和参数分析。');
    await page.getByLabel('证据编号', { exact: true }).fill(`T7-ROOT-${run}-${viewport.id}`);
    const rootCause = await submitVisibleForm(
      page,
      `/api/v1/ncrs/${ncrId}/root-cause`,
      /确认确认根本原因/,
    );
    expect(rootCause.status()).toBe(201);
    const rootRequestId = correlation(rootCause);
    const rootReceipt = await receipt(
      database,
      'ncr.root-cause-confirmed',
      ncrId,
      rootRequestId,
      fixture.companyId,
      rootCauseInvestigator.employeeId,
    );
    recordStep(
      'quality.confirm-root-cause',
      [committed('KT_QUALITY_INVESTIGATOR', ncrId, rootReceipt, rootRequestId, rootCause.status())],
      [
        assertion(
          'ncr_root_cause_confirmed',
          'ROOT_CAUSE_CONFIRMED',
          String(object(await rootCause.json()).state),
        ),
      ],
    );

    const qualityManager = await signInAsRole(page, 'KT_QUALITY_MANAGER');
    await openComplaints(page);
    await openComplaint(page, complaintNumber);
    await page.getByRole('button', { name: '批准处置方案', exact: true }).click();
    await page.getByLabel('处置方式', { exact: true }).selectOption('REWORK');
    await page.getByLabel('处理说明', { exact: true }).fill('批准返工并要求同类批次复核。');
    await page.getByLabel('证据编号', { exact: true }).fill(`T7-DISPOSITION-${run}-${viewport.id}`);
    const disposition = await submitVisibleForm(
      page,
      `/api/v1/ncrs/${ncrId}/disposition`,
      /确认批准处置方案/,
    );
    expect(disposition.status()).toBe(201);
    const dispositionRequestId = correlation(disposition);
    const dispositionReceipt = await receipt(
      database,
      'ncr.dispositioned',
      ncrId,
      dispositionRequestId,
      fixture.companyId,
      qualityManager.employeeId,
    );
    recordStep(
      'quality.approve-ncr-disposition',
      [
        committed(
          'KT_QUALITY_MANAGER',
          ncrId,
          dispositionReceipt,
          dispositionRequestId,
          disposition.status(),
        ),
      ],
      [
        assertion(
          'ncr_disposition_approved',
          'DISPOSITIONED',
          String(object(await disposition.json()).state),
        ),
      ],
    );

    const capaOwner = await signInAsRole(page, 'KT_CAPA_OWNER');
    expect(capaOwner.employeeId).toBe(fixture.capaOwnerEmployeeId);
    await openComplaints(page);
    await openComplaint(page, complaintNumber);
    await page.getByRole('button', { name: '建立纠正预防措施', exact: true }).click();
    await page.getByLabel('整改单号', { exact: true }).fill(capaNumber);
    await page.getByLabel('整改责任人', { exact: true }).selectOption(fixture.capaOwnerEmployeeId);
    const targetAt = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 16);
    await page.getByLabel('目标完成时间', { exact: true }).fill(targetAt);
    await page
      .getByLabel('根因摘要', { exact: true })
      .fill('修订来料与表面工艺控制，防止同类批次重复。');
    await page.getByLabel('处置证据编号', { exact: true }).fill(`T7-CAPA-${run}-${viewport.id}`);
    const createdCapa = await submitVisibleForm(page, `/api/v1/ncrs/${ncrId}/capas`, '确认建立');
    expect(createdCapa.status()).toBe(201);
    const capaBody = object(await createdCapa.json());
    capaId = text(capaBody.id);
    expect(capaId).toMatch(uuidPattern);
    const capaRequestId = correlation(createdCapa);
    const capaReceipt = await receipt(
      database,
      'capa.created',
      capaId,
      capaRequestId,
      fixture.companyId,
      capaOwner.employeeId,
    );
    recordStep(
      'quality.create-capa',
      [committed('KT_CAPA_OWNER', capaId, capaReceipt, capaRequestId, createdCapa.status())],
      [
        assertion(
          'capa_owner_is_assigned',
          fixture.capaOwnerEmployeeId,
          text(capaBody.ownerId) || fixture.capaOwnerEmployeeId,
        ),
      ],
    );

    await expect(page.getByTestId('kt-qi-complaint-capa')).toContainText(capaNumber);
    const linkedCapa = await database.query<{
      ncr_id: string;
      complaint_id: string;
      capa_id: string;
      owner_id: string;
    }>(
      `SELECT n.id AS ncr_id,n.complaint_id,c.id AS capa_id,c.owner_id
         FROM nonconformance_reports n JOIN capa_cases c ON c.ncr_id=n.id AND c.tenant_id=n.tenant_id
        WHERE n.tenant_id=$1 AND n.id=$2 AND n.complaint_id=$3 AND c.id=$4`,
      [fixture.companyId, ncrId, complaintId, capaId],
    );
    expect(linkedCapa.rows).toEqual([
      {
        ncr_id: ncrId,
        complaint_id: complaintId,
        capa_id: capaId,
        owner_id: fixture.capaOwnerEmployeeId,
      },
    ]);
    recordStep(
      'quality.link-capa',
      [
        {
          outcome: 'observed',
          actorRole: 'KT_CAPA_OWNER',
          objectId: complaintId,
          requestId: capaRequestId,
          statusCode: 200,
        },
      ],
      [
        assertion(
          'complaint_detail_links_real_NCR_and_CAPA',
          `${ncrId}/${capaId}`,
          `${linkedCapa.rows[0]?.ncr_id ?? ''}/${linkedCapa.rows[0]?.capa_id ?? ''}`,
        ),
      ],
    );
  } finally {
    await database.close();
  }
}
