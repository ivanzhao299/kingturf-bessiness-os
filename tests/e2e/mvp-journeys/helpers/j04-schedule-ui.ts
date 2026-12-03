import {
  expect,
  type Browser,
  type BrowserContext,
  type Page,
  type Response,
} from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { signInAsRole, type JourneyRunContext } from '../../journey-driver';
import { openJourneyOracleDatabase } from './local-database';
import type { T2Fixture } from './t2-procurement';

type Json = Record<string, unknown>;
type Db = Awaited<ReturnType<typeof openJourneyOracleDatabase>>;
type OrderLine = Readonly<{
  id: string;
  line_number: number;
  base_quantity: string;
  base_unit_code: string;
  required_at: string;
  item_version_id: string;
}>;
type SnapshotBucket = Readonly<{
  required_at: string;
  quantity: string;
  line_ids: string;
  line_quantities: string;
  line_units: string;
  approval_ids: string;
}>;

const required = <T>(value: T | null | undefined, label: string): T => {
  if (value === null || value === undefined) throw new Error(`${label} is missing`);
  return value;
};
const record = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const uuid = (value: unknown, label: string): string => {
  expect(value, `${label} must be a UUID`).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
  );
  return String(value);
};
const correlationId = (response: Response, label: string): string => {
  const value =
    response.headers()['x-correlation-id'] ?? response.request().headers()['x-correlation-id'];
  expect(value, `${label} must expose a correlation ID`).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
  );
  return String(value);
};
const runPath = (runId: string): string => `/api/v1/mrp-runs/${encodeURIComponent(runId)}`;
const schedulePath = (runId: string): string => `${runPath(runId)}/schedule-changes`;
const dayBefore = (date: string): string => {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
};
const today = (): string => new Date().toISOString().slice(0, 10);
const viewportFor = (viewport: JourneyRunContext['viewport']) => ({
  width: viewport.width,
  height: viewport.height,
});

async function responseFor(
  page: Page,
  method: string,
  path: string,
  action: () => Promise<void>,
): Promise<Response> {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === method && new URL(response.url()).pathname === path,
  );
  await action();
  return responsePromise;
}

async function fillField(page: Page, label: string, value: string, select = false): Promise<void> {
  const field = page.getByRole('dialog').getByLabel(label);
  if (select) await field.selectOption(value);
  else await field.fill(value);
}

async function signInCurrentRole(page: Page, roleKey: string) {
  const profile = page.locator('summary.profile-chip');
  const login = page.getByPlaceholder('账号');
  await expect(
    profile.or(login),
    'current authentication must settle before role switch',
  ).toBeVisible();
  if (await profile.isVisible()) {
    await profile.click();
    await page.getByRole('button', { name: '退出登录', exact: true }).click();
    await expect(login).toBeVisible();
  }
  return signInAsRole(page, roleKey);
}

async function policyAndRun(
  page: Page,
  database: Db,
  fixture: T2Fixture,
  runNumber: string,
): Promise<Readonly<{ id: string; asOf: string; horizonEnd: string }>> {
  const asOf = today();
  await page.goto('/#/material-planning');
  for (const [itemVersionId, makeOrBuy] of [
    [fixture.productItemVersionId, 'MAKE'],
    [fixture.purchaseItemVersionId, 'BUY'],
  ] as const) {
    await page.getByTestId('kt-mrp-create-policy').click();
    await fillField(page, '物料版本', itemVersionId, true);
    await fillField(page, '供应方式', makeOrBuy, true);
    await fillField(page, '安全库存', '0');
    await fillField(page, '最小批量', '0');
    await fillField(page, '批量倍数', '1');
    await fillField(page, '提前期（天）', '0');
    await fillField(page, '冻结窗口（天）', '0');
    await fillField(page, '生效日期', asOf);
    const path = '/api/v1/mrp-policies';
    const response = await responseFor(page, 'POST', path, async () => {
      await page.getByRole('button', { name: '保存政策', exact: true }).click();
    });
    expect(response.status(), `MRP ${makeOrBuy} policy must save`).toBe(201);
    correlationId(response, `${makeOrBuy} policy creation`);
    await expect(page.getByTestId('kt-mrp-page').getByTestId('console-notice')).toContainText(
      '已新建计划政策',
    );
  }

  await page.getByTestId('kt-mrp-run').click();
  await fillField(page, '运行编号', runNumber);
  await fillField(page, '计划基准日', asOf);
  const horizonEnd = '2099-12-31';
  await fillField(page, '计划截止日', horizonEnd);
  await page.getByRole('button', { name: '开始计算', exact: true }).click();
  const confirm = page.getByRole('alertdialog').filter({ hasText: '运行物料需求计算' });
  await expect(confirm).toBeVisible();
  const response = await responseFor(page, 'POST', '/api/v1/mrp-runs', async () => {
    await confirm.getByRole('button', { name: '确认运行', exact: true }).click();
  });
  const responseBody = record(await response.json().catch(() => ({})));
  expect(
    response.status(),
    `visible MRP run must commit; response=${JSON.stringify(responseBody)}`,
  ).toBe(201);
  correlationId(response, 'MRP run creation');
  const id = uuid(responseBody.id, 'computed MRP run ID');
  await expect(page.getByTestId('kt-mrp-run-heading')).toContainText(runNumber);
  const rows = await database.query<{ id: string; status: string }>(
    'SELECT id,status FROM mrp_runs WHERE tenant_id=$1 AND id=$2',
    [fixture.companyId, id],
  );
  expect(rows.rows).toEqual([{ id, status: 'COMPUTED' }]);
  return { id, asOf, horizonEnd };
}

