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
import { readQualityIsolationHandoff, type QualityIsolationHandoff } from './logistics-handoff';
import { readT4ShipmentHandoff } from './t4-shipment-handoff';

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
  t3_rejected_request_count: number;
  t3_rejected_audit_count: number;
  t3_rejected_outbox_count: number;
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
  t3CorrelationId: string,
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
         WHERE sr.tenant_id=r.tenant_id AND sr.correlation_id=$6) AS t3_rejected_request_count,
       (SELECT count(*)::int FROM audit_events a
         WHERE a.tenant_id=r.tenant_id AND a.correlation_id=$6) AS t3_rejected_audit_count,
       (SELECT count(*)::int FROM domain_event_outbox e
         WHERE e.tenant_id=r.tenant_id AND e.correlation_id=$6) AS t3_rejected_outbox_count,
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
      t3CorrelationId,
    ],
  );
  expect(result.rows, '隔离/复检来源必须唯一绑定到当前工单实物卷').toHaveLength(1);
  return required(result.rows[0], 'T3 isolation oracle row');
};

/** Reads the exact T4-released request and verifies the historical T3 rejection wrote nothing. */
export async function verifyT3IsolationHandoff(
  journey: Pick<JourneyRunContext, 'page' | 'viewport'>,
  fixture: T5ShipmentFixture,
  source: LogisticsSource,
  handoff?: QualityIsolationHandoff,
): Promise<
  Readonly<{
    observation: EvidenceObservation;
    requestObservation: EvidenceObservation;
    existingRequest: Readonly<{
      id: string;
      source: LogisticsSource;
      issueId: string;
      requestNumber: string;
    }>;
    assertions: EvidenceAssertion[];
  }>
