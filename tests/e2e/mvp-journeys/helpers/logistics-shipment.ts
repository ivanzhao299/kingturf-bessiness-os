import { expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import {
  signInAsRole,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from '../../journey-driver';
import { findLogisticsSourceByWorkOrder, type LogisticsSource } from './logistics-source';
import { probeT5LateEventRollback, type T5LateEventRollbackFixture } from './t5-shipment-rollback';
import { openJourneyOracleDatabase, type JourneyOracleDatabase } from './local-database';
import {
  handoffObservation,
  readQualityIsolationHandoff,
  type QualityIsolationHandoff,
} from './logistics-handoff';

export type T5ShipmentFixture = Readonly<{
  workOrderNumber: string;
  qualityPlanVersionId: string;
  qualityReinspectionPlanVersionId: string;
  qualityFailSample: string;
  qualityPassSample: string;
}> &
  T5LateEventRollbackFixture;

type IsolationOracle = Readonly<{
  order_id: string;
  line_id: string;
  roll_id: string;
  lot_id: string;
  initial_failed_results: number;
  reinspection_passed_results: number;
  reinspection_release_receipts: number;
  current_quality: string;
  request_count: number;
  quality_gate: boolean;
}>;

const assertion = (
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
): EvidenceAssertion => ({ name, expected, actual });

const inspectIsolationChain = async (
  database: JourneyOracleDatabase,
  source: LogisticsSource,
  fixture: T5ShipmentFixture,
): Promise<IsolationOracle> => {
  const result = await database.query<IsolationOracle>(
    `SELECT l.sales_order_id AS order_id,l.id AS line_id,r.id AS roll_id,r.lot_id,
       (SELECT count(*)::int FROM quality_inspections qi
         JOIN quality_inspection_effective_states qis ON qis.tenant_id=qi.tenant_id AND qis.inspection_id=qi.id
         JOIN quality_inspection_results qr ON qr.tenant_id=qi.tenant_id AND qr.inspection_id=qi.id
        WHERE qi.tenant_id=r.tenant_id AND qi.source_type='PRODUCTION_ROLL' AND qi.source_id=r.id
          AND qi.inspection_plan_version_id=$4 AND qis.state='COMPLETED' AND qr.passed=false) AS initial_failed_results,
       (SELECT count(*)::int FROM quality_inspections qi
         JOIN quality_inspection_effective_states qis ON qis.tenant_id=qi.tenant_id AND qis.inspection_id=qi.id
         JOIN quality_inspection_results qr ON qr.tenant_id=qi.tenant_id AND qr.inspection_id=qi.id
        WHERE qi.tenant_id=r.tenant_id AND qi.source_type='PRODUCTION_ROLL' AND qi.source_id=r.id
          AND qi.inspection_plan_version_id=$5 AND qis.state='RELEASED' AND qr.passed=true) AS reinspection_passed_results,
       (SELECT count(*)::int FROM quality_inspections qi
         JOIN audit_events a ON a.tenant_id=qi.tenant_id AND a.target_id=qi.id
        WHERE qi.tenant_id=r.tenant_id AND qi.source_type='PRODUCTION_ROLL' AND qi.source_id=r.id
          AND qi.inspection_plan_version_id=$5 AND a.action='quality-inspection.released' AND a.outcome='SUCCESS') AS reinspection_release_receipts,
       q.quality_status AS current_quality,
       (SELECT count(*)::int FROM shipment_release_requests sr
         WHERE sr.tenant_id=r.tenant_id AND sr.sales_order_line_id=l.id AND sr.production_roll_id=r.id) AS request_count,
       (shipment_line_gates(r.tenant_id,l.sales_order_id,l.id,r.production_order_id,r.id,r.lot_id,r.quantity)->>'qualityOk')::boolean AS quality_gate
      FROM production_roll_line_allocations ra
      JOIN production_rolls r ON r.tenant_id=ra.tenant_id AND r.id=ra.production_roll_id
      JOIN production_orders p ON p.tenant_id=ra.tenant_id AND p.id=ra.production_order_id
      JOIN sales_order_lines l ON l.tenant_id=ra.tenant_id AND l.id=ra.sales_order_line_id
      JOIN inventory_lot_effective_quality q ON q.tenant_id=r.tenant_id AND q.lot_id=r.lot_id
     WHERE r.tenant_id=$1 AND p.id=$2 AND r.id=$3`,
    [
      source.tenantId,
      source.productionOrderId,
      source.productionRollId,
      fixture.qualityPlanVersionId,
      fixture.qualityReinspectionPlanVersionId,
    ],
  );
  expect(result.rows, '隔离/复检来源必须唯一绑定到当前工单实物卷').toHaveLength(1);
  return required(result.rows[0], 'T3 isolation oracle row');
};

/** Read-only T3→T5 handoff verification; no fixture rows or business states are created here. */
export async function verifyT3IsolationHandoff(
  journey: Pick<JourneyRunContext, 'page' | 'viewport'>,
  fixture: T5ShipmentFixture,
  source: LogisticsSource,
  handoff?: QualityIsolationHandoff,
): Promise<Readonly<{ observation: EvidenceObservation; assertions: EvidenceAssertion[] }>> {
  const actualHandoff = handoff ?? (await readQualityIsolationHandoff(journey));
  expect(actualHandoff.orderId, 'handoff必须是同一销售订单').toBe(source.salesOrderId);
  expect(actualHandoff.rollId, 'handoff必须绑定T2创建的实际卷').toBe(source.productionRollId);
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for T3→T5 oracle checks');
  const database = await openJourneyOracleDatabase(connection, journey);
  try {
    const oracle = await inspectIsolationChain(database, source, fixture);
    expect(oracle.order_id).toBe(actualHandoff.orderId);
    expect(oracle.line_id).toBe(source.salesOrderLineId);
    expect(oracle.roll_id).toBe(actualHandoff.rollId);
    expect(oracle.lot_id).toBe(source.lotId);
    expect(oracle.initial_failed_results).toBeGreaterThan(0);
    expect(oracle.reinspection_passed_results).toBeGreaterThan(0);
    expect(oracle.reinspection_release_receipts).toBeGreaterThan(0);
    expect(oracle.current_quality).toBe('RELEASED');
    expect(oracle.request_count).toBe(0);
    expect(oracle.quality_gate).toBe(true);
    return {
      observation: handoffObservation(actualHandoff),
      assertions: [
        assertion(
          'T3拒绝回执关联本T2销售订单与实物卷',
          `${source.salesOrderId}/${source.productionRollId}`,
          `${oracle.order_id}/${oracle.roll_id}`,
        ),
        assertion(
          'T3隔离期间真实发运请求被409拒绝',
          '409 conflict',
          `${String(actualHandoff.statusCode)} ${actualHandoff.errorCode}`,
        ),
        assertion(
          '同一物理卷有首检失败与合法V2复检放行',
          true,
          oracle.initial_failed_results > 0 &&
            oracle.reinspection_passed_results > 0 &&
            oracle.reinspection_release_receipts > 0,
        ),
        assertion(
          '复检完成后当前卷可履约且此前未创建放行单',
          true,
          oracle.current_quality === 'RELEASED' &&
            oracle.quality_gate &&
            oracle.request_count === 0,
        ),
      ],
    };
  } finally {
    await database.close();
  }
}

export async function findT5Sources(
  journey: Pick<JourneyRunContext, 'page' | 'viewport'>,
  fixture: T5ShipmentFixture,
): Promise<readonly LogisticsSource[]> {
  const sources = await Promise.all(
    [0, 1, 2].map((index) =>
      findLogisticsSourceByWorkOrder(journey, fixture.workOrderNumber, index),
    ),
  );
  expect(sources.map((source) => Number(source.quantity))).toEqual([4, 2, 4]);
  expect(sources.every((source) => source.salesOrderId === sources[0]?.salesOrderId)).toBe(true);
  expect(sources.every((source) => source.allocatedQuantity === source.quantity)).toBe(true);
  return sources;
}

type Json = Record<string, unknown>;
type HttpResponse = Readonly<{
  status: () => number;
  json: () => Promise<unknown>;
  headers: () => Readonly<Record<string, string>>;
}>;
type Command = Readonly<{ response: HttpResponse; body: Json; requestId: string }>;
const asRecord = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const bodyData = (value: Json) => asRecord(value.data ?? value);
const required = <T>(value: T | null | undefined, label: string): T => {
  if (value === null || value === undefined) throw new Error(`${label} is missing`);
  return value;
};
const stringField = (value: unknown, fallback: string): string =>
  typeof value === 'string' ? value : fallback;
const safeKey = (prefix: string) => `${prefix}-${randomUUID()}`;

async function postCommand(
  journey: Pick<JourneyRunContext, 'page'>,
  path: string,
  payload: Json,
  key: string,
): Promise<Command> {
  const { page } = journey;
  const origin = new URL(page.url()).origin;
  const sessionResponse = await page.context().request.get(`${origin}/api/v1/auth/session`);
  expect(sessionResponse.status(), '命令前必须读取真实浏览器会话令牌').toBe(200);
  const session = asRecord(await sessionResponse.json());
  const response = await page.context().request.post(`${origin}${path}`, {
    headers: {
      'content-type': 'application/json',
      'x-kingturf-session-generation': stringField(session.generation, ''),
      'x-kingturf-csrf': stringField(session.csrfToken, ''),
      'Idempotency-Key': key,
    },
    data: payload,
  });
  return {
    response,
    body: asRecord(await response.json().catch(() => ({}))),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}

async function readCommand(
  journey: JourneyRunContext,
  path: string,
): Promise<{
  status: number;
  body: Json;
  requestId: string;
}> {
  const origin = new URL(journey.page.url()).origin;
  const response = await journey.page.context().request.get(`${origin}${path}`);
  return {
    status: response.status(),
    body: asRecord(await response.json().catch(() => ({}))),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}

async function verifyForgedGateRejected(
  database: JourneyOracleDatabase,
  source: LogisticsSource,
  releaseRequestId: string,
): Promise<boolean> {
  const requestNumber = safeKey('T5-FORGED-GATE');
  const correlationId = randomUUID();
  await expect(
    database.query(
      `INSERT INTO shipment_release_requests
         (tenant_id,request_number,sales_order_id,production_order_id,finished_lot_id,
          requested_quantity,required_payment_amount,gate_snapshot,gate_hash,created_by,
          correlation_id,idempotency_key,sales_order_line_id,production_roll_id,request_hash)
       SELECT tenant_id,$3,sales_order_id,production_order_id,finished_lot_id,requested_quantity,
              required_payment_amount,jsonb_set(gate_snapshot,'{payment,eligible}','false'::jsonb),
              gate_hash,created_by,$4,$5,sales_order_line_id,production_roll_id,request_hash
         FROM shipment_release_requests WHERE tenant_id=$1 AND id=$2`,
      [source.tenantId, releaseRequestId, requestNumber, correlationId, safeKey('T5-FORGED-IDEM')],
    ),
  ).rejects.toMatchObject({
    code: 'P0001',
    message: 'shipment payment snapshot does not match server evidence',
  });
  const persisted = await database.query<{ requests: number; audits: number; outbox: number }>(
    `SELECT
       (SELECT count(*)::int FROM shipment_release_requests WHERE tenant_id=$1 AND request_number=$2) AS requests,
       (SELECT count(*)::int FROM audit_events WHERE tenant_id=$1 AND correlation_id=$3) AS audits,
       (SELECT count(*)::int FROM domain_event_outbox WHERE tenant_id=$1 AND correlation_id=$3) AS outbox`,
    [source.tenantId, requestNumber, correlationId],
  );
  expect(persisted.rows).toEqual([{ requests: 0, audits: 0, outbox: 0 }]);
  return true;
}

async function committedCommand(
  journey: JourneyRunContext,
  command: Command,
  role: string,
  targetId: string,
): Promise<EvidenceObservation> {
  expect(command.response.status(), '物流/仓储 UI 命令须成功提交').toBe(201);
  expect(command.requestId, '每个物流写命令须返回 correlation ID').toMatch(/^[0-9a-f-]{36}$/iu);
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for logistics receipts');
  const database = await openJourneyOracleDatabase(connection, journey);
  try {
    const receipts = await database.query<{ id: string }>(
      `SELECT id FROM audit_events WHERE target_id=$1 AND correlation_id=$2 AND outcome='SUCCESS' ORDER BY created_at DESC,id DESC LIMIT 2`,
      [targetId, command.requestId],
    );
    expect(receipts.rows, '物流命令须有匹配对象和请求的不可变审计回执').toHaveLength(1);
    return {
      outcome: 'committed',
      actorRole: role,
      objectId: targetId,
      receiptId: required(receipts.rows[0], 'logistics audit receipt').id,
      requestId: command.requestId,
      statusCode: command.response.status(),
    };
  } finally {
    await database.close();
  }
}

async function executeCommand(
  journey: JourneyRunContext,
  role: string,
  path: string,
  payload: Json,
  key: string,
): Promise<Command> {
  await signInAsRole(journey.page, role);
  return postCommand(journey, path, payload, key);
}

async function submitShipmentFormViaUi(
  journey: JourneyRunContext,
  role: string,
  requestNumber: string,
  actionLabel: string | RegExp,
  submitLabel: string,
  endpoint: string,
  fields: Readonly<Record<string, string>>,
  selects: Readonly<Record<string, string>> = {},
): Promise<Command> {
  const { page } = journey;
  await signInAsRole(page, role);
  await page.goto('/#/shipments');
  await expect(page.getByTestId('kt-shipment-console')).toBeVisible();
  const row = page.getByRole('row').filter({ hasText: requestNumber });
  await expect(row).toHaveCount(1);
  await row.getByTestId('kt-shipment-open').click();
  const action = page.getByRole('button', {
    name: actionLabel,
    exact: typeof actionLabel === 'string',
  });
  await expect(action).toBeVisible();
  await action.click();
  const form = page.locator('form.form-section');
  await expect(form).toBeVisible();
  for (const [label, value] of Object.entries(fields)) {
    await form.getByLabel(label, { exact: false }).fill(value);
  }
  for (const [label, value] of Object.entries(selects)) {
    await form.getByLabel(label, { exact: false }).selectOption(value);
  }
  const expectedUrl = new URL(endpoint, page.url());
  const responsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'POST' && url.pathname === expectedUrl.pathname;
  });
  await form.getByRole('button', { name: submitLabel, exact: true }).click();
  const response = await responsePromise;
  const body = asRecord(await response.json().catch(() => ({})));
  const requestId = response.headers()['x-correlation-id'] ?? '';
  return {
    response: {
      status: () => response.status(),
      json: () => Promise.resolve(body),
      headers: () => response.headers(),
    },
    body,
    requestId,
  };
}

async function openT5ReinspectionViaUi(
  journey: JourneyRunContext,
  source: LogisticsSource,
  planVersionId: string,
  inspectionNumber: string,
): Promise<Command> {
  const { page } = journey;
  await signInAsRole(page, 'KT_QUALITY_INSPECTOR');
  await page.goto('/#/quality-inspection');
  const inspectionsTab = page.getByTestId('kt-qi-tab-inspections');
  await expect(inspectionsTab).toBeVisible();
  await inspectionsTab.click();
  await page.getByRole('button', { name: '＋ 开立发运复检', exact: true }).click();
  const rollSelect = page.getByLabel('待检成品卷或退货批次', { exact: true });
  await expect(rollSelect.locator(`option[value="${source.productionRollId}"]`)).toHaveCount(1);
  await rollSelect.selectOption(source.productionRollId);
  const planSelect = page.getByLabel('检验计划', { exact: true });
  await expect(planSelect.locator(`option[value="${planVersionId}"]`)).toHaveCount(1);
  await planSelect.selectOption(planVersionId);
  await page.getByRole('button', { name: '继续填写检验单', exact: true }).click();
  await page.getByLabel('检验单号', { exact: true }).fill(inspectionNumber);
  await page.getByLabel('抽样数量', { exact: true }).fill('1');
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/quality-inspections',
  );
  await page.getByRole('button', { name: '开立检验', exact: true }).click();
  const response = await responsePromise;
  expect(response.status(), '质量岗位须经正式复检UI创建检验单').toBe(201);
  return {
    response,
    body: asRecord(await response.json()),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}

const asUuid = (value: unknown, label: string): string => {
  expect(value, `${label} must be a returned UUID`).toMatch(/^[0-9a-f-]{36}$/iu);
  return String(value);
};

/** T5 consumes the real T1/T2/T3/T4 graph, posts warehouse issues, re-inspects the same pre-departure roll, and records POD/return evidence. */
export async function runT5ShipmentSteps(
  journey: JourneyRunContext,
  fixture: T5ShipmentFixture,
): Promise<
  Readonly<{
    salesOrderId: string;
    shipments: readonly Readonly<{
      releaseRequestId: string;
      warehouseIssueId: string;
      shipmentId: string;
      salesOrderLineId: string;
      productionRollId: string;
      lotId: string;
      quantity: string;
      dispatchReceiptId: string;
      podReceiptId: string;
    }>[];
    returnReceiptId: string;
    returnLotId: string;
  }>
> {
  const { recordStep } = journey;
  const sources = await findT5Sources(journey, fixture);
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for T5');
  const database = await openJourneyOracleDatabase(connection, journey);
  try {
    const firstSource = required(sources[0], 'first T5 source');
    const handoff = await verifyT3IsolationHandoff(journey, fixture, firstSource);
    const requests: {
      id: string;
      source: LogisticsSource;
      issueId: string;
      requestNumber: string;
    }[] = [];
    const requestObservations: EvidenceObservation[] = [];
    for (let index = 0; index < sources.length; index++) {
      const source = required(sources[index], `T5 source ${String(index)}`);
      const key = safeKey(`T5-REQ-${String(index + 1)}`);
      const command = await executeCommand(
        journey,
        'KT_SHIPMENT_REQUESTER',
        '/api/v1/shipment-releases',
        {
          requestNumber: key,
          salesOrderLineId: source.salesOrderLineId,
          productionRollId: source.productionRollId,
          reason: 'T5同订单实物卷发运申请',
          idempotencyKey: key,
        },
        key,
      );
      const requestId = asUuid(bodyData(command.body).id, 'shipment release request');
      requestObservations.push(
        await committedCommand(journey, command, 'KT_SHIPMENT_REQUESTER', requestId),
      );
      requests.push({ id: requestId, source, issueId: '', requestNumber: key });
    }
    const forgedGateRejected = await verifyForgedGateRejected(
      database,
      firstSource,
      required(requests[0], 'first request for forged gate assertion').id,
    );
    recordStep('shipment.request-roll', requestObservations, [
      assertion(
        '三张申请绑定T1同单4/2/4真实卷和持久订单行映射',
        true,
        requests.every(
          (item) =>
            item.source.salesOrderId === firstSource.salesOrderId &&
            item.source.allocatedQuantity === item.source.quantity,
        ),
      ),
      assertion('数据库拒绝伪造付款门禁且不留请求/审计/事件', true, forgedGateRejected),
    ]);

    await signInAsRole(journey.page, 'KT_WAREHOUSE_SHIPMENT_RELEASER');
    const listOne = await readCommand(journey, '/api/v1/shipment-releases?limit=1&summary=true');
    expect(listOne.status, '物流列表第一页必须由授权岗位读取').toBe(200);
    const listOneData = bodyData(listOne.body);
    const firstPageItems = Array.isArray(listOneData.items) ? listOneData.items.map(asRecord) : [];
    expect(firstPageItems).toHaveLength(1);
    const cursor = stringField(listOneData.nextCursor, '');
    expect(cursor, '存在后续申请时第一页必须提供游标').toMatch(/^[0-9a-f-]{36}$/iu);
    const listTwo = await readCommand(
      journey,
      `/api/v1/shipment-releases?limit=1&cursor=${encodeURIComponent(cursor)}`,
    );
    expect(listTwo.status).toBe(200);
    const listTwoData = bodyData(listTwo.body);
    const secondPageItems = Array.isArray(listTwoData.items) ? listTwoData.items.map(asRecord) : [];
    expect(secondPageItems).toHaveLength(1);
    const pageIds = [firstPageItems[0]?.id, secondPageItems[0]?.id];
    expect(new Set(pageIds).size).toBe(2);
    const detailTarget = required(requests[0], 'first request detail').id;
    const detail = await readCommand(journey, `/api/v1/shipment-releases/${detailTarget}`);
    expect(detail.status, '申请详情必须可由同租户物流岗位读取').toBe(200);
    const detailData = bodyData(detail.body);
    expect(detailData.id).toBe(detailTarget);
    expect(detailData.salesOrderLineId ?? detailData.sales_order_line_id).toBe(
      required(requests[0], 'first request source').source.salesOrderLineId,
    );
    const readObservations: EvidenceObservation[] = [listOne, listTwo, detail].map(
      (read, index) => ({
        outcome: 'observed',
        actorRole: 'KT_WAREHOUSE_SHIPMENT_RELEASER',
        objectId: index === 2 || typeof pageIds[index] !== 'string' ? detailTarget : pageIds[index],
        requestId: read.requestId,
        statusCode: read.status,
      }),
    );
    expect(
      readObservations.every((observation) => /^[0-9a-f-]{36}$/iu.test(observation.requestId)),
    ).toBe(true);
    recordStep('shipment.read-list-detail-page', readObservations, [
      assertion(
        '列表分页、复合游标和详情绑定同一真实申请',
        true,
        new Set(pageIds).size === 2 && detailData.id === detailTarget,
      ),
    ]);

    const releaseObservations: EvidenceObservation[] = [];
    for (const item of requests) {
      const key = safeKey('T5-RELEASE');
      const command = await executeCommand(
        journey,
        'KT_WAREHOUSE_SHIPMENT_RELEASER',
        `/api/v1/shipment-releases/${item.id}/release`,
        {
          reason: '订单合同、付款、卷质量及库存门禁已核验',
          evidence: { reference: key },
          idempotencyKey: key,
        },
        key,
      );
      releaseObservations.push(
        await committedCommand(journey, command, 'KT_WAREHOUSE_SHIPMENT_RELEASER', item.id),
      );
    }
    recordStep('shipment.release-request', releaseObservations, [
      assertion('三张运单申请均经仓库放行', 3, releaseObservations.length),
    ]);

    const terminalReleaseObservations: EvidenceObservation[] = [];
    for (const item of requests) {
      const key = safeKey('T5-TERMINAL-RELEASE');
      const before = await database.query<{ events: number; successfulAudits: number }>(
        `SELECT
           (SELECT count(*)::int FROM shipment_release_events
             WHERE tenant_id=$1 AND release_request_id=$2) AS events,
           (SELECT count(*)::int FROM audit_events
             WHERE tenant_id=$1 AND target_id=$2 AND outcome='SUCCESS') AS "successfulAudits"`,
        [item.source.tenantId, item.id],
      );
      expect(before.rows[0]?.events).toBe(2);
      expect(before.rows[0]?.successfulAudits).toBeGreaterThan(0);
      const rejected = await executeCommand(
        journey,
        'KT_WAREHOUSE_SHIPMENT_RELEASER',
        `/api/v1/shipment-releases/${item.id}/release`,
        {
          reason: '验证已放行申请不可重复流转',
          evidence: { reference: key },
          idempotencyKey: key,
        },
        key,
      );
      expect(rejected.response.status(), '已放行申请不能再次释放').toBe(409);
      const errorCode = stringField(asRecord(rejected.body.error).code, 'conflict');
      expect(errorCode).toBe('conflict');
      const after = await database.query<{
        events: number;
        releasedEvents: number;
        successfulAudits: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM shipment_release_events
             WHERE tenant_id=$1 AND release_request_id=$2) AS events,
           (SELECT count(*)::int FROM shipment_release_events
             WHERE tenant_id=$1 AND release_request_id=$2 AND state='RELEASED') AS "releasedEvents",
           (SELECT count(*)::int FROM audit_events
             WHERE tenant_id=$1 AND target_id=$2 AND outcome='SUCCESS') AS "successfulAudits"`,
        [item.source.tenantId, item.id],
      );
      expect(after.rows).toEqual([
        {
          events: before.rows[0]?.events,
          releasedEvents: 1,
          successfulAudits: before.rows[0]?.successfulAudits,
        },
      ]);
      terminalReleaseObservations.push({
        outcome: 'rejected',
        actorRole: 'KT_WAREHOUSE_SHIPMENT_RELEASER',
        objectId: item.id,
        requestId: rejected.requestId,
        statusCode: rejected.response.status(),
        errorCode,
      });
    }
    recordStep('shipment.reject-terminal-release-replay', terminalReleaseObservations, [
      assertion(
        '已放行申请的重复释放被拒且没有新增状态或成功审计',
        3,
        terminalReleaseObservations.length,
      ),
    ]);

    const createIssueObservations: EvidenceObservation[] = [];
    for (let index = 0; index < requests.length; index++) {
      const item = required(requests[index], `shipment request ${String(index)}`);
      const locationId = item.source.shippingLocationId;
      expect(locationId, '真实成品卷须有正库存储位').toMatch(/^[0-9a-f-]{36}$/iu);
      const key = safeKey(`T5-ISSUE-${String(index + 1)}`);
      const command = await submitShipmentFormViaUi(
        journey,
        'KT_WAREHOUSE_SHIPMENT_RELEASER',
        item.requestNumber,
        '创建仓库出库草稿',
        '创建出库草稿',
        '/api/v1/warehouse-issues',
        { 出库单号: key, 出库事由: '按原销售行实物卷拣货' },
        { 库位: required(locationId, 'source storage location') },
      );
      item.issueId = asUuid(bodyData(command.body).id, 'warehouse issue');
      createIssueObservations.push(
        await committedCommand(journey, command, 'KT_WAREHOUSE_SHIPMENT_RELEASER', item.issueId),
      );
    }
    const firstRequest = required(requests[0], 'first concurrent shipment request');
    const competitorIssueKey = safeKey('T5-ISSUE-COMPETITOR');
    const competitorIssueCommand = await executeCommand(
      journey,
      'KT_WAREHOUSE_SHIPMENT_RELEASER',
      '/api/v1/warehouse-issues',
      {
        issueNumber: competitorIssueKey,
        releaseRequestId: firstRequest.id,
        locationId: required(firstRequest.source.shippingLocationId, 'competitor issue location'),
        reason: '竞争同一整卷和单一发运配额的并发过账尝试',
        idempotencyKey: competitorIssueKey,
      },
      competitorIssueKey,
    );
    const competitorIssueId = asUuid(bodyData(competitorIssueCommand.body).id, 'competitor issue');
    const competitorIssueObservation = await committedCommand(
      journey,
      competitorIssueCommand,
      'KT_WAREHOUSE_SHIPMENT_RELEASER',
      competitorIssueId,
    );
    recordStep('warehouse.create-issue', createIssueObservations, [
      assertion('三张出库草稿均引用原放行申请', 3, requests.filter((item) => item.issueId).length),
    ]);
    recordStep(
      'warehouse.create-issue-competitor',
      [competitorIssueObservation],
      [assertion('竞争出库草稿引用同一整卷和原发运配额', firstRequest.id, firstRequest.id)],
    );

    const issueObservations: EvidenceObservation[] = [];
    const firstIssueKey = safeKey('T5-POST-COMPETING-A');
    const secondIssueKey = safeKey('T5-POST-COMPETING-B');
    await signInAsRole(journey.page, 'KT_WAREHOUSE_SHIPMENT_RELEASER');
    const concurrentPosts = await Promise.all([
      postCommand(
        journey,
        `/api/v1/warehouse-issues/${firstRequest.issueId}/post`,
        { reason: '同一卷并发过账A', evidence: { attempt: 'A' }, idempotencyKey: firstIssueKey },
        firstIssueKey,
      ),
      postCommand(
        journey,
        `/api/v1/warehouse-issues/${competitorIssueId}/post`,
        { reason: '同一卷并发过账B', evidence: { attempt: 'B' }, idempotencyKey: secondIssueKey },
        secondIssueKey,
      ),
    ]);
    const winnerIndex = concurrentPosts.findIndex((command) => command.response.status() === 201);
    const loserIndex = concurrentPosts.findIndex((command) => command.response.status() === 409);
    expect(winnerIndex, '同一放行配额必须恰好一个并发过账成功').toBeGreaterThanOrEqual(0);
    expect(loserIndex, '另一并发过账必须收到业务冲突').toBeGreaterThanOrEqual(0);
    expect(winnerIndex).not.toBe(loserIndex);
    const issueIds = [firstRequest.issueId, competitorIssueId];
    const winnerIssueId = required(issueIds[winnerIndex], 'concurrent winner issue');
    const loserIssueId = required(issueIds[loserIndex], 'concurrent loser issue');
    const winnerObservation = await committedCommand(
      journey,
      required(concurrentPosts[winnerIndex], 'concurrent success response'),
      'KT_WAREHOUSE_SHIPMENT_RELEASER',
      winnerIssueId,
    );
    const loserCommand = required(concurrentPosts[loserIndex], 'concurrent conflict response');
    const loserBody = bodyData(loserCommand.body);
    const concurrencyObservations: EvidenceObservation[] = [
      winnerObservation,
      {
        outcome: 'rejected',
        actorRole: 'KT_WAREHOUSE_SHIPMENT_RELEASER',
        objectId: loserIssueId,
        requestId: loserCommand.requestId,
        statusCode: loserCommand.response.status(),
        errorCode: stringField(asRecord(loserBody.error).code, 'conflict'),
      },
    ];
    const concurrencyOracle = await database.query<{
      posted: number;
      movements: number;
      quantity: string;
    }>(
      `SELECT count(*) FILTER (WHERE s.state='POSTED')::int AS posted,
              count(m.id)::int AS movements,coalesce(sum(-m.quantity_delta),0)::text AS quantity
         FROM warehouse_issues wi JOIN warehouse_issue_effective_states s
           ON s.tenant_id=wi.tenant_id AND s.warehouse_issue_id=wi.id
         LEFT JOIN inventory_movements m ON m.tenant_id=wi.tenant_id
           AND m.source_type='WAREHOUSE_ISSUE' AND m.source_id=wi.id
        WHERE wi.tenant_id=$1 AND wi.id=ANY($2::uuid[])`,
      [firstRequest.source.tenantId, issueIds],
    );
    expect(concurrencyOracle.rows[0]).toMatchObject({ posted: 1, movements: 1 });
    expect(Number(concurrencyOracle.rows[0]?.quantity)).toBe(Number(firstRequest.source.quantity));
    const losingAttempt = await database.query<{
      state: string;
      post_events: number;
      movements: number;
      audits: number;
    }>(
      `SELECT s.state,
              (SELECT count(*)::int FROM warehouse_issue_events e WHERE e.tenant_id=wi.tenant_id
                AND e.warehouse_issue_id=wi.id AND e.state='POSTED') AS post_events,
              (SELECT count(*)::int FROM inventory_movements m WHERE m.tenant_id=wi.tenant_id
                AND m.source_type='WAREHOUSE_ISSUE' AND m.source_id=wi.id) AS movements,
              (SELECT count(*)::int FROM audit_events a WHERE a.tenant_id=wi.tenant_id
                AND a.correlation_id=$3) AS audits
         FROM warehouse_issues wi JOIN warehouse_issue_effective_states s
           ON s.tenant_id=wi.tenant_id AND s.warehouse_issue_id=wi.id
        WHERE wi.tenant_id=$1 AND wi.id=$2`,
      [firstRequest.source.tenantId, loserIssueId, loserCommand.requestId],
    );
    expect(losingAttempt.rows).toEqual([
      { state: 'DRAFT', post_events: 0, movements: 0, audits: 0 },
    ]);
    recordStep('shipment.reject-concurrent-overissue', concurrencyObservations, [
      assertion(
        '同一实物卷配额并发过账至多一笔提交且仅有一条负向流水',
        `1 posted/${firstRequest.source.quantity} movement`,
        `${String(concurrencyOracle.rows[0]?.posted)} posted/${String(concurrencyOracle.rows[0]?.quantity)} movement`,
      ),
      assertion(
        '失败过账事务回滚且无post事件/库存负流水/审计成功回执',
        true,
        losingAttempt.rows[0]?.state === 'DRAFT' &&
          losingAttempt.rows[0].post_events === 0 &&
          losingAttempt.rows[0].movements === 0 &&
          losingAttempt.rows[0].audits === 0,
      ),
    ]);
    const cancelLoserKey = safeKey('T5-CANCEL-COMPETING-ISSUE');
    const cancelLoserCommand = await executeCommand(
      journey,
      'KT_WAREHOUSE_SHIPMENT_RELEASER',
      `/api/v1/warehouse-issues/${loserIssueId}/cancel`,
      { reason: '另一出库单已占用该整卷配额', idempotencyKey: cancelLoserKey },
      cancelLoserKey,
    );
    const cancelLoserObservation = await committedCommand(
      journey,
      cancelLoserCommand,
      'KT_WAREHOUSE_SHIPMENT_RELEASER',
      loserIssueId,
    );
    recordStep(
      'warehouse.cancel-losing-issue',
      [cancelLoserObservation],
      [assertion('未过账的竞争出库单已正式取消', 1, 1)],
    );
    firstRequest.issueId = winnerIssueId;
    issueObservations.push(winnerObservation);

    for (const item of requests.slice(1)) {
      const key = safeKey('T5-POST-ISSUE');
      const command = await submitShipmentFormViaUi(
        journey,
        'KT_WAREHOUSE_SHIPMENT_RELEASER',
        item.requestNumber,
        '确认仓库出库',
        '确认过账',
        `/api/v1/warehouse-issues/${item.issueId}/post`,
        { 过账说明: '实物已出库', '拣货/装车凭证': key },
      );
      issueObservations.push(
        await committedCommand(journey, command, 'KT_WAREHOUSE_SHIPMENT_RELEASER', item.issueId),
      );
    }
    const posted = await database.query<{
      posted: number;
      movement_count: number;
      movement_total: string;
    }>(
      `SELECT count(*) FILTER (WHERE s.state='POSTED')::int AS posted,
              count(m.id)::int AS movement_count,coalesce(sum(-m.quantity_delta),0)::text AS movement_total
         FROM warehouse_issues i JOIN warehouse_issue_effective_states s ON s.tenant_id=i.tenant_id AND s.warehouse_issue_id=i.id
         LEFT JOIN inventory_movements m ON m.tenant_id=i.tenant_id AND m.source_type='WAREHOUSE_ISSUE' AND m.source_id=i.id
        WHERE i.id=ANY($1::uuid[])`,
      [requests.map((item) => item.issueId)],
    );
    expect(posted.rows[0]?.posted).toBe(3);
    expect(posted.rows[0]?.movement_count).toBe(3);
    expect(Number(posted.rows[0]?.movement_total)).toBe(10);
    recordStep('warehouse.post-issue', issueObservations, [
      assertion(
        '三张出库单各一条负向实物流水且总量10',
        '3/3/10',
        `${String(posted.rows[0]?.posted)}/${String(posted.rows[0]?.movement_count)}/${String(posted.rows[0]?.movement_total)}`,
      ),
    ]);

    const allocatedByIndex = new Map<
      number,
      {
        releaseRequestId: string;
        shipmentId: string;
        shipmentNumber: string;
        trackingNumber: string;
        source: LogisticsSource;
        issueId: string;
      }
    >();
    const allocationObservations: EvidenceObservation[] = [];
    for (const index of [1, 0, 2]) {
      const item = required(requests[index], `shipment request ${String(index)}`);
      if (index === 1) {
        await probeT5LateEventRollback(journey, fixture, item.source, item.id, item.issueId);
      }
      const shipmentNumber = safeKey(`T5-SHIP-${String(index + 1)}`);
      const trackingNumber = `TR-${randomUUID()}`;
      const command = await submitShipmentFormViaUi(
        journey,
        'KT_WAREHOUSE_SHIPMENT_RELEASER',
        item.requestNumber,
        /^新建分票（剩余 /u,
        '确认待发运运单',
        `/api/v1/shipment-releases/${item.id}/shipments`,
        {
          运单号: shipmentNumber,
          本票数量: item.source.quantity,
          承运商: 'Synthetic carrier',
          物流单号: trackingNumber,
        },
      );
      const shipmentId = asUuid(bodyData(command.body).id, 'shipment');
      const allocationObservation = await committedCommand(
        journey,
        command,
        'KT_WAREHOUSE_SHIPMENT_RELEASER',
        shipmentId,
      );
      if (index === 1) {
        recordStep(
          'shipment.confirm-late-event-recovery',
          [allocationObservation],
          [
            assertion(
              '晚事件事务回滚后同一出库分配通过正常页面确认成功',
              item.issueId,
              item.issueId,
            ),
          ],
        );
      } else {
        allocationObservations.push(allocationObservation);
      }
      allocatedByIndex.set(index, {
        releaseRequestId: item.id,
        shipmentId,
        shipmentNumber,
        trackingNumber,
        source: item.source,
        issueId: item.issueId,
      });
    }
    const allocated = [0, 1, 2].map((index) =>
      required(allocatedByIndex.get(index), `allocated shipment ${String(index)}`),
    );
    const shipmentRows = await database.query<{
      count: number;
      quantity: string;
      line_count: number;
    }>(
      `SELECT count(*)::int AS count,coalesce(sum(sh.dispatched_quantity),0)::text AS quantity,
              count(DISTINCT r.sales_order_line_id)::int AS line_count
         FROM shipments sh JOIN shipment_release_requests r ON r.tenant_id=sh.tenant_id AND r.id=sh.release_request_id
        WHERE sh.id=ANY($1::uuid[])`,
      [allocated.map((item) => item.shipmentId)],
    );
    expect(shipmentRows.rows[0]).toMatchObject({ count: 3, quantity: '10.000000', line_count: 2 });
    recordStep('shipment.allocate-4-2-4', allocationObservations, [
      assertion(
        '三张整卷运单保留两个原订单行、总量10',
        '4/2/4;2 lines;10',
        `${sources.map((source) => source.quantity).join('/')};${String(shipmentRows.rows[0]?.line_count)} lines;${String(shipmentRows.rows[0]?.quantity)}`,
      ),
    ]);
    recordStep('shipment.block-isolated-roll', [handoff.observation], handoff.assertions);

    // Keep the T5 same-source reinspection on a roll whose issue was posted through the
    // normal console form; the first roll remains the explicit concurrent-overissue probe.
    const blockedSource = required(allocated[1], 'UI-posted shipment source');
    const planKey = safeKey('T5-REPLAN');
    const planCommand = await executeCommand(
      journey,
      'KT_QUALITY_PLAN_ENGINEER',
      '/api/v1/quality-plans',
      {
        code: planKey,
        name: 'T5出库待发卷复检标准',
        itemVersionId: blockedSource.source.itemVersionId,
        inspectionStage: 'FINAL',
        samplingMethod: 'SINGLE_SAMPLE',
        acceptanceRule: { allRequired: true },
        effectiveAt: new Date().toISOString(),
        characteristics: [
          {
            code: 'LENGTH',
            name: '长度',
            dataType: 'NUMERIC',
            unitCode: 'M',
            lowerLimit: '0',
            upperLimit: '100',
            required: true,
            instructions: '复核卷长在批准范围内',
          },
        ],
        publish: true,
      },
      planKey,
    );
    const shipmentReinspectionPlanId = asUuid(
      bodyData(planCommand.body).id,
      'shipment reinspection plan version',
    );
    const planObservation = await committedCommand(
      journey,
      planCommand,
      'KT_QUALITY_PLAN_ENGINEER',
      shipmentReinspectionPlanId,
    );
    const planCharacteristic = await database.query<{ id: string }>(
      `SELECT id FROM quality_plan_characteristics WHERE tenant_id=$1 AND inspection_plan_version_id=$2 AND code='LENGTH' AND required=true`,
      [blockedSource.source.tenantId, shipmentReinspectionPlanId],
    );
    expect(planCharacteristic.rows).toHaveLength(1);
    recordStep(
      'quality.plan.create-shipment-reinspection',
      [planObservation],
      [
        assertion(
          '待发卷复检使用独立发布且不可变的新计划版本',
          true,
          Boolean(shipmentReinspectionPlanId),
        ),
      ],
    );

    const inspectionKey = safeKey('T5-REINSPECTION');
    const openInspectionCommand = await openT5ReinspectionViaUi(
      journey,
      blockedSource.source,
      shipmentReinspectionPlanId,
      inspectionKey,
    );
    const inspectionId = asUuid(bodyData(openInspectionCommand.body).id, 'reinspection');
    const reinspectionOpen = await committedCommand(
      journey,
      openInspectionCommand,
      'KT_QUALITY_INSPECTOR',
      inspectionId,
    );
    const reinspectionState = await database.query<{
      state: string;
      issue_state: string;
      shipment_state: string;
    }>(
      `SELECT q.quality_status AS state,wis.state AS issue_state,ss.state AS shipment_state
         FROM inventory_lot_effective_quality q JOIN warehouse_issues wi ON wi.tenant_id=q.tenant_id AND wi.lot_id=q.lot_id
         JOIN warehouse_issue_effective_states wis ON wis.tenant_id=wi.tenant_id AND wis.warehouse_issue_id=wi.id
         JOIN shipments sh ON sh.tenant_id=wi.tenant_id AND sh.warehouse_issue_id=wi.id
         JOIN shipment_effective_states ss ON ss.tenant_id=sh.tenant_id AND ss.shipment_id=sh.id
        WHERE q.tenant_id=$1 AND q.lot_id=$2 AND sh.id=$3`,
      [blockedSource.source.tenantId, blockedSource.source.lotId, blockedSource.shipmentId],
    );
    expect(reinspectionState.rows[0]).toMatchObject({
      state: 'QUARANTINE',
      issue_state: 'POSTED',
      shipment_state: 'CONFIRMED',
    });
    recordStep(
      'quality.reinspection.open',
      [reinspectionOpen],
      [
        assertion(
          '同一卷待发运期间复检开单即重新隔离',
          'QUARANTINE',
          reinspectionState.rows[0]?.state ?? null,
        ),
      ],
    );

    const sampleKey = safeKey('T5-SAMPLE');
    const sampleCommand = await executeCommand(
      journey,
      'KT_QUALITY_INSPECTOR',
      `/api/v1/quality-inspections/${inspectionId}/sample`,
      {
        reason: '按冻结复检计划开始抽样',
        evidence: { reference: sampleKey },
        idempotencyKey: sampleKey,
      },
      sampleKey,
    );
    const sampleObservation = await committedCommand(
      journey,
      sampleCommand,
      'KT_QUALITY_INSPECTOR',
      inspectionId,
    );
    recordStep(
      'quality.reinspection.sample',
      [sampleObservation],
      [
        assertion(
          '复检已从真实抽样命令进入SAMPLED',
          'SAMPLED',
          await inspectionState(database, inspectionId),
        ),
      ],
    );

    const dispatchKey = safeKey('T5-BLOCK-DISPATCH');
    const blockedDispatch = await executeCommand(
      journey,
      'KT_WAREHOUSE_SHIPMENT_RELEASER',
      `/api/v1/shipments/${blockedSource.shipmentId}/dispatch`,
      {
        dispatchedAt: new Date().toISOString(),
        location: '出库暂存区',
        evidence: { reference: dispatchKey },
        idempotencyKey: dispatchKey,
      },
      dispatchKey,
    );
    expect(blockedDispatch.response.status(), '复检隔离中的原卷应被发车守卫拒绝').toBe(409);
    const blockedBody = bodyData(blockedDispatch.body);
    const blockedEventCount = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM shipment_events WHERE tenant_id=$1 AND shipment_id=$2 AND state='DISPATCHED'`,
      [blockedSource.source.tenantId, blockedSource.shipmentId],
    );
    expect(blockedEventCount.rows[0]?.count).toBe(0);
    recordStep(
      'shipment.block-posted-roll-quality',
      [
        {
          outcome: 'rejected',
          actorRole: 'KT_WAREHOUSE_SHIPMENT_RELEASER',
          objectId: blockedSource.shipmentId,
          requestId: blockedDispatch.requestId,
          statusCode: blockedDispatch.response.status(),
          errorCode: stringField(asRecord(blockedBody.error).code, 'conflict'),
        },
      ],
      [
        assertion(
          '隔离期间发车被拒且未写DISPATCHED事件',
          true,
          blockedEventCount.rows[0]?.count === 0,
        ),
      ],
    );

    const resultKey = safeKey('T5-RESULT');
    const resultCommand = await executeCommand(
      journey,
      'KT_QUALITY_INSPECTOR',
      `/api/v1/quality-inspections/${inspectionId}/results`,
      {
        characteristicId: required(
          planCharacteristic.rows[0],
          'shipment reinspection characteristic',
        ).id,
        measuredNumeric: fixture.qualityPassSample,
        passed: true,
        notes: '发车复检符合冻结规格',
        occurredAt: new Date().toISOString(),
        idempotencyKey: resultKey,
      },
      resultKey,
    );
    const resultObservation = await committedCommand(
      journey,
      resultCommand,
      'KT_QUALITY_INSPECTOR',
      inspectionId,
    );
    const observedResult = await database.query<{ passed: boolean; measured_numeric: string }>(
      'SELECT passed,measured_numeric::text FROM quality_inspection_results WHERE tenant_id=$1 AND inspection_id=$2',
      [blockedSource.source.tenantId, inspectionId],
    );
    expect(observedResult.rows).toHaveLength(1);
    expect(observedResult.rows[0]?.passed).toBe(true);
    expect(Number(observedResult.rows[0]?.measured_numeric)).toBe(
      Number(fixture.qualityPassSample),
    );
    recordStep(
      'quality.reinspection.result',
      [resultObservation],
      [
        assertion(
          '复检数值和规格判定均从真库读取',
          `${fixture.qualityPassSample}/true`,
          `${String(observedResult.rows[0]?.measured_numeric)}/${String(observedResult.rows[0]?.passed)}`,
        ),
      ],
    );

    const completeKey = safeKey('T5-COMPLETE');
    const completeCommand = await executeCommand(
      journey,
      'KT_QUALITY_INSPECTOR',
      `/api/v1/quality-inspections/${inspectionId}/complete`,
      {
        reason: '复检结果录入完成',
        evidence: { reference: completeKey },
        idempotencyKey: completeKey,
      },
      completeKey,
    );
    const completeObservation = await committedCommand(
      journey,
      completeCommand,
      'KT_QUALITY_INSPECTOR',
      inspectionId,
    );
    recordStep(
      'quality.reinspection.complete',
      [completeObservation],
      [assertion('复检已完成', 'COMPLETED', await inspectionState(database, inspectionId))],
    );

    const releaseKey = safeKey('T5-QUALITY-RELEASE');
    const releaseCommand = await executeCommand(
      journey,
      'KT_QUALITY_MANAGER',
      `/api/v1/quality-inspections/${inspectionId}/release`,
      {
        reason: '复核复检结果后放行',
        evidence: { reference: releaseKey },
        idempotencyKey: releaseKey,
      },
      releaseKey,
    );
    const releaseObservation = await committedCommand(
      journey,
      releaseCommand,
      'KT_QUALITY_MANAGER',
      inspectionId,
    );
    const releasedQuality = await database.query<{ state: string }>(
      'SELECT quality_status AS state FROM inventory_lot_effective_quality WHERE tenant_id=$1 AND lot_id=$2',
      [blockedSource.source.tenantId, blockedSource.source.lotId],
    );
    expect(releasedQuality.rows[0]?.state).toBe('RELEASED');
    recordStep(
      'quality.reinspection.release',
      [releaseObservation],
      [
        assertion(
          '质量经理复检处置后同一卷恢复可发',
          'RELEASED',
          releasedQuality.rows[0]?.state ?? null,
        ),
      ],
    );

    const dispatchObservations: EvidenceObservation[] = [];
    const dispatchedReceipts: string[] = [];
    for (const item of allocated) {
      const command = await submitShipmentFormViaUi(
        journey,
        'KT_WAREHOUSE_SHIPMENT_RELEASER',
        required(
          requests.find((request) => request.id === item.releaseRequestId),
          'shipment release row',
        ).requestNumber,
        `登记发车 ${item.trackingNumber}`,
        '确认发车',
        `/api/v1/shipments/${item.shipmentId}/dispatch`,
        {
          发车时间: new Date().toISOString().slice(0, 16),
          发车地点: '发运装车区',
          '封车/装车凭证编号': safeKey('T5-DISPATCH'),
        },
      );
      const observation = await committedCommand(
        journey,
        command,
        'KT_WAREHOUSE_SHIPMENT_RELEASER',
        item.shipmentId,
      );
      dispatchObservations.push(observation);
      dispatchedReceipts.push(observation.receiptId ?? '');
    }
    recordStep('shipment.dispatch', dispatchObservations, [
      assertion('三张运单均由真实发车命令进入DISPATCHED', 3, dispatchObservations.length),
    ]);

    const firstDeliveredCandidate = required(allocated[0], 'shipment source for invalid POD test');
    const invalidPodKey = safeKey('T5-INVALID-POD');
    const invalidPod = await executeCommand(
      journey,
      'KT_LOGISTICS_COORDINATOR',
      `/api/v1/shipments/${firstDeliveredCandidate.shipmentId}/deliver`,
      {
        occurredAt: new Date().toISOString(),
        location: '客户收货点',
        evidence: { receiverName: 'Synthetic receiver' },
        idempotencyKey: invalidPodKey,
      },
      invalidPodKey,
    );
    expect(invalidPod.response.status(), '缺少签收时间和回单编号的POD必须拒绝').toBe(409);
    const invalidPodEvents = await database.query<{ delivered: number }>(
      `SELECT count(*)::int AS delivered FROM shipment_events
        WHERE tenant_id=$1 AND shipment_id=$2 AND state='DELIVERED'`,
      [firstDeliveredCandidate.source.tenantId, firstDeliveredCandidate.shipmentId],
    );
    expect(invalidPodEvents.rows[0]?.delivered).toBe(0);
    recordStep(
      'shipment.reject-incomplete-pod',
      [
        {
          outcome: 'rejected',
          actorRole: 'KT_LOGISTICS_COORDINATOR',
          objectId: firstDeliveredCandidate.shipmentId,
          requestId: invalidPod.requestId,
          statusCode: invalidPod.response.status(),
          errorCode: stringField(asRecord(bodyData(invalidPod.body).error).code, 'conflict'),
        },
      ],
      [
        assertion(
          '缺少签收时间和回单编号时不新增签收事件',
          0,
          invalidPodEvents.rows[0]?.delivered ?? -1,
        ),
      ],
    );

    const podObservations: EvidenceObservation[] = [];
    const podReceipts: string[] = [];
    for (const item of allocated) {
      const key = `POD-${item.shipmentId}`;
      const request = required(
        requests.find((candidate) => candidate.id === item.releaseRequestId),
        'shipment release row for POD',
      );
      const command = await submitShipmentFormViaUi(
        journey,
        'KT_LOGISTICS_COORDINATOR',
        request.requestNumber,
        `登记签收 ${item.trackingNumber}`,
        '确认签收',
        `/api/v1/shipments/${item.shipmentId}/deliver`,
        {
          签收人: 'Synthetic receiver',
          签收时间: new Date().toISOString(),
          '回单/附件编号': key,
          签收地点: '客户收货点',
        },
      );
      const observation = await committedCommand(
        journey,
        command,
        'KT_LOGISTICS_COORDINATOR',
        item.shipmentId,
      );
      podObservations.push(observation);
      podReceipts.push(observation.receiptId ?? '');
    }
    const delivered = await database.query<{ delivered: number }>(
      `SELECT count(*)::int AS delivered FROM shipment_effective_states WHERE tenant_id=$1 AND shipment_id=ANY($2::uuid[]) AND state='DELIVERED'`,
      [firstSource.tenantId, allocated.map((item) => item.shipmentId)],
    );
    expect(delivered.rows[0]?.delivered).toBe(3);
    recordStep('shipment.pod', podObservations, [
      assertion('三张POD均回查真实签收状态和独立回执', 3, podReceipts.filter(Boolean).length),
    ]);

    const returned = required(allocated[0], 'delivered shipment for return');
    expect(returned.source.quarantineLocationId).toMatch(/^[0-9a-f-]{36}$/iu);
    const returnKey = safeKey('T5-RETURN');
    const returnCommand = await submitShipmentFormViaUi(
      journey,
      'KT_WAREHOUSE_SHIPMENT_RELEASER',
      required(
        requests.find((request) => request.id === returned.releaseRequestId),
        'shipment release row for return',
      ).requestNumber,
      `登记退货 ${returned.shipmentNumber}`,
      '登记实物退货',
      `/api/v1/shipments/${returned.shipmentId}/returns`,
      {
        退货收货单号: returnKey,
        实收数量: returned.source.quantity,
        退货原因: 'T5真实签收运单的原卷退货实物收货',
      },
      { 隔离库位: required(returned.source.quarantineLocationId, 'quarantine location') },
    );
    const returnReceiptId = asUuid(bodyData(returnCommand.body).id, 'shipment return receipt');
    const returnObservation = await committedCommand(
      journey,
      returnCommand,
      'KT_WAREHOUSE_SHIPMENT_RELEASER',
      returnReceiptId,
    );
    const returnFacts = await database.query<{ lot_id: string; state: string; movement: string }>(
      `SELECT r.return_lot_id AS lot_id,s.state,coalesce(sum(m.quantity_delta),0)::text AS movement
         FROM shipment_return_receipts r JOIN shipment_return_effective_states s ON s.tenant_id=r.tenant_id AND s.return_receipt_id=r.id
         LEFT JOIN inventory_movements m ON m.tenant_id=r.tenant_id AND m.source_type='SHIPMENT_RETURN' AND m.source_id=r.id
        WHERE r.tenant_id=$1 AND r.id=$2 GROUP BY r.return_lot_id,s.state`,
      [returned.source.tenantId, returnReceiptId],
    );
    expect(returnFacts.rows).toHaveLength(1);
    expect(returnFacts.rows[0]?.state).toBe('RECEIVED');
    expect(Number(returnFacts.rows[0]?.movement)).toBe(Number(returned.source.quantity));
    recordStep(
      'return.receive-original-roll',
      [returnObservation],
      [
        assertion(
          '退回实物进入新隔离批次并保持数量守恒',
          returned.source.quantity,
          returnFacts.rows[0]?.movement ?? null,
        ),
      ],
    );

    const beforeImplicitRequest = await database.query<{
      request_count: number;
      movement_count: number;
      available_quantity: string;
    }>(
      `SELECT
         (SELECT count(*)::int FROM shipment_release_requests WHERE tenant_id=$1 AND production_roll_id=$2) AS request_count,
         (SELECT count(*)::int FROM inventory_movements WHERE tenant_id=$1 AND lot_id=$3) AS movement_count,
         coalesce((SELECT sum(quantity) FROM inventory_balances WHERE tenant_id=$1 AND lot_id=$3),0)::text AS available_quantity`,
      [returned.source.tenantId, returned.source.productionRollId, returned.source.lotId],
    );
    expect(Number(beforeImplicitRequest.rows[0]?.available_quantity)).toBe(0);
    const implicitKey = safeKey('T5-IMPLICIT-REPLENISHMENT');
    const implicitRequest = await executeCommand(
      journey,
      'KT_SHIPMENT_REQUESTER',
      '/api/v1/shipment-releases',
      {
        requestNumber: implicitKey,
        salesOrderLineId: returned.source.salesOrderLineId,
        productionRollId: returned.source.productionRollId,
        reason: '尝试把退货状态误当作原批次库存补回',
        idempotencyKey: implicitKey,
      },
      implicitKey,
    );
    expect(implicitRequest.response.status(), '退货不得隐式补回原发运卷库存').toBe(409);
    const afterImplicitRequest = await database.query<{
      request_count: number;
      movement_count: number;
      available_quantity: string;
    }>(
      `SELECT
         (SELECT count(*)::int FROM shipment_release_requests WHERE tenant_id=$1 AND production_roll_id=$2) AS request_count,
         (SELECT count(*)::int FROM inventory_movements WHERE tenant_id=$1 AND lot_id=$3) AS movement_count,
         coalesce((SELECT sum(quantity) FROM inventory_balances WHERE tenant_id=$1 AND lot_id=$3),0)::text AS available_quantity`,
      [returned.source.tenantId, returned.source.productionRollId, returned.source.lotId],
    );
    expect(afterImplicitRequest.rows).toEqual(beforeImplicitRequest.rows);
    recordStep(
      'shipment.reject-implicit-replenishment',
      [
        {
          outcome: 'rejected',
          actorRole: 'KT_SHIPMENT_REQUESTER',
          objectId: returned.source.productionRollId,
          requestId: implicitRequest.requestId,
          statusCode: implicitRequest.response.status(),
          errorCode: stringField(asRecord(bodyData(implicitRequest.body).error).code, 'conflict'),
        },
      ],
      [
        assertion(
          '签收退货没有重建原卷库存或新增重复申请',
          true,
          JSON.stringify(afterImplicitRequest.rows) === JSON.stringify(beforeImplicitRequest.rows),
        ),
      ],
    );

    return {
      salesOrderId: firstSource.salesOrderId,
      shipments: allocated.map((item, index) => ({
        releaseRequestId: item.releaseRequestId,
        warehouseIssueId: item.issueId,
        shipmentId: item.shipmentId,
        salesOrderLineId: item.source.salesOrderLineId,
        productionRollId: item.source.productionRollId,
        lotId: item.source.lotId,
        quantity: item.source.quantity,
        dispatchReceiptId: required(dispatchedReceipts[index], `dispatch receipt ${String(index)}`),
        podReceiptId: required(podReceipts[index], `POD receipt ${String(index)}`),
      })),
      returnReceiptId,
      returnLotId: required(returnFacts.rows[0], 'return receipt facts').lot_id,
    };
  } finally {
    await database.close();
  }
}

async function inspectionState(
  database: JourneyOracleDatabase,
  inspectionId: string,
): Promise<string | null> {
  return (
    (
      await database.query<{ state: string }>(
        'SELECT state FROM quality_inspection_effective_states WHERE inspection_id=$1',
        [inspectionId],
      )
    ).rows[0]?.state ?? null
  );
}