async function snapshotBuckets(
  database: Db,
  companyId: string,
  runId: string,
  orderNumber: string,
): Promise<SnapshotBucket[]> {
  const rows = await database.query<SnapshotBucket>(
    `SELECT s.required_at::text,
            s.quantity::text,
            string_agg(a.sales_order_line_id::text,',' ORDER BY l.line_number) line_ids,
            string_agg(a.base_quantity::text,',' ORDER BY l.line_number) line_quantities,
            string_agg(a.base_unit_code,',' ORDER BY l.line_number) line_units,
            string_agg(coalesce(a.schedule_approval_id::text,'-'),',' ORDER BY l.line_number) approval_ids
       FROM mrp_demand_snapshots s
       JOIN mrp_demand_signals d ON d.tenant_id=s.tenant_id AND d.id=s.demand_signal_id
       JOIN sales_orders o ON o.tenant_id=d.tenant_id AND o.id=d.source_id
       JOIN mrp_demand_snapshot_line_allocations a
         ON a.tenant_id=s.tenant_id AND a.demand_snapshot_id=s.id
       JOIN sales_order_lines l ON l.tenant_id=a.tenant_id AND l.id=a.sales_order_line_id
      WHERE s.tenant_id=$1 AND s.mrp_run_id=$2 AND o.order_number=$3
      GROUP BY s.id,s.required_at,s.quantity
      ORDER BY s.required_at`,
    [companyId, runId, orderNumber],
  );
  return rows.rows;
}

