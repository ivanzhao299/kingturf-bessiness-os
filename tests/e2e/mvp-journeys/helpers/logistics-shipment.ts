import { expect, type Locator } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import {
  signInAsRole,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from '../../journey-driver';
import { findLogisticsSourceByWorkOrder, type LogisticsSource } from './logistics-source';
import {
  probeT5LateEventRollback,
  probeT5SevenUnitConfirmationRace,
  type T5LateEventRollbackFixture,
} from './t5-shipment-rollback';
import { openJourneyOracleDatabase, type JourneyOracleDatabase } from './local-database';
import { readQualityIsolationHandoff, type QualityIsolationHandoff } from './logistics-handoff';
import { readT4ShipmentHandoff } from './t4-shipment-handoff';
import { fundT5ShipmentRace } from './t4-cash';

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
          AND qi.inspection_plan_version_id=$5 AND qis.state='DISPOSITIONED' AND qr.passed=true) AS reinspection_passed_results,
       (SELECT count(*)::int FROM quality_inspections qi
         JOIN inventory_lot_quality_events lqe
           ON lqe.tenant_id=qi.tenant_id AND lqe.lot_id=qi.lot_id
          AND lqe.inspection_id=qi.id AND lqe.state='RELEASED'
         JOIN audit_events a ON a.organization_id=qi.tenant_id AND a.target_id=qi.id
          AND a.correlation_id=lqe.correlation_id
        WHERE qi.tenant_id=r.tenant_id AND qi.source_type='PRODUCTION_ROLL' AND qi.source_id=r.id
          AND qi.inspection_plan_version_id=$5 AND a.action='quality-inspection.released' AND a.outcome='SUCCESS') AS reinspection_release_receipts,
       q.quality_status AS current_quality,
       (SELECT count(*)::int FROM shipment_release_requests sr
         WHERE sr.tenant_id=r.tenant_id AND sr.correlation_id=$6) AS t3_rejected_request_count,
       (SELECT count(*)::int FROM audit_events a
         WHERE a.organization_id=r.tenant_id AND a.correlation_id=$6) AS t3_rejected_audit_count,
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
  await signInFresh(page, 'KT_SHIPMENT_REQUESTER');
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
        t4Handoff.salesOrderLineId,
        t4Handoff.productionRollId,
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
          '0/0/0',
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
  quarantineLocationId: string,
): Promise<readonly LogisticsSource[]> {
  const sources = await Promise.all(
    [0, 1, 2].map((index) =>
      findLogisticsSourceByWorkOrder(journey, fixture.workOrderNumber, index, quarantineLocationId),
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
const accessibleFieldName = (label: string) =>
  new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:\\s*必填)?$`, 'u');
const textFormField = (container: Locator, label: string) => {
  const name = accessibleFieldName(label);
  return container.getByRole('textbox', { name }).or(container.getByRole('spinbutton', { name }));
};
const selectFormField = (container: Locator, label: string) =>
  container.getByRole('combobox', { name: accessibleFieldName(label) });
const fillFormField = async (container: Locator, label: string, value: string) => {
  const field = textFormField(container, label);
  await expect(field, `${label}文本控件应唯一`).toHaveCount(1);
  await field.fill(value);
};
const chooseFormField = async (container: Locator, label: string, value: string) => {
  const field = selectFormField(container, label);
  await expect(field, `${label}选择控件应唯一`).toHaveCount(1);
  await field.selectOption(value);
};
async function closeOpenDrawer(page: JourneyRunContext['page']): Promise<void> {
  const drawerOverlay = page.locator('[data-drawer-overlay="true"]');
  if (await drawerOverlay.count()) {
    const closeDrawer = page.getByRole('button', { name: '关闭详情', exact: true });
    if (await closeDrawer.count()) await closeDrawer.click();
    else await page.keyboard.press('Escape');
    await expect(drawerOverlay, '执行下一条物流操作前应先关闭当前业务抽屉').toHaveCount(0);
  }
}
async function logoutCurrentUser(page: JourneyRunContext['page']): Promise<void> {
  await closeOpenDrawer(page);
  const profile = page.locator('summary.profile-chip');
  if (!(await profile.count())) return;
  await profile.click();
  const button = page.getByRole('button', { name: '退出登录', exact: true });
  if (await button.count()) {
    await button.click();
    await expect(page.getByPlaceholder('账号')).toBeVisible();
  }
}
async function signInFresh(
  page: JourneyRunContext['page'],
  role: string,
): ReturnType<typeof signInAsRole> {
  await logoutCurrentUser(page);
  return signInAsRole(page, role);
}
async function signInAsRoleIfNeeded(
  page: JourneyRunContext['page'],
  role: string,
): Promise<Awaited<ReturnType<typeof signInAsRole>> | undefined> {
  const label = await page
    .locator('summary.profile-chip')
    .getAttribute('aria-label')
    .catch(() => null);
  if (label?.includes(role)) return;
  await signInFresh(page, role);
}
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
  journey: JourneyRunContext,
  database: JourneyOracleDatabase,
  source: LogisticsSource,
  releaseRequestId: string,
): Promise<boolean> {
  const requestNumber = safeKey('T5-FORGED-GATE');
  const idempotencyKey = safeKey('T5-FORGED-IDEM');
  const rejected = await executeCommand(
    journey,
    'KT_SHIPMENT_REQUESTER',
    '/api/v1/shipment-releases',
    {
      requestNumber,
      salesOrderLineId: source.salesOrderLineId,
      productionRollId: source.productionRollId,
      reason: '尝试从客户端伪造付款门禁快照',
      idempotencyKey,
      gateSnapshot: { payment: { eligible: false } },
    },
    idempotencyKey,
  );
  expect(rejected.response.status(), 'API必须拒绝客户端提交的付款门禁快照').toBe(400);
  const errorCode = stringField(asRecord(rejected.body.error).code, '');
  expect(errorCode).toBe('invalid_request');
  expect(rejected.requestId).toMatch(/^[0-9a-f-]{36}$/iu);
  const persisted = await database.query<{
    requests: number;
    audits: number;
    outbox: number;
    existing_request_count: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM shipment_release_requests WHERE tenant_id=$1 AND request_number=$2) AS requests,
       (SELECT count(*)::int FROM audit_events WHERE organization_id=$1 AND correlation_id=$3) AS audits,
       (SELECT count(*)::int FROM domain_event_outbox WHERE tenant_id=$1 AND correlation_id=$3) AS outbox,
       (SELECT count(*)::int FROM shipment_release_requests r
        WHERE r.tenant_id=$1 AND r.id=$4 AND r.finished_lot_id=$5) AS existing_request_count`,
    [source.tenantId, requestNumber, rejected.requestId, releaseRequestId, source.lotId],
  );
  expect(persisted.rows).toEqual([
    { requests: 0, audits: 0, outbox: 0, existing_request_count: 1 },
  ]);
  return true;
}