> {
  const actualHandoff = handoff ?? (await readQualityIsolationHandoff(journey));
  const t4Handoff = await readT4ShipmentHandoff(journey);
  expect(actualHandoff.orderId, 'handoff必须是同一销售订单').toBe(source.salesOrderId);
  expect(actualHandoff.rollId, 'handoff必须绑定T2创建的实际卷').toBe(source.productionRollId);
  expect(actualHandoff.statusCode).toBe(404);
  expect(actualHandoff.errorCode).toBe('not_found');
  expect(t4Handoff.tenantId).toBe(source.tenantId);
  expect(t4Handoff.salesOrderId).toBe(source.salesOrderId);
  expect(t4Handoff.salesOrderLineId).toBe(source.salesOrderLineId);
  expect(t4Handoff.productionOrderId).toBe(source.productionOrderId);
  expect(t4Handoff.productionRollId).toBe(source.productionRollId);
  expect(t4Handoff.requestNumber).toMatch(/^[A-Za-z0-9_-]{1,100}$/u);

  const { page } = journey;
  await signInAsRole(page, 'KT_SHIPMENT_REQUESTER');
  await page.goto('/#/shipments');
  await expect(page.getByTestId('kt-shipment-console')).toBeVisible();
  const readT4Release = async () => {
    const read = await readCommand(
      { page },
      `/api/v1/shipment-releases/${encodeURIComponent(t4Handoff.releaseRequestId)}`,
    );
    expect(read.status, 'T5 requester must read the exact T4 release request over HTTP').toBe(200);
    expect(read.requestId).toMatch(/^[0-9a-f-]{36}$/iu);
    const detail = bodyData(read.body);
    expect(detail.id).toBe(t4Handoff.releaseRequestId);
    expect(detail.requestNumber ?? detail.request_number).toBe(t4Handoff.requestNumber);
    expect(detail.salesOrderId ?? detail.sales_order_id).toBe(t4Handoff.salesOrderId);
    expect(detail.salesOrderLineId ?? detail.sales_order_line_id).toBe(t4Handoff.salesOrderLineId);
    expect(detail.productionOrderId ?? detail.production_order_id).toBe(
      t4Handoff.productionOrderId,
    );
    expect(detail.productionRollId ?? detail.production_roll_id).toBe(t4Handoff.productionRollId);
    expect(detail.finishedLotId ?? detail.finished_lot_id).toBe(source.lotId);
    expect(Number(detail.requestedQuantity ?? detail.requested_quantity)).toBe(
      Number(source.quantity),
    );
    expect(detail.state).toBe('RELEASED');
    return { ...read, detail };
  };
  const requesterRead = await readT4Release();
  const currentHandoffRead = await readT4Release();
  expect(actualHandoff.correlationId).not.toBe(requesterRead.requestId);
  expect(t4Handoff.requestCorrelationId).not.toBe(requesterRead.requestId);
  expect(t4Handoff.releaseCorrelationId).not.toBe(requesterRead.requestId);

  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for T3→T5 oracle checks');
  const database = await openJourneyOracleDatabase(connection, journey);
  try {
    const oracle = await inspectIsolationChain(
      database,
      source,
      fixture,
      actualHandoff.correlationId,
    );
    expect(oracle.order_id).toBe(actualHandoff.orderId);
    expect(oracle.line_id).toBe(source.salesOrderLineId);
    expect(oracle.roll_id).toBe(actualHandoff.rollId);
    expect(oracle.lot_id).toBe(source.lotId);
    expect(oracle.initial_failed_results).toBeGreaterThan(0);
    expect(oracle.reinspection_passed_results).toBeGreaterThan(0);
    expect(oracle.reinspection_release_receipts).toBeGreaterThan(0);
    expect(oracle.current_quality).toBe('RELEASED');
    expect(oracle.t3_rejected_request_count).toBe(0);
    expect(oracle.t3_rejected_audit_count).toBe(0);
    expect(oracle.t3_rejected_outbox_count).toBe(0);
    expect(oracle.quality_gate).toBe(true);

    const t4Request = await database.query<{
      tenant_id: string;
      request_number: string;
      sales_order_id: string;
      sales_order_line_id: string;
      production_order_id: string;
      production_roll_id: string;
      finished_lot_id: string;
      requested_quantity: string;
      state: string;
      release_events: number;
      same_roll_request_count: number;
    }>(
      `SELECT r.tenant_id,r.request_number,r.sales_order_id,r.sales_order_line_id,
              r.production_order_id,r.production_roll_id,r.finished_lot_id,
              r.requested_quantity::text AS requested_quantity,s.state,
              (SELECT count(*)::int FROM shipment_release_events e
                WHERE e.tenant_id=r.tenant_id AND e.release_request_id=r.id
                  AND e.correlation_id=$3 AND e.state='RELEASED') AS release_events,
              (SELECT count(*)::int FROM shipment_release_requests same_roll
                WHERE same_roll.tenant_id=$1 AND same_roll.sales_order_line_id=$5
                  AND same_roll.production_roll_id=$6) AS same_roll_request_count
         FROM shipment_release_requests r
         JOIN shipment_release_effective_states s ON s.tenant_id=r.tenant_id AND s.release_request_id=r.id
        WHERE r.tenant_id=$1 AND r.id=$2 AND r.correlation_id=$4`,
      [
        t4Handoff.tenantId,
        t4Handoff.releaseRequestId,
        t4Handoff.releaseCorrelationId,
        t4Handoff.requestCorrelationId,
      ],
    );
    expect(t4Request.rows).toHaveLength(1);
    expect(t4Request.rows[0]).toMatchObject({
      tenant_id: t4Handoff.tenantId,
      request_number: t4Handoff.requestNumber,
      sales_order_id: t4Handoff.salesOrderId,
      sales_order_line_id: t4Handoff.salesOrderLineId,
      production_order_id: t4Handoff.productionOrderId,
      production_roll_id: t4Handoff.productionRollId,
      finished_lot_id: source.lotId,
      requested_quantity: source.quantity,
      state: 'RELEASED',
      release_events: 1,
      same_roll_request_count: 1,
    });
    return {
      observation: {
        outcome: 'observed',
        actorRole: 'KT_SHIPMENT_REQUESTER',
        objectId: source.productionRollId,
        requestId: currentHandoffRead.requestId,
        statusCode: currentHandoffRead.status,
      },
      requestObservation: {
        outcome: 'observed',
        actorRole: 'KT_SHIPMENT_REQUESTER',
        objectId: t4Handoff.releaseRequestId,
        requestId: requesterRead.requestId,
        statusCode: requesterRead.status,
      },
      existingRequest: {
        id: t4Handoff.releaseRequestId,
        source,
        issueId: '',
        requestNumber: t4Handoff.requestNumber,
      },
      assertions: [
        assertion(
          't3_rejection_links_t2_order_and_roll',
          `${source.salesOrderId}/${source.productionRollId}`,
          `${oracle.order_id}/${oracle.roll_id}`,
        ),
        assertion(
          'isolation_rejects_shipment_request',
          '404 not_found',
          `${String(actualHandoff.statusCode)} ${actualHandoff.errorCode}`,
        ),
        assertion(
          't3_rejection_has_no_correlated_business_writes',
          '0 requests/audits/outbox',
          `${String(oracle.t3_rejected_request_count)}/${String(oracle.t3_rejected_audit_count)}/${String(oracle.t3_rejected_outbox_count)}`,
        ),
        assertion(
          'exactly_one_request_exists_for_t4_roll',
          1,
          t4Request.rows[0]?.same_roll_request_count ?? 0,
        ),
        assertion(
          't4_released_request_matches_same_order_line_workorder_roll',
          true,
          t4Request.rows[0]?.state === 'RELEASED' &&
            t4Request.rows[0].release_events === 1 &&
            requesterRead.detail.id === t4Handoff.releaseRequestId,
        ),
        assertion(
          't4_source_handoff_read_is_not_historical_t3_rejection',
          true,
          new Set([
            actualHandoff.correlationId,
            t4Handoff.requestCorrelationId,
            t4Handoff.releaseCorrelationId,
            requesterRead.requestId,
            currentHandoffRead.requestId,
          ]).size === 5,
        ),
        assertion(
          'first_inspection_failed_then_retest_released',
          true,
          oracle.initial_failed_results > 0 &&
            oracle.reinspection_passed_results > 0 &&
            oracle.reinspection_release_receipts > 0,
        ),
        assertion(
          'reinspection_restores_eligibility_without_prior_t3_request',
          true,
          oracle.current_quality === 'RELEASED' &&
            oracle.quality_gate &&
            oracle.t3_rejected_request_count === 0,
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
const safeKey = (prefix: string) => `${prefix}-${randomUUID().toUpperCase()}`;
type SessionWriteProof = Readonly<{ generation: string; csrfToken: string }>;

async function postCommand(
  journey: Pick<JourneyRunContext, 'page'>,
  path: string,
  payload: Json,
  key: string,
  proof: SessionWriteProof,
): Promise<Command> {
  const { page } = journey;
  const result = await page.evaluate(
    async ({ path, payload, key, proof }) => {
      const response = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-kingturf-session-generation': proof.generation,
          'x-kingturf-csrf': proof.csrfToken,
          'Idempotency-Key': key,
        },
        body: JSON.stringify(payload),
      });
      return {
        status: response.status,
        body: (await response.json().catch(() => ({}))) as unknown,
        headers: { 'x-correlation-id': response.headers.get('x-correlation-id') ?? '' },
      };
    },
    { path, payload, key, proof },
  );
  const body = asRecord(result.body);
  const response: HttpResponse = {
    status: () => result.status,
    json: () => Promise.resolve(body),
    headers: () => result.headers,
  };
  return {
    response,
    body,
    requestId: result.headers['x-correlation-id'],
  };
}

async function readCommand(
  journey: Pick<JourneyRunContext, 'page'>,
  path: string,
): Promise<{
  status: number;
  body: Json;
  requestId: string;
}> {
  const result = await journey.page.evaluate(async (requestPath) => {
    const response = await fetch(requestPath, { credentials: 'include' });
    return {
      status: response.status,
      body: (await response.json().catch(() => ({}))) as unknown,
      requestId: response.headers.get('x-correlation-id') ?? '',
    };
  }, path);
  return {
    status: result.status,
    body: asRecord(result.body),
    requestId: result.requestId,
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
  const proof = await signInAsRole(journey.page, role);
  return postCommand(journey, path, payload, key, proof);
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

async function createShipmentRequestViaUi(
  journey: JourneyRunContext,
  source: LogisticsSource,
  requestNumber: string,
): Promise<Command> {
  const { page } = journey;
  await signInAsRole(page, 'KT_SHIPMENT_REQUESTER');
  await page.goto('/#/shipments');
  await page.getByTestId('kt-shipment-create').click();
  const sourceSelect = page.getByLabel('可履约来源', { exact: true });
  const sourceOption = sourceSelect.locator('option').filter({ hasText: source.rollNumber });
  await expect(sourceOption, 'UI仅应显示与T2实物卷一致的可履约来源').toHaveCount(1);
  await sourceSelect.selectOption((await sourceOption.getAttribute('value')) ?? '');
  await page.getByRole('button', { name: '继续填写放行申请', exact: true }).click();
  const form = page.locator('form.form-section');
  await expect(form).toBeVisible();
  await form.getByLabel('放行申请号', { exact: true }).fill(requestNumber);
  await form.getByLabel('发货事由', { exact: true }).fill('T5同订单实物卷发运申请');
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/shipment-releases',
  );
  await form.getByRole('button', { name: '执行门禁检查', exact: true }).click();
  const response = await responsePromise;
  return {
    response: {
      status: () => response.status(),
      json: async () => asRecord(await response.json().catch(() => ({}))),
      headers: () => response.headers(),
    },
    body: asRecord(await response.json().catch(() => ({}))),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}

async function createReinspectionPlanViaUi(
  journey: JourneyRunContext,
  source: LogisticsSource,
  code: string,
): Promise<Command> {
  const { page } = journey;
  await signInAsRole(page, 'KT_QUALITY_PLAN_ENGINEER');
  await page.goto('/#/quality-inspection');
  const plansTab = page.getByTestId('kt-qi-tab-plans');
  await expect(plansTab).toBeVisible();
  await plansTab.click();
  await page.getByRole('button', { name: '＋ 创建检验计划', exact: true }).click();
  const form = page.locator('form.form-section');
  await expect(form).toBeVisible();
  await form.getByLabel('计划编码', { exact: true }).fill(code);
  await form.getByLabel('计划名称', { exact: true }).fill('T5出库待发卷复检标准');
  await form.getByLabel('物料版本编号', { exact: true }).selectOption(source.itemVersionId);
  await form.getByLabel('检验阶段', { exact: true }).selectOption('FINAL');
  await form.getByLabel('抽样方式', { exact: true }).fill('全检');
  await form.getByLabel('验收规则', { exact: true }).fill('全部必检项通过');
  const effectiveAt = new Date(Date.now() + 60_000).toISOString().slice(0, 16);
  await form.getByLabel('生效时间', { exact: true }).fill(effectiveAt);
  await form.getByLabel('特性编码', { exact: true }).fill('LENGTH');
  await form.getByLabel('特性名称', { exact: true }).fill('长度');
  await form.getByLabel('下限（可选）', { exact: true }).fill('0');
  await form.getByLabel('上限（可选）', { exact: true }).fill('100');
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/quality-plans',
  );
  await form.getByRole('button', { name: '保存并发布计划', exact: true }).click();
  const response = await responsePromise;
  const body = asRecord(await response.json().catch(() => ({})));
  return {
    response: {
      status: () => response.status(),
      json: () => Promise.resolve(body),
      headers: () => response.headers(),
    },
    body,
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}

async function submitReinspectionCommandViaUi(
  journey: JourneyRunContext,
  inspectionId: string,
  inspectionNumber: string,
  action: 'sample' | 'results' | 'complete' | 'release',
  key: string,
  characteristicId?: string,
  measuredValue?: string,
): Promise<Command> {
  const { page } = journey;
  await signInAsRole(page, action === 'release' ? 'KT_QUALITY_MANAGER' : 'KT_QUALITY_INSPECTOR');
  await page.goto('/#/quality-inspection');
  await page.getByTestId('kt-qi-tab-inspections').click();
  const row = page.getByRole('row').filter({ hasText: inspectionNumber });
  await expect(row).toHaveCount(1);
  await row.getByTestId('kt-qi-inspections-open').click();
  const commandLabel = {
    sample: '开始抽样',
    results: '记录检验结果',
    complete: '完成检验',
    release: '放行批次',
  }[action];
  await page.getByRole('button', { name: commandLabel, exact: true }).click();
  const form = page.locator('form.form-section');
  await expect(form).toBeVisible();
  if (action === 'results') {
    await form.getByLabel('特性编号', { exact: true }).selectOption(characteristicId ?? '');
    await form.getByLabel('实测数值', { exact: true }).fill(measuredValue ?? '');
    await form.getByLabel('通过（true/false）', { exact: true }).fill('true');
    await form.getByLabel('备注', { exact: true }).fill('发车复检符合冻结规格');
    await form.getByLabel('幂等键', { exact: true }).fill(key);
  } else {
    await form
      .getByLabel(action === 'release' ? '处置理由' : '操作理由', { exact: true })
      .fill('T5复检流程验证');
    await form.getByLabel('证据编号', { exact: true }).fill(key);
    await form.getByLabel('幂等键', { exact: true }).fill(key);
  }
  const endpoint = action === 'results' ? 'results' : action;
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname ===
        `/api/v1/quality-inspections/${inspectionId}/${endpoint}`,
  );
  await form
    .getByRole('button', {
      name: action === 'results' ? '保存结果' : `确认${commandLabel}`,
      exact: true,
    })
    .click();
  if (action === 'release')
    await page
      .getByRole('dialog')
      .getByRole('button', { name: `确认${commandLabel}`, exact: true })
      .click();
  const response = await responsePromise;
  const body = asRecord(await response.json().catch(() => ({})));
  return {
    response: {
      status: () => response.status(),
      json: () => Promise.resolve(body),
      headers: () => response.headers(),
    },
    body,
    requestId: response.headers()['x-correlation-id'] ?? '',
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
    }[] = [handoff.existingRequest];
    const requestObservations: EvidenceObservation[] = [handoff.requestObservation];
    for (let index = 1; index < sources.length; index++) {
      const source = required(sources[index], `T5 source ${String(index)}`);
      const key = safeKey(`T5-REQ-${String(index + 1)}`);
      const command = await createShipmentRequestViaUi(journey, source, key);
      const requestId = asUuid(bodyData(command.body).id, 'shipment release request');
      requestObservations.push(
        await committedCommand(journey, command, 'KT_SHIPMENT_REQUESTER', requestId),
      );
      requests.push({ id: requestId, source, issueId: '', requestNumber: key });
    }
    const forgedGateSource = required(sources[1], 'second roll for forged gate assertion');
    const forgedGateRejected = await verifyForgedGateRejected(
      database,
      forgedGateSource,
      required(requests[1], 'first new T5 request for forged gate assertion').id,
    );
    recordStep('shipment.request-roll', requestObservations, [
      assertion(
        't1_order_lines_map_to_real_4_2_4_rolls',
        true,
        requests.every(
          (item) =>
            item.source.salesOrderId === firstSource.salesOrderId &&
            item.source.allocatedQuantity === item.source.quantity,
        ),
      ),
      assertion(
        't4_released_first_roll_is_reused_without_duplicate_request',
        1,
        requests.filter((item) => item.id === handoff.existingRequest.id).length,
      ),
      assertion('forged_payment_gate_rejected_without_writes', true, forgedGateRejected),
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
        'shipment_list_pages_and_detail_share_identity',
        true,
        new Set(pageIds).size === 2 && detailData.id === detailTarget,
      ),
    ]);

    const releaseObservations: EvidenceObservation[] = [];
    const carriedT4Request = required(requests[0], 'carried T4 release request');
    const carriedRead = await readCommand(
      journey,
      `/api/v1/shipment-releases/${encodeURIComponent(carriedT4Request.id)}`,
    );
    expect(carriedRead.status, 'warehouse releaser must read the already released T4 request').toBe(
      200,
    );
    expect(bodyData(carriedRead.body).state).toBe('RELEASED');
    releaseObservations.push({
      outcome: 'observed',
      actorRole: 'KT_WAREHOUSE_SHIPMENT_RELEASER',
      objectId: carriedT4Request.id,
      requestId: carriedRead.requestId,
      statusCode: carriedRead.status,
    });
    for (const item of requests.slice(1)) {
      const key = safeKey('T5-RELEASE');
      const command = await submitShipmentFormViaUi(
        journey,
        'KT_WAREHOUSE_SHIPMENT_RELEASER',
        item.requestNumber,
        '执行仓库放行',
        '确认仓库放行',
        `/api/v1/shipment-releases/${item.id}/release`,
        { 决定理由: '订单合同、付款、卷质量及库存门禁已核验', 审批凭证编号: key },
      );
      releaseObservations.push(
        await committedCommand(journey, command, 'KT_WAREHOUSE_SHIPMENT_RELEASER', item.id),
      );
    }
    const allRequestsReleased = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM shipment_release_effective_states
        WHERE tenant_id=$1 AND release_request_id=ANY($2::uuid[]) AND state='RELEASED'`,
      [firstSource.tenantId, requests.map((item) => item.id)],
    );
    expect(allRequestsReleased.rows[0]?.count).toBe(3);
    recordStep('shipment.release-request', releaseObservations, [
      assertion('three_shipment_requests_released', 3, allRequestsReleased.rows[0]?.count ?? 0),
    ]);

    const terminalReleaseObservations: EvidenceObservation[] = [];
    const terminalReleaseErrorCodes: string[] = [];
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
      const errorCode = stringField(asRecord(rejected.body.error).code, '');
      expect(errorCode).toBe('conflict');
      terminalReleaseErrorCodes.push(errorCode);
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
        errorCode: errorCode.toUpperCase(),
      });
    }
    recordStep('shipment.reject-terminal-release-replay', terminalReleaseObservations, [
      assertion(
        'duplicate_release_rejected_without_new_event_or_audit',
        3,
        terminalReleaseObservations.length,
      ),
      assertion(
        'terminal_release_rejection_code',
        true,
        terminalReleaseErrorCodes.length === 3 &&
          terminalReleaseErrorCodes.every((errorCode) => errorCode === 'conflict'),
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
    const competitorLink = await database.query<{
      release_request_id: string;
      production_roll_id: string;
    }>(
      `SELECT wi.release_request_id,rr.production_roll_id
         FROM warehouse_issues wi
         JOIN shipment_release_requests rr ON rr.tenant_id=wi.tenant_id AND rr.id=wi.release_request_id
        WHERE wi.tenant_id=$1 AND wi.id=$2`,
      [firstRequest.source.tenantId, competitorIssueId],
    );
    expect(competitorLink.rows).toHaveLength(1);
    const competitorIssueObservation = await committedCommand(
      journey,
      competitorIssueCommand,
      'KT_WAREHOUSE_SHIPMENT_RELEASER',
      competitorIssueId,
    );
    recordStep('warehouse.create-issue', createIssueObservations, [
      assertion(
        'three_issue_drafts_reference_release_requests',
        3,
        requests.filter((item) => item.issueId).length,
      ),
    ]);
    recordStep(
      'warehouse.create-issue-competitor',
      [competitorIssueObservation],
      [
        assertion(
          'competing_issue_uses_same_release_request',
          firstRequest.id,
          competitorLink.rows[0]?.release_request_id ?? '',
        ),
        assertion(
          'competing_issue_uses_same_roll',
          firstRequest.source.productionRollId,
          competitorLink.rows[0]?.production_roll_id ?? '',
        ),
      ],
    );

    const issueObservations: EvidenceObservation[] = [];
    const firstIssueKey = safeKey('T5-POST-COMPETING-A');
    const secondIssueKey = safeKey('T5-POST-COMPETING-B');
    const issueProof = await signInAsRole(journey.page, 'KT_WAREHOUSE_SHIPMENT_RELEASER');
    const concurrentPosts = await Promise.all([
      postCommand(
        journey,
        `/api/v1/warehouse-issues/${firstRequest.issueId}/post`,
        { reason: '同一卷并发过账A', evidence: { attempt: 'A' }, idempotencyKey: firstIssueKey },
        firstIssueKey,
        issueProof,
      ),
      postCommand(
        journey,
        `/api/v1/warehouse-issues/${competitorIssueId}/post`,
        { reason: '同一卷并发过账B', evidence: { attempt: 'B' }, idempotencyKey: secondIssueKey },
        secondIssueKey,
        issueProof,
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
    const loserErrorCode = stringField(asRecord(loserBody.error).code, '');
    expect(loserErrorCode).toBe('conflict');
    const concurrencyObservations: EvidenceObservation[] = [
      winnerObservation,
      {
        outcome: 'rejected',
        actorRole: 'KT_WAREHOUSE_SHIPMENT_RELEASER',
        objectId: loserIssueId,
        requestId: loserCommand.requestId,
        statusCode: loserCommand.response.status(),
        errorCode: loserErrorCode.toUpperCase(),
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
        'one_concurrent_issue_posts_for_one_roll_quota',
        `1 posted/${firstRequest.source.quantity} movement`,
        `${String(concurrencyOracle.rows[0]?.posted)} posted/${String(concurrencyOracle.rows[0]?.quantity)} movement`,
      ),
      assertion(
        'losing_issue_rolls_back_event_movement_and_audit',
        true,
        losingAttempt.rows[0]?.state === 'DRAFT' &&
          losingAttempt.rows[0].post_events === 0 &&
          losingAttempt.rows[0].movements === 0 &&
          losingAttempt.rows[0].audits === 0,
      ),
      assertion('concurrent_overissue_error_code', 'conflict', loserErrorCode),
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
    const cancelledIssue = await database.query<{ state: string }>(
      `SELECT state FROM warehouse_issue_effective_states
        WHERE tenant_id=$1 AND warehouse_issue_id=$2`,
      [firstRequest.source.tenantId, loserIssueId],
    );
    recordStep(
      'warehouse.cancel-losing-issue',
      [cancelLoserObservation],
      [
        assertion(
          'losing_competing_issue_cancelled',
          'CANCELLED',
          cancelledIssue.rows[0]?.state ?? '',
        ),
      ],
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
        'three_posted_issues_move_ten_units',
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
    let rollbackAssertions: EvidenceAssertion[] = [];
    for (const index of [1, 0, 2]) {
      const item = required(requests[index], `shipment request ${String(index)}`);
      if (index === 1) {
        const rollback = await probeT5LateEventRollback(
          journey,
          fixture,
          item.source,
          item.id,
          item.issueId,
        );
        allocationObservations.push(rollback.observation);
        rollbackAssertions = rollback.assertions;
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
      allocationObservations.push(allocationObservation);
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
      ...rollbackAssertions,
      assertion(
        'shipments_keep_two_order_lines_and_ten_units',
        '4/2/4;2 lines;10',
        `${sources.map((source) => source.quantity).join('/')};${String(shipmentRows.rows[0]?.line_count)} lines;${String(shipmentRows.rows[0]?.quantity)}`,
      ),
    ]);
    recordStep('shipment.block-isolated-roll', [handoff.observation], handoff.assertions);

    // Keep the T5 same-source reinspection on a roll whose issue was posted through the
    // normal console form; the first roll remains the explicit concurrent-overissue probe.
    const blockedSource = required(allocated[1], 'UI-posted shipment source');
    const planKey = safeKey('T5-REPLAN');
    const planCommand = await createReinspectionPlanViaUi(journey, blockedSource.source, planKey);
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
          'reinspection_uses_new_published_plan_revision',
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
          'inspection_open_reisolates_pending_shipment_roll',
          'QUARANTINE',
          reinspectionState.rows[0]?.state ?? null,
        ),
      ],
    );

    const sampleKey = safeKey('T5-SAMPLE');
    const sampleCommand = await submitReinspectionCommandViaUi(
      journey,
      inspectionId,
      inspectionKey,
      'sample',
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
          'reinspection_sampling_command_commits',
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
    const blockedErrorCode = stringField(asRecord(blockedBody.error).code, '');
    expect(blockedErrorCode).toBe('conflict');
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
          errorCode: blockedErrorCode.toUpperCase(),
        },
      ],
      [
        assertion(
          'dispatch_rejected_without_event_during_isolation',
          true,
          blockedEventCount.rows[0]?.count === 0,
        ),
        assertion('isolated_dispatch_error_code', 'conflict', blockedErrorCode),
      ],
    );

    const resultKey = safeKey('T5-RESULT');
    const resultCommand = await submitReinspectionCommandViaUi(
      journey,
      inspectionId,
      inspectionKey,
      'results',
      resultKey,
      required(planCharacteristic.rows[0], 'shipment reinspection characteristic').id,
      fixture.qualityPassSample,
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
          'reinspection_results_match_database_specification',
          `${fixture.qualityPassSample}/true`,
          `${String(observedResult.rows[0]?.measured_numeric)}/${String(observedResult.rows[0]?.passed)}`,
        ),
      ],
    );

    const completeKey = safeKey('T5-COMPLETE');
    const completeCommand = await submitReinspectionCommandViaUi(
      journey,
      inspectionId,
      inspectionKey,
      'complete',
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
      [
        assertion(
          'reinspection_state_is_completed',
          'COMPLETED',
          await inspectionState(database, inspectionId),
        ),
      ],
    );

    const releaseKey = safeKey('T5-QUALITY-RELEASE');
    const releaseCommand = await submitReinspectionCommandViaUi(
      journey,
      inspectionId,
      inspectionKey,
      'release',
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
          'quality_release_restores_same_roll_shippability',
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
      assertion('all_three_shipments_dispatched', 3, dispatchObservations.length),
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
    const invalidPodErrorCode = stringField(
      asRecord(bodyData(invalidPod.body).error).code,
      'conflict',
    );
    expect(invalidPodErrorCode).toBe('conflict');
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
          errorCode: invalidPodErrorCode.toUpperCase(),
        },
      ],
      [
        assertion(
          'pod_without_time_and_receipt_is_rejected',
          0,
          invalidPodEvents.rows[0]?.delivered ?? -1,
        ),
        assertion('incomplete_pod_error_code', 'conflict', invalidPodErrorCode),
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
      assertion('three_pod_receipts_persisted', 3, podReceipts.filter(Boolean).length),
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
          'returned_quantity_enters_new_quarantine_lot',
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
    const implicitRequestErrorCode = stringField(
      asRecord(bodyData(implicitRequest.body).error).code,
      'conflict',
    );
    expect(implicitRequestErrorCode).toBe('conflict');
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
          errorCode: implicitRequestErrorCode.toUpperCase(),
        },
      ],
      [
        assertion(
          'return_does_not_restock_original_roll_or_duplicate_request',
          true,
          JSON.stringify(afterImplicitRequest.rows) === JSON.stringify(beforeImplicitRequest.rows),
        ),
        assertion('implicit_replenishment_error_code', 'conflict', implicitRequestErrorCode),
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