export async function runJ04ScheduleUiDiagnostic(
  journey: JourneyRunContext,
  fixture: T2Fixture,
  browser: Browser,
  orderNumber: string,
): Promise<string> {
  const { page, viewport, testInfo } = journey;
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for J04 schedule oracle');
  const database = await openJourneyOracleDatabase(connection, journey);
  const runSeed = (process.env.MVP_JOURNEY_RUN_ID ?? '').replace(/[^A-Za-z0-9-]/gu, '').slice(-24);
  if (!runSeed)
    throw new Error('MVP_JOURNEY_RUN_ID is required for stable schedule fixture identity');
  const order = await database.query<{
    id: string;
    status: string;
    lines: OrderLine[];
  }>(
    `SELECT o.id,o.status,json_agg(json_build_object(
       'id',l.id,'line_number',l.line_number,'base_quantity',l.base_quantity::text,
       'base_unit_code',l.base_unit_code,'required_at',l.required_at::text,
       'item_version_id',l.item_version_id) ORDER BY l.line_number) lines
       FROM sales_orders o JOIN sales_order_lines l
         ON l.tenant_id=o.tenant_id AND l.sales_order_id=o.id
      WHERE o.tenant_id=$1 AND o.order_number=$2 AND l.line_kind='PRODUCT'
      GROUP BY o.id,o.status`,
    [fixture.companyId, orderNumber],
  );
  expect(order.rows).toHaveLength(1);
  const orderRow = required(order.rows[0], 'released T1 order');
  expect(orderRow.status).toBe('RELEASED');
  const lines = orderRow.lines;
  expect(lines.map((line) => line.line_number)).toEqual([1, 2]);
  expect(lines.map((line) => Number(line.base_quantity))).toEqual([4, 6]);
  expect(lines[0]?.required_at).toBe(lines[1]?.required_at);
  expect(lines.every((line) => line.base_unit_code === fixture.baseUnitCode)).toBe(true);
  expect(lines.every((line) => line.item_version_id === fixture.productItemVersionId)).toBe(true);
  const originalRequiredAt = required(lines[0]?.required_at, 'T1 original demand date');
  const requestedRequiredAt = dayBefore(originalRequiredAt);
  const planner = await signInCurrentRole(page, 'KT_DEMAND_PLANNER');
  const runNumber = `MRP-J04-SCHEDULE-${runSeed.toUpperCase()}-${viewport.id.toUpperCase()}`;
  const run = await policyAndRun(page, database, fixture, runNumber);
  expect(run.asOf <= requestedRequiredAt && requestedRequiredAt <= run.horizonEnd).toBe(true);
  const predecessorSnapshot = await snapshotBuckets(
    database,
    fixture.companyId,
    run.id,
    orderNumber,
  );
  expect(predecessorSnapshot).toEqual([
    {
      required_at: originalRequiredAt,
      quantity: '10.000000',
      line_ids: lines.map((line) => line.id).join(','),
      line_quantities: '4.000000,6.000000',
      line_units: `${fixture.baseUnitCode},${fixture.baseUnitCode}`,
      approval_ids: '-,-',
    },
  ]);

  const requestPath = schedulePath(run.id);
  const plannerEligibleReadPromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === requestPath,
  );
  await page.getByTestId('kt-mrp-schedule-load').click();
  const plannerEligibleRead = await plannerEligibleReadPromise;
  expect(plannerEligibleRead.status()).toBe(200);
  const plannerEligibleReadCorrelationId = correlationId(
    plannerEligibleRead,
    'planner eligible-line read',
  );
  const plannerEligibleBody = record(await plannerEligibleRead.json());
  const plannerEligibleLines = Array.isArray(plannerEligibleBody.eligibleLines)
    ? plannerEligibleBody.eligibleLines.map(record)
    : [];
  expect(plannerEligibleLines).toContainEqual(
    expect.objectContaining({
      id: lines[1]?.id,
      lineNumber: 2,
      originalRequiredAt,
      currentRequiredAt: originalRequiredAt,
      baseQuantity: 6,
      baseUnitCode: fixture.baseUnitCode,
    }),
  );
  const requestBody = {
    salesOrderLineId: required(lines[1]?.id, 'T1 line 2 ID'),
    requestedRequiredAt,
    reason: `T1 line 2 plan day moved one day earlier ${viewport.id}`,
  };
  await page.getByLabel('选择订单行').selectOption(requestBody.salesOrderLineId);
  await page.getByLabel('新计划需求日').fill(requestedRequiredAt);
  await page.getByLabel('改期原因').fill(requestBody.reason);
  const requestResponse = await responseFor(page, 'POST', requestPath, async () => {
    await page.getByRole('button', { name: '提交改期申请', exact: true }).click();
  });
  expect(requestResponse.status(), 'planner schedule request must commit').toBe(201);
  const requestCorrelationId = correlationId(requestResponse, 'schedule request');
  const requestKey = requestResponse.request().headers()['idempotency-key'];
  expect(requestKey).toMatch(/^.{8,128}$/u);
  expect(record(requestResponse.request().postDataJSON())).toEqual(requestBody);
  const requestReceipt = record(await requestResponse.json());
  const requestId = uuid(requestReceipt.id, 'schedule request ID');
  expect(requestReceipt).toMatchObject({
    predecessorRunId: run.id,
    salesOrderLineId: requestBody.salesOrderLineId,
    fromRequiredAt: originalRequiredAt,
    requestedRequiredAt,
    reason: requestBody.reason,
    status: 'PENDING',
  });
  const pendingEntry = page.getByTestId('kt-mrp-schedule-entry').filter({ hasText: orderNumber });
  await expect(pendingEntry).toContainText('待审批');
  await expect(pendingEntry.getByRole('button', { name: '批准改期', exact: true })).toHaveCount(0);

  const selfApprovalPath = `${requestPath}/${encodeURIComponent(requestId)}/approve`;
  const sameActorAttempt = await page.evaluate(
    async ({ path, csrfToken, generation, correlationId, idempotencyKey }) => {
      const response = await fetch(path, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'content-type': 'application/json',
          'x-kingturf-session-generation': generation,
          'x-kingturf-csrf': csrfToken,
          'x-correlation-id': correlationId,
          'idempotency-key': idempotencyKey,
        },
        body: '{}',
      });
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      const error =
        typeof body.error === 'object' && body.error !== null
          ? (body.error as Record<string, unknown>)
          : {};
      return { status: response.status, errorCode: error.code ?? body.errorCode ?? body.code };
    },
    {
      path: selfApprovalPath,
      csrfToken: planner.csrfToken,
      generation: planner.generation,
      correlationId: randomUUID(),
      idempotencyKey: `J04-SELF-${requestId}`,
    },
  );
  expect(sameActorAttempt.status, 'the authenticated requester cannot approve own change').toBe(
    403,
  );
  expect(String(sameActorAttempt.errorCode).toUpperCase()).toBe('FORBIDDEN');
  const afterSelfDenial = await database.query<{
    approval_count: string;
    predecessor_status: string;
    request_audit_count: string;
    approval_audit_count: string;
    lineage_count: string;
  }>(
    `SELECT (SELECT count(*)::text FROM sales_order_line_schedule_approvals
              WHERE tenant_id=$1 AND request_id=$2) approval_count,
            (SELECT status FROM mrp_runs WHERE tenant_id=$1 AND id=$3) predecessor_status,
            (SELECT count(*)::text FROM audit_events WHERE action='mrp.schedule-change.requested'
              AND target_id=$2 AND correlation_id=$4 AND actor_id=$5 AND outcome='SUCCESS') request_audit_count,
            (SELECT count(*)::text FROM audit_events WHERE action='mrp.schedule-change.approved'
              AND target_id=$2) approval_audit_count,
            (SELECT count(*)::text FROM mrp_run_replans
              WHERE tenant_id=$1 AND receipt->>'scheduleChangeRequestId'=$2::text) lineage_count`,
    [fixture.companyId, requestId, run.id, requestCorrelationId, planner.employeeId],
  );
  expect(afterSelfDenial.rows).toEqual([
    {
      approval_count: '0',
      predecessor_status: 'COMPUTED',
      request_audit_count: '1',
      approval_audit_count: '0',
      lineage_count: '0',
    },
  ]);
  const runCountBeforeApproval = await database.query<{ count: string }>(
    'SELECT count(*)::text count FROM mrp_runs WHERE tenant_id=$1',
    [fixture.companyId],
  );

  const approvalContext: BrowserContext = await browser.newContext({
    viewport: viewportFor(viewport),
  });
  const approvalPage = await approvalContext.newPage();
  try {
    const approver = await signInAsRole(approvalPage, 'KT_MRP_APPROVER');
    expect(approver.employeeId).not.toBe(planner.employeeId);
    expect(approver.generation).not.toBe(planner.generation);
    await approvalPage.goto('/#/material-planning');
    await approvalPage.getByTestId('kt-mrp-run-select').selectOption(run.id);
    await expect(approvalPage.getByTestId('kt-mrp-run-heading')).toContainText(runNumber);
    const readResponsePromise = approvalPage.waitForResponse(
      (response) =>
        response.request().method() === 'GET' && new URL(response.url()).pathname === requestPath,
    );
    await approvalPage.getByTestId('kt-mrp-schedule-load').click();
    const readResponse = await readResponsePromise;
    expect(readResponse.status()).toBe(200);
    const readCorrelationId = correlationId(readResponse, 'approval-role schedule history read');
    const readBody = record(await readResponse.json());
    const readItems = Array.isArray(readBody.items) ? readBody.items.map(record) : [];
    expect(readItems).toHaveLength(1);
    expect(readItems[0]).toMatchObject({
      id: requestId,
      salesOrderLineId: requestBody.salesOrderLineId,
      lineNumber: 2,
      fromRequiredAt: originalRequiredAt,
      requestedRequiredAt,
      reason: requestBody.reason,
      status: 'PENDING',
      mayApprove: true,
    });
    const approvalEligibleLines = Array.isArray(readBody.eligibleLines)
      ? readBody.eligibleLines.map(record)
      : [];
    expect(
      approvalEligibleLines,
      'approval-only role must not receive request-only eligible lines',
    ).toEqual([]);
    const entry = approvalPage
      .getByTestId('kt-mrp-schedule-entry')
      .filter({ hasText: orderNumber });
    const approveButton = entry.getByRole('button', { name: '批准改期', exact: true });
    await expect(approveButton).toBeVisible();
    const approvalPath = `${requestPath}/${encodeURIComponent(requestId)}/approve`;
    const earlyApprovalRequests: string[] = [];
    const requestListener = (request: import('@playwright/test').Request): void => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === approvalPath)
        earlyApprovalRequests.push(request.url());
    };
    approvalPage.on('request', requestListener);
    await approveButton.click();
    const confirmation = approvalPage
      .getByRole('alertdialog')
      .filter({ hasText: '批准内部计划改期' });
    await expect(confirmation).toBeVisible();
    await expect(confirmation).toContainText(`${originalRequiredAt} 调整到 ${requestedRequiredAt}`);
    await expect(confirmation).toContainText('原批次及待审批建议将取消并留档');
    await expect(confirmation).toContainText('新批次的建议仍需审批');
    await expect(confirmation).toContainText(requestBody.reason);
    await approvalPage.waitForTimeout(250);
    expect(earlyApprovalRequests).toHaveLength(0);
    approvalPage.off('request', requestListener);
    const approvalResponse = await responseFor(approvalPage, 'POST', approvalPath, async () => {
      await confirmation.getByRole('button', { name: '确认批准改期', exact: true }).click();
    });
    expect(approvalResponse.status(), 'independent approval must commit').toBe(201);
    const approvalCorrelationId = correlationId(approvalResponse, 'schedule approval');
    const approvalKey = approvalResponse.request().headers()['idempotency-key'];
    expect(approvalKey).toMatch(/^.{8,128}$/u);
    const approvalReceipt = record(await approvalResponse.json());
    const successorRunId = uuid(approvalReceipt.successorRunId, 'schedule successor MRP run ID');
    expect(approvalReceipt).toMatchObject({
      scheduleChangeRequestId: requestId,
      predecessorRunId: run.id,
      salesOrderLineId: requestBody.salesOrderLineId,
      fromRequiredAt: originalRequiredAt,
      requestedRequiredAt,
      reason: requestBody.reason,
      status: 'APPROVED',
    });
    await expect(entry).toContainText('已批准');
    const successorLink = entry.getByRole('button', { name: '查看改期后的批次', exact: true });
    await expect(successorLink).toBeVisible();
    await successorLink.click();
    await expect(approvalPage.getByTestId('kt-mrp-run-select')).toHaveValue(successorRunId);
    await expect(approvalPage.getByTestId('kt-mrp-run-heading')).toContainText(
      String(record(approvalReceipt.run).runNumber),
    );
    const successorHistoryPath = schedulePath(successorRunId);
    const successorHistoryResponsePromise = approvalPage.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === successorHistoryPath,
    );
    await approvalPage.getByTestId('kt-mrp-schedule-load').click();
    const successorHistoryResponse = await successorHistoryResponsePromise;
    expect(successorHistoryResponse.status()).toBe(200);
    const successorHistoryCorrelationId = correlationId(
      successorHistoryResponse,
      'successor schedule history read',
    );
    const successorHistory = record(await successorHistoryResponse.json());
    expect(
      Array.isArray(successorHistory.items) ? successorHistory.items.map(record) : [],
    ).toContainEqual(
      expect.objectContaining({
        id: requestId,
        status: 'APPROVED',
        successorRunId,
        requestedRequiredAt,
      }),
    );

    const [
      requestRows,
      approvalRows,
      linkageRows,
      runRows,
      oldBuckets,
      newBuckets,
      orderRows,
      audits,
    ] = await Promise.all([
      database.query<{
        id: string;
        predecessor_run_id: string;
        sales_order_line_id: string;
        from_required_at: string;
        requested_required_at: string;
        base_quantity: string;
        base_unit_code: string;
        requester_id: string;
        correlation_id: string;
      }>(
        `SELECT id,predecessor_run_id,sales_order_line_id,from_required_at::text,
                  requested_required_at::text,base_quantity::text,base_unit_code,requester_id,correlation_id
             FROM sales_order_line_schedule_requests WHERE tenant_id=$1 AND id=$2`,
        [fixture.companyId, requestId],
      ),
      database.query<{
        id: string;
        request_id: string;
        revision: string;
        approver_id: string;
        correlation_id: string;
      }>(
        `SELECT id,request_id,revision::text,approver_id,correlation_id
             FROM sales_order_line_schedule_approvals WHERE tenant_id=$1 AND request_id=$2`,
        [fixture.companyId, requestId],
      ),
      database.query<{ successor_run_id: string; receipt: Json }>(
        `SELECT successor_run_id,receipt FROM mrp_run_replans
            WHERE tenant_id=$1 AND receipt->>'scheduleChangeRequestId'=$2::text`,
        [fixture.companyId, requestId],
      ),
      database.query<{
        predecessor_status: string;
        successor_status: string;
        old_states: string;
        new_states: string;
      }>(
        `SELECT old.status predecessor_status,new.status successor_status,
                  (SELECT string_agg(state.state::text,',' ORDER BY p.id)
                     FROM mrp_proposals p JOIN mrp_proposal_effective_states state
                       ON state.tenant_id=p.tenant_id AND state.proposal_id=p.id
                    WHERE p.tenant_id=old.tenant_id AND p.mrp_run_id=old.id) old_states,
                  (SELECT string_agg(state.state::text,',' ORDER BY p.id)
                     FROM mrp_proposals p JOIN mrp_proposal_effective_states state
                       ON state.tenant_id=p.tenant_id AND state.proposal_id=p.id
                    WHERE p.tenant_id=new.tenant_id AND p.mrp_run_id=new.id) new_states
             FROM mrp_runs old JOIN mrp_runs new ON new.tenant_id=old.tenant_id AND new.id=$3
            WHERE old.tenant_id=$1 AND old.id=$2`,
        [fixture.companyId, run.id, successorRunId],
      ),
      snapshotBuckets(database, fixture.companyId, run.id, orderNumber),
      snapshotBuckets(database, fixture.companyId, successorRunId, orderNumber),
      database.query<OrderLine & { order_number: string; order_status: string }>(
        `SELECT o.order_number,o.status order_status,l.id,l.line_number,l.base_quantity::text,
                  l.base_unit_code,l.required_at::text,l.item_version_id
             FROM sales_order_lines l JOIN sales_orders o
               ON o.tenant_id=l.tenant_id AND o.id=l.sales_order_id
            WHERE o.tenant_id=$1 AND o.order_number=$2 AND l.line_kind='PRODUCT'
            ORDER BY l.line_number`,
        [fixture.companyId, orderNumber],
      ),
      database.query<{
        action: string;
        target_id: string;
        actor_id: string;
        correlation_id: string;
        outcome: string;
      }>(
        `SELECT action,target_id,actor_id,correlation_id,outcome FROM audit_events
            WHERE target_id=$1 AND action IN ('mrp.schedule-change.requested','mrp.schedule-change.approved')
            ORDER BY action`,
        [requestId],
      ),
    ]);
    expect(requestRows.rows).toHaveLength(1);
    expect(requestRows.rows[0]).toMatchObject({
      id: requestId,
      predecessor_run_id: run.id,
      sales_order_line_id: requestBody.salesOrderLineId,
      from_required_at: originalRequiredAt,
      requested_required_at: requestedRequiredAt,
      base_quantity: '6.000000',
      base_unit_code: fixture.baseUnitCode,
      requester_id: planner.employeeId,
      correlation_id: requestCorrelationId,
    });
    expect(approvalRows.rows).toEqual([
      {
        id: approvalRows.rows[0]?.id,
        request_id: requestId,
        revision: '1',
        approver_id: approver.employeeId,
        correlation_id: approvalCorrelationId,
      },
    ]);
    expect(linkageRows.rows).toHaveLength(1);
    expect(linkageRows.rows[0]?.successor_run_id).toBe(successorRunId);
    expect(linkageRows.rows[0]?.receipt).toMatchObject({
      scheduleChangeRequestId: requestId,
      predecessorRunId: run.id,
      successorRunId,
      status: 'APPROVED',
    });
    expect(runRows.rows).toHaveLength(1);
    expect(runRows.rows[0]?.predecessor_status).toBe('CANCELLED');
    expect(runRows.rows[0]?.successor_status).toBe('COMPUTED');
    const runStateRow = required(runRows.rows[0], 'predecessor/successor MRP state row');
    expect(runStateRow.old_states.split(',').every((state) => state === 'CANCELLED')).toBe(true);
    expect(runStateRow.new_states.split(',').every((state) => state === 'PROPOSED')).toBe(true);
    expect(oldBuckets).toEqual(predecessorSnapshot);
    expect(newBuckets).toEqual([
      {
        required_at: requestedRequiredAt,
        quantity: '6.000000',
        line_ids: lines[1]?.id,
        line_quantities: '6.000000',
        line_units: fixture.baseUnitCode,
        approval_ids: expect.stringMatching(/^[0-9a-f-]{36}$/iu),
      },
      {
        required_at: originalRequiredAt,
        quantity: '4.000000',
        line_ids: lines[0]?.id,
        line_quantities: '4.000000',
        line_units: fixture.baseUnitCode,
        approval_ids: '-',
      },
    ]);
    expect(newBuckets[0]?.approval_ids).toBe(approvalRows.rows[0]?.id);
    expect(orderRows.rows).toHaveLength(2);
    expect(orderRows.rows.map((line) => line.required_at)).toEqual([
      originalRequiredAt,
      originalRequiredAt,
    ]);
    expect(orderRows.rows.map((line) => Number(line.base_quantity))).toEqual([4, 6]);
    expect(orderRows.rows.every((line) => line.order_status === 'RELEASED')).toBe(true);
    expect(audits.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'mrp.schedule-change.requested',
          target_id: requestId,
          actor_id: planner.employeeId,
          correlation_id: requestCorrelationId,
          outcome: 'SUCCESS',
        }),
        expect.objectContaining({
          action: 'mrp.schedule-change.approved',
          target_id: requestId,
          actor_id: approver.employeeId,
          correlation_id: approvalCorrelationId,
          outcome: 'SUCCESS',
        }),
      ]),
    );
    const runCountAfterApproval = await database.query<{ count: string }>(
      'SELECT count(*)::text count FROM mrp_runs WHERE tenant_id=$1',
      [fixture.companyId],
    );
    expect(Number(runCountAfterApproval.rows[0]?.count)).toBe(
      Number(runCountBeforeApproval.rows[0]?.count) + 1,
    );

    const evidence = {
      viewport,
      status: 'passed',
      orderNumber,
      predecessorRunId: run.id,
      successorRunId,
      requestId,
      requestStatus: requestResponse.status(),
      requestCorrelationId,
      requestKey,
      selfApprovalStatus: sameActorAttempt.status,
      selfApprovalErrorCode: String(sameActorAttempt.errorCode).toUpperCase(),
      approvalStatus: approvalResponse.status(),
      approvalCorrelationId,
      approvalKey,
      requesterEmployeeId: planner.employeeId,
      approverEmployeeId: approver.employeeId,
      actorsAreDistinct: planner.employeeId !== approver.employeeId,
      sessionsAreDistinct: planner.generation !== approver.generation,
      originalRequiredAt,
      requestedRequiredAt,
      lineQuantities: lines.map((line) => line.base_quantity),
      baseUnitCode: fixture.baseUnitCode,
      predecessorSnapshot,
      successorSnapshot: newBuckets,
      predecessorHistoryStatus: readResponse.status(),
      successorHistoryStatus: successorHistoryResponse.status(),
      plannerEligibleReadStatus: plannerEligibleRead.status(),
      plannerEligibleReadCorrelationId,
      approvalRoleEligibleLines: approvalEligibleLines.length,
      predecessorHistoryCorrelationId: readCorrelationId,
      successorHistoryCorrelationId,
      requestAudit: audits.rows.find((row) => row.action === 'mrp.schedule-change.requested'),
      approvalAudit: audits.rows.find((row) => row.action === 'mrp.schedule-change.approved'),
    };
    await testInfo.attach(`j04-schedule-${viewport.id}.json`, {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(evidence)),
    });
    const evidenceBytes = `${JSON.stringify(evidence, null, 2)}\n`;
    const out = process.env.E2E_LOCAL_OUT;
    if (out) {
      mkdirSync(out, { recursive: true, mode: 0o700 });
      writeFileSync(join(resolve(out), `j04-schedule-${viewport.id}.json`), evidenceBytes, {
        mode: 0o600,
      });
    }
    return createHash('sha256').update(evidenceBytes).digest('hex');
  } finally {
    await approvalContext.close();
    await database.close();
  }
}