async function committedCommand(
  journey: JourneyRunContext,
  command: Command,
  role: string,
  targetId: string,
  expectedStatus: number,
  expectedAction = '',
): Promise<EvidenceObservation> {
  expect(command.response.status(), '物流/仓储 UI 命令须成功提交').toBe(expectedStatus);
  expect(command.requestId, '每个物流写命令须返回 correlation ID').toMatch(/^[0-9a-f-]{36}$/iu);
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for logistics receipts');
  const session = await journey.page.evaluate(async () => {
    const response = await fetch('/api/v1/auth/session', { credentials: 'include' });
    const body = (await response.json()) as { employeeId?: unknown; companyId?: unknown };
    return { status: response.status, employeeId: body.employeeId, companyId: body.companyId };
  });
  expect(session.status, '操作岗位会话应仍有效').toBe(200);
  expect(session.employeeId).toMatch(/^[0-9a-f-]{36}$/iu);
  expect(session.companyId).toMatch(/^[0-9a-f-]{36}$/iu);
  const database = await openJourneyOracleDatabase(connection, journey);
  try {
    const receipts = await database.query<{
      id: string;
      organization_id: string;
      actor_id: string;
      action: string;
    }>(
      `SELECT id,organization_id,actor_id,action FROM audit_events
        WHERE organization_id=$1 AND target_id=$2 AND correlation_id=$3
          AND outcome='SUCCESS' AND ($4='' OR action=$4)
        ORDER BY occurred_at DESC,id DESC LIMIT 2`,
      [session.companyId, targetId, command.requestId, expectedAction],
    );
    expect(
      receipts.rows,
      '命令须有匹配组织、员工、动作、对象与 correlation 的审计回执',
    ).toHaveLength(1);
    expect(receipts.rows[0]).toMatchObject({
      organization_id: session.companyId,
      actor_id: session.employeeId,
      action: expectedAction,
    });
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

async function committedShipmentReleaseCommand(
  journey: JourneyRunContext,
  command: Command,
  role: string,
  releaseRequestId: string,
  expectedTenantId: string,
): Promise<EvidenceObservation> {
  expect(command.response.status(), '发运放行 UI 命令须成功提交').toBe(201);
  expect(command.requestId, '发运放行命令须返回 correlation ID').toMatch(/^[0-9a-f-]{36}$/iu);
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for logistics receipts');
  const session = await journey.page.evaluate(async () => {
    const response = await fetch('/api/v1/auth/session', { credentials: 'include' });
    const body = (await response.json()) as { employeeId?: unknown };
    return { status: response.status, employeeId: body.employeeId };
  });
  expect(session.status, '发运放行岗位会话应仍有效').toBe(200);
  expect(session.employeeId).toMatch(/^[0-9a-f-]{36}$/iu);
  const database = await openJourneyOracleDatabase(connection, journey);
  try {
    const receipts = await database.query<{ id: string; tenant_id: string; actor_id: string }>(
      `SELECT e.id,e.tenant_id,e.actor_id FROM shipment_release_events e
        JOIN shipment_release_requests r ON r.tenant_id=e.tenant_id AND r.id=e.release_request_id
        WHERE e.tenant_id=$3 AND e.release_request_id=$1 AND e.correlation_id=$2 AND e.state='RELEASED'`,
      [releaseRequestId, command.requestId, expectedTenantId],
    );
    expect(receipts.rows, '发运放行命令须有匹配请求与 correlation 的 RELEASED 事件').toHaveLength(
      1,
    );
    expect(receipts.rows[0]).toMatchObject({
      tenant_id: expectedTenantId,
      actor_id: session.employeeId,
    });
    return {
      outcome: 'committed',
      actorRole: role,
      objectId: releaseRequestId,
      receiptId: required(receipts.rows[0], 'shipment release event').id,
      requestId: command.requestId,
      statusCode: command.response.status(),
    };
  } finally {
    await database.close();
  }
}

async function committedShipmentEventCommand(
  journey: JourneyRunContext,
  command: Command,
  role: string,
  shipmentId: string,
  tenantId: string,
  state: 'DELIVERED',
): Promise<EvidenceObservation> {
  expect(command.response.status(), 'POD UI 命令须成功提交').toBe(201);
  expect(command.requestId, 'POD 命令须返回 correlation ID').toMatch(/^[0-9a-f-]{36}$/iu);
  const session = await journey.page.evaluate(async () => {
    const response = await fetch('/api/v1/auth/session', { credentials: 'include' });
    const body = (await response.json()) as { employeeId?: unknown; companyId?: unknown };
    return { status: response.status, employeeId: body.employeeId, companyId: body.companyId };
  });
  expect(session.status).toBe(200);
  expect(session.employeeId).toMatch(/^[0-9a-f-]{36}$/iu);
  expect(session.companyId).toBe(tenantId);
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for logistics receipts');
  const database = await openJourneyOracleDatabase(connection, journey);
  try {
    const receipts = await database.query<{ id: string; tenant_id: string; actor_id: string }>(
      `SELECT id,tenant_id,actor_id FROM shipment_events
        WHERE tenant_id=$1 AND shipment_id=$2 AND correlation_id=$3 AND state=$4`,
      [tenantId, shipmentId, command.requestId, state],
    );
    expect(receipts.rows, 'POD 写命令须有同租户、同运单、同员工与 correlation 事件').toHaveLength(
      1,
    );
    expect(receipts.rows[0]).toMatchObject({ tenant_id: tenantId, actor_id: session.employeeId });
    return {
      outcome: 'committed',
      actorRole: role,
      objectId: shipmentId,
      receiptId: required(receipts.rows[0], 'shipment event').id,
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
  const proof = await signInFresh(journey.page, role);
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
  confirmation = false,
): Promise<Command> {
  const { page } = journey;
  await signInAsRoleIfNeeded(page, role);
  await closeOpenDrawer(page);
  const responses: string[] = [];
  const captureResponse = (response: import('@playwright/test').Response) => {
    const url = new URL(response.url());
    if (url.origin === new URL(page.url()).origin && url.pathname.startsWith('/api/')) {
      const retryAfter = response.headers()['retry-after'];
      responses.push(
        `${response.request().method()} ${url.pathname} ${String(response.status())}${retryAfter ? ` retry-after=${retryAfter}` : ''}`,
      );
    }
  };
  page.on('response', captureResponse);
  try {
    if (new URL(page.url()).hash !== '#/shipments') await page.goto('/#/shipments');
    await expect(page.getByTestId('kt-shipment-console')).toBeVisible();
  } catch (error: unknown) {
    throw new Error(
      `shipment console unavailable for ${role}; API responses: ${responses.join(' | ')}`,
      { cause: error },
    );
  } finally {
    page.off('response', captureResponse);
  }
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
    await fillFormField(form, label, value);
  }
  for (const [label, value] of Object.entries(selects)) {
    await chooseFormField(form, label, value);
  }
  const expectedUrl = new URL(endpoint, page.url());
  const responsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'POST' && url.pathname === expectedUrl.pathname;
  });
  await form.getByRole('button', { name: submitLabel, exact: true }).click();
  if (confirmation) {
    const dialog = page.getByRole('alertdialog');
    await expect(dialog, `${submitLabel}必须有显式确认步骤`).toBeVisible();
    await dialog.getByRole('button', { name: submitLabel, exact: true }).click();
  }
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
  // verifyT3IsolationHandoff has already authenticated this page as the requester.
  await closeOpenDrawer(page);
  if (new URL(page.url()).hash !== '#/shipments') await page.goto('/#/shipments');
  const sourceResponsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === 'GET' && url.pathname === '/api/v1/shipment-request-sources'
    );
  });
  await page.getByTestId('kt-shipment-create').click();
  const sourceResponse = await sourceResponsePromise;
  expect(sourceResponse.status(), '请求人应能读取可履约来源列表').toBe(200);
  const sourcePayload = asRecord(await sourceResponse.json());
  const sourceRows = Array.isArray(sourcePayload.items)
    ? sourcePayload.items.map((item) => asRecord(item))
    : [];
  const matchingRows = sourceRows.filter(
    (item) =>
      item.salesOrderLineId === source.salesOrderLineId &&
      item.productionRollId === source.productionRollId,
  );
  expect(matchingRows, '真实来源 GET DTO 应包含指定T2订单行与生产卷').toHaveLength(1);
  expect(matchingRows[0]).toMatchObject({
    salesOrderNumber: expect.any(String),
    salesOrderLineId: source.salesOrderLineId,
    productionOrderNumber: source.productionOrderNumber,
    productionRollId: source.productionRollId,
    rollNumber: source.rollNumber,
    finishedLotId: source.lotId,
    lotNumber: source.lotNumber,
    quantity: Number(source.quantity),
  });
  const sourceRegion = page.getByRole('region', { name: '发货履约来源选择' });
  const sourceSelect = sourceRegion.getByRole('combobox', { name: '可履约来源' });
  await expect(sourceSelect, '发货来源选择器应在履约来源区域内可见').toBeVisible();
  const expectedOptionValue = `${source.salesOrderLineId}:${source.productionRollId}`;
  const sourceOption = sourceSelect.locator(`option[value="${expectedOptionValue}"]`);
  await expect(sourceOption, 'UI可履约来源应唯一匹配T2实物卷').toHaveCount(1);
  await sourceSelect.selectOption(expectedOptionValue);
  await page.getByRole('button', { name: '继续填写放行申请', exact: true }).click();
  const form = page.locator('form.form-section');
  await expect(form).toBeVisible();
  await fillFormField(form, '放行申请号', requestNumber);
  await fillFormField(form, '发货事由', 'T5同订单实物卷发运申请');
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
  await signInFresh(page, 'KT_QUALITY_PLAN_ENGINEER');
  await page.goto('/#/quality-inspection');
  const plansTab = page.getByTestId('kt-qi-tab-plans');
  await expect(plansTab).toBeVisible();
  await plansTab.click();
  await page.getByRole('button', { name: '＋ 创建检验计划', exact: true }).click();
  const form = page.locator('form.form-section');
  await expect(form).toBeVisible();
  await fillFormField(form, '计划编码', code);
  await fillFormField(form, '计划名称', 'T5出库待发卷复检标准');
  await chooseFormField(form, '物料版本编号', source.itemVersionId);
  await chooseFormField(form, '检验阶段', 'FINAL');
  await fillFormField(form, '抽样方式', '全检');
  await fillFormField(form, '验收规则', '全部必检项通过');
  const effectiveAt = new Date(Date.now() - 60_000).toISOString().slice(0, 16);
  await fillFormField(form, '生效时间', effectiveAt);
  await fillFormField(form, '特性编码', 'LENGTH');
  await fillFormField(form, '特性名称', '长度');
  await fillFormField(form, '下限（可选）', '0');
  await fillFormField(form, '上限（可选）', '100');
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/quality-plans',
  );
  await form.getByRole('button', { name: '保存并发布计划', exact: true }).click();
  const confirmation = page.getByRole('alertdialog');
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button', { name: '保存并发布计划', exact: true }).click();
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
  await signInFresh(page, action === 'release' ? 'KT_QUALITY_MANAGER' : 'KT_QUALITY_INSPECTOR');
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
    await chooseFormField(form, '特性编号', characteristicId ?? '');
    await fillFormField(form, '实测数值', measuredValue ?? '');
    await fillFormField(form, '通过（true/false）', 'true');
    await fillFormField(form, '备注', '发车复检符合冻结规格');
    await fillFormField(form, '幂等键', key);
  } else {
    await fillFormField(form, action === 'release' ? '处置理由' : '操作理由', 'T5复检流程验证');
    await fillFormField(form, '证据编号', key);
    await fillFormField(form, '幂等键', key);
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
      .getByRole('alertdialog')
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
  await signInFresh(page, 'KT_QUALITY_INSPECTOR');
  await page.goto('/#/quality-inspection');
  const inspectionsTab = page.getByTestId('kt-qi-tab-inspections');
  await expect(inspectionsTab).toBeVisible();
  await inspectionsTab.click();
  await page.getByRole('button', { name: '＋ 开立发运复检', exact: true }).click();
  const sourcePicker = page.getByRole('region', { name: '开立检验来源选择' });
  await expect(sourcePicker).toBeVisible();
  const rollSelect = selectFormField(sourcePicker, '待检成品卷或退货批次');
  await expect(rollSelect.locator(`option[value="${source.productionRollId}"]`)).toHaveCount(1);
  await rollSelect.selectOption(source.productionRollId);
  const planSelect = selectFormField(sourcePicker, '检验计划');
  await expect(planSelect.locator(`option[value="${planVersionId}"]`)).toHaveCount(1);
  await planSelect.selectOption(planVersionId);
  await page.getByRole('button', { name: '继续填写检验单', exact: true }).click();
  const inspectionForm = page.locator('form.form-section');
  await expect(inspectionForm).toBeVisible();
  await fillFormField(inspectionForm, '检验单号', inspectionNumber);
  await fillFormField(inspectionForm, '抽样数量', '1');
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
  quarantineLocationId: string,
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
  const sources = await findT5Sources(journey, fixture, quarantineLocationId);
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for T5');
  const database = await openJourneyOracleDatabase(connection, journey);
  try {
    const firstSource = required(sources[0], 'first T5 source');
    const handoff = await verifyT3IsolationHandoff(journey, fixture, firstSource);
    const creditHandoff = await readT4ShipmentHandoff(journey, 'credit');
    expect(creditHandoff.tenantId).toBe(firstSource.tenantId);
    const creditOrder = await database.query<{ order_number: string }>(
      `SELECT order_number FROM production_orders WHERE tenant_id=$1 AND id=$2`,
      [creditHandoff.tenantId, creditHandoff.productionOrderId],
    );
    expect(creditOrder.rows).toHaveLength(1);
    const creditSources = await Promise.all(
      [0, 1].map((index) =>
        findLogisticsSourceByWorkOrder(
          journey,
          required(creditOrder.rows[0], 'T4 credit work order').order_number,
          index,
        ),
      ),
    );
    const creditSource = required(
      creditSources.find((source) => source.productionRollId === creditHandoff.productionRollId),
      'T4 credit handoff production roll',
    );
    expect(creditSource).toMatchObject({
      tenantId: creditHandoff.tenantId,
      salesOrderId: creditHandoff.salesOrderId,
      salesOrderLineId: creditHandoff.salesOrderLineId,
      productionOrderId: creditHandoff.productionOrderId,
      productionRollId: creditHandoff.productionRollId,
      quantity: '7.000000',
    });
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
        await committedCommand(
          journey,
          command,
          'KT_SHIPMENT_REQUESTER',
          requestId,
          201,
          'shipment.release-requested',
        ),
      );
      requests.push({ id: requestId, source, issueId: '', requestNumber: key });
    }
    const forgedGateSource = required(sources[1], 'second roll for forged gate assertion');
    const forgedGateRejected = await verifyForgedGateRejected(
      journey,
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

    await signInFresh(journey.page, 'KT_WAREHOUSE_SHIPMENT_RELEASER');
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
        {},
        true,
      );
      releaseObservations.push(
        await committedShipmentReleaseCommand(
          journey,
          command,
          'KT_WAREHOUSE_SHIPMENT_RELEASER',
          item.id,
          item.source.tenantId,
        ),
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
             WHERE organization_id=$1 AND target_id=$2 AND outcome='SUCCESS') AS "successfulAudits"`,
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
             WHERE organization_id=$1 AND target_id=$2 AND outcome='SUCCESS') AS "successfulAudits"`,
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
      const balances = await database.query<{
        location_id: string;
        location_code: string;
        location_type: string;
        quantity: string;
      }>(
        `SELECT b.location_id,l.code AS location_code,l.location_type,b.quantity::text AS quantity
           FROM inventory_balances b JOIN inventory_locations l
             ON l.tenant_id=b.tenant_id AND l.id=b.location_id
          WHERE b.tenant_id=$1 AND b.lot_id=$2 ORDER BY l.location_type,l.code`,
        [item.source.tenantId, item.source.lotId],
      );
      expect(
        typeof locationId === 'string' && /^[0-9a-f-]{36}$/iu.test(locationId),
        `真实成品卷 ${item.source.rollNumber} 须有正数 STORAGE 库存；真实余额=${JSON.stringify(balances.rows)}`,
      ).toBe(true);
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
        await committedCommand(
          journey,
          command,
          'KT_WAREHOUSE_SHIPMENT_RELEASER',
          item.issueId,
          200,
          'warehouse.issue-created',
        ),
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
      200,
      'warehouse.issue-created',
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
    const issueProof = await signInFresh(journey.page, 'KT_WAREHOUSE_SHIPMENT_RELEASER');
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
    const winnerIndex = concurrentPosts.findIndex((command) => command.response.status() === 200);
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
      200,
      'warehouse.issue-posted',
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
              (SELECT count(*)::int FROM audit_events a WHERE a.organization_id=wi.tenant_id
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
      200,
      'warehouse.issue-cancelled',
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
        await committedCommand(
          journey,
          command,
          'KT_WAREHOUSE_SHIPMENT_RELEASER',
          item.issueId,
          200,
          'warehouse.issue-posted',
        ),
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
        `${String(posted.rows[0]?.posted)}/${String(posted.rows[0]?.movement_count)}/${String(Number(posted.rows[0]?.movement_total))}`,
      ),
    ]);

    const creditReleaseRead = await readCommand(
      journey,
      `/api/v1/shipment-releases/${encodeURIComponent(creditHandoff.releaseRequestId)}`,
    );
    expect(creditReleaseRead.status, '仓储岗位应读取T4真实7单位赊销放行申请').toBe(200);
    const creditReleaseDto = bodyData(creditReleaseRead.body);
    expect(creditReleaseDto).toMatchObject({
      id: creditHandoff.releaseRequestId,
      state: 'RELEASED',
    });
    const creditReleaseOracle = await database.query<{
      request_number: string;
      sales_order_id: string;
      sales_order_line_id: string;
      production_order_id: string;
      production_roll_id: string;
      state: string;
      requested_quantity: string;
    }>(
      `SELECT r.request_number,r.sales_order_id,r.sales_order_line_id,r.production_order_id,
              r.production_roll_id,s.state,r.requested_quantity::text
         FROM shipment_release_requests r
         JOIN shipment_release_effective_states s ON s.tenant_id=r.tenant_id AND s.release_request_id=r.id
        WHERE r.tenant_id=$1 AND r.id=$2`,
      [creditHandoff.tenantId, creditHandoff.releaseRequestId],
    );
    expect(creditReleaseOracle.rows).toHaveLength(1);
    expect(creditReleaseOracle.rows[0]).toMatchObject({
      request_number: creditHandoff.requestNumber,
      sales_order_id: creditHandoff.salesOrderId,
      sales_order_line_id: creditHandoff.salesOrderLineId,
      production_order_id: creditHandoff.productionOrderId,
      production_roll_id: creditHandoff.productionRollId,
      state: 'RELEASED',
      requested_quantity: '7.000000',
    });
    const creditReleaseObservation: EvidenceObservation = {
      outcome: 'observed',
      actorRole: 'KT_WAREHOUSE_SHIPMENT_RELEASER',
      objectId: creditHandoff.releaseRequestId,
      requestId: creditReleaseRead.requestId,
      statusCode: creditReleaseRead.status,
    };
    const creditIssueKey = safeKey('T5-CREDIT-7-ISSUE');
    const creditIssueCreate = await submitShipmentFormViaUi(
      journey,
      'KT_WAREHOUSE_SHIPMENT_RELEASER',
      creditHandoff.requestNumber,
      '创建仓库出库草稿',
      '创建出库草稿',
      '/api/v1/warehouse-issues',
      { 出库单号: creditIssueKey, 出库事由: 'T4赊销7单位实卷并发确认样本' },
      { 库位: required(creditSource.shippingLocationId, '7-unit source storage location') },
    );
    const creditIssueId = asUuid(bodyData(creditIssueCreate.body).id, 'T4 credit warehouse issue');
    const creditIssueCreateObservation = await committedCommand(
      journey,
      creditIssueCreate,
      'KT_WAREHOUSE_SHIPMENT_RELEASER',
      creditIssueId,
      200,
      'warehouse.issue-created',
    );
    const creditIssuePostKey = safeKey('T5-CREDIT-7-POST');
    const creditIssuePost = await submitShipmentFormViaUi(
      journey,
      'KT_WAREHOUSE_SHIPMENT_RELEASER',
      creditHandoff.requestNumber,
      '确认仓库出库',
      '确认过账',
      `/api/v1/warehouse-issues/${creditIssueId}/post`,
      { 过账说明: 'T4赊销7单位实卷过账', '拣货/装车凭证': creditIssuePostKey },
    );
    const creditIssuePostObservation = await committedCommand(
      journey,
      creditIssuePost,
      'KT_WAREHOUSE_SHIPMENT_RELEASER',
      creditIssueId,
      200,
      'warehouse.issue-posted',
    );
    const creditIssueOracle = await database.query<{
      state: string;
      issue_quantity: string;
      movement_count: number;
      movement_quantity: string;
      release_request_id: string;
    }>(
      `SELECT s.state,i.quantity::text AS issue_quantity,
              count(m.id)::int AS movement_count,coalesce(sum(-m.quantity_delta),0)::text AS movement_quantity,
              i.release_request_id
         FROM warehouse_issues i
         JOIN warehouse_issue_effective_states s ON s.tenant_id=i.tenant_id AND s.warehouse_issue_id=i.id
         LEFT JOIN inventory_movements m ON m.tenant_id=i.tenant_id AND m.source_type='WAREHOUSE_ISSUE' AND m.source_id=i.id
        WHERE i.tenant_id=$1 AND i.id=$2 GROUP BY s.state,i.quantity,i.release_request_id`,
      [creditSource.tenantId, creditIssueId],
    );
    expect(creditIssueOracle.rows).toEqual([
      {
        state: 'POSTED',
        issue_quantity: '7.000000',
        movement_count: 1,
        movement_quantity: '7.000000',
        release_request_id: creditHandoff.releaseRequestId,
      },
    ]);
    recordStep(
      'warehouse.post-credit-7-issue',
      [creditReleaseObservation, creditIssueCreateObservation, creditIssuePostObservation],
      [
        assertion(
          't4_credit_release_binds_exact_seven_unit_roll',
          creditHandoff.productionRollId,
          creditSource.productionRollId,
        ),
        assertion(
          'credit_issue_posts_exact_seven_units',
          '7',
          String(Number(creditIssueOracle.rows[0]?.movement_quantity)),
        ),
      ],
    );
    await logoutCurrentUser(journey.page);
    await fundT5ShipmentRace(journey, creditSource.tenantId, creditSource.salesOrderId);
    await probeT5SevenUnitConfirmationRace(
      journey,
      creditSource,
      creditHandoff.releaseRequestId,
      creditIssueId,
    );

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
        await logoutCurrentUser(journey.page);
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
        {},
        true,
      );
      const shipmentId = asUuid(bodyData(command.body).id, 'shipment');
      const allocationObservation = await committedCommand(
        journey,
        command,
        'KT_WAREHOUSE_SHIPMENT_RELEASER',
        shipmentId,
        200,
        'shipment.confirmed',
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
        `${sources.map((source) => String(Number(source.quantity))).join('/')};${String(shipmentRows.rows[0]?.line_count)} lines;${String(Number(shipmentRows.rows[0]?.quantity))}`,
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
      201,
      'quality-plan.created',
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
      201,
      'quality-inspection.opened',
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
      201,
      'quality-inspection.sampled',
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
      201,
      'quality-inspection.result-recorded',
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
          `${String(Number(observedResult.rows[0]?.measured_numeric))}/${String(observedResult.rows[0]?.passed)}`,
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
      201,
      'quality-inspection.completed',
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
      201,
      'quality-inspection.released',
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
        {},
        true,
      );
      const observation = await committedCommand(
        journey,
        command,
        'KT_WAREHOUSE_SHIPMENT_RELEASER',
        item.shipmentId,
        200,
        'shipment.dispatched',
      );
      dispatchObservations.push(observation);
      dispatchedReceipts.push(observation.receiptId ?? '');
    }
    const dispatchOracle = await database.query<{
      shipment_id: string;
      state: string;
      matching_events: number;
      matching_audits: number;
    }>(
      `WITH expected AS (
         SELECT * FROM unnest($2::uuid[],$3::uuid[]) AS e(shipment_id,correlation_id)
       )
       SELECT expected.shipment_id,s.state,
         count(DISTINCT se.id) FILTER (
           WHERE se.state='DISPATCHED' AND se.correlation_id=expected.correlation_id
         )::int AS matching_events,
         count(DISTINCT a.id) FILTER (
           WHERE a.action='shipment.dispatched' AND a.outcome='SUCCESS'
             AND a.correlation_id=expected.correlation_id
         )::int AS matching_audits
        FROM expected
        JOIN shipments sh ON sh.tenant_id=$1 AND sh.id=expected.shipment_id
        JOIN shipment_effective_states s ON s.tenant_id=sh.tenant_id AND s.shipment_id=sh.id
        LEFT JOIN shipment_events se ON se.tenant_id=sh.tenant_id AND se.shipment_id=sh.id
        LEFT JOIN audit_events a ON a.organization_id=sh.tenant_id AND a.target_id=sh.id
       GROUP BY expected.shipment_id,s.state ORDER BY expected.shipment_id`,
      [
        firstSource.tenantId,
        allocated.map((item) => item.shipmentId),
        dispatchObservations.map((item) => required(item.requestId, 'dispatch correlation')),
      ],
    );
    expect(dispatchOracle.rows).toHaveLength(3);
    expect(
      dispatchOracle.rows.every(
        (row) =>
          row.state === 'DISPATCHED' && row.matching_events === 1 && row.matching_audits === 1,
      ),
      '三张实际运单都应有同租户、同运单、同 correlation 的 DISPATCHED 事件与审计回执',
    ).toBe(true);
    recordStep('shipment.dispatch', dispatchObservations, [
      assertion(
        'all_three_shipments_dispatched',
        3,
        dispatchOracle.rows.filter((row) => row.state === 'DISPATCHED').length,
      ),
      assertion(
        'dispatch_events_and_audits_match_each_correlation',
        '3/3',
        `${String(dispatchOracle.rows.filter((row) => row.matching_events === 1).length)}/${String(dispatchOracle.rows.filter((row) => row.matching_audits === 1).length)}`,
      ),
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
        {},
        true,
      );
      const observation = await committedShipmentEventCommand(
        journey,
        command,
        'KT_LOGISTICS_COORDINATOR',
        item.shipmentId,
        item.source.tenantId,
        'DELIVERED',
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

    const returned = required(allocated[1], 'delivered two-unit shipment for return');
    expect(returned.source.quantity, 'T5 must return the original two-unit roll').toBe('2.000000');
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
      200,
      'shipment.return-received',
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
    expect(Number(returnFacts.rows[0]?.movement)).toBe(2);
    recordStep(
      'return.receive-original-roll',
      [returnObservation],
      [
        assertion(
          'returned_quantity_enters_new_quarantine_lot',
          '2.000000',
          returnFacts.rows[0]?.movement ?? null,
        ),
        assertion('returned_quantity_is_exactly_two', 2, Number(returnFacts.rows[0]?.movement)),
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
