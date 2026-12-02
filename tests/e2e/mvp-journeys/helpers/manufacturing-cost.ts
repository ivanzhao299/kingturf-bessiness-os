import { expect, type Page, type Response, type TestInfo } from '@playwright/test';
import type { EvidenceAssertion, EvidenceObservation, JourneyViewport } from '../../journey-driver';
import { signInAsRole } from '../../journey-driver';

export type ManufacturingCostFixture = Readonly<{
  workOrderNumber: string;
  policyId: string;
  accountantEmployeeId?: string;
  approverEmployeeId?: string;
  supervisorEmployeeId?: string;
  accountantRole?: string;
  approverRole?: string;
  supervisorRole?: string;
}>;

type JourneyRecorder = Readonly<{
  page: Page;
  testInfo: TestInfo;
  viewport: JourneyViewport;
  recordStep: (
    id: string,
    observations: EvidenceObservation[],
    assertions: EvidenceAssertion[],
  ) => void;
}>;

type JsonRecord = Record<string, unknown>;
type Mutation = Readonly<{ observation: EvidenceObservation; body: JsonRecord }>;

const asRecord = (value: unknown): JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonRecord) : {};

const responseValue = (body: JsonRecord, camel: string, snake: string): unknown =>
  body[camel] ?? body[snake] ?? asRecord(body.data)[camel] ?? asRecord(body.data)[snake];

const runIdOf = (body: JsonRecord): string => {
  const value = responseValue(body, 'id', 'id');
  if (typeof value !== 'string' || value.length === 0)
    throw new Error('制造成本命令回执缺少成本版本 ID');
  return value;
};

const readMutation = async (response: Response, actorRole: string): Promise<Mutation> => {
  const body = asRecord(await response.json());
  const requestHeaders = response.request().headers();
  const requestId = requestHeaders['x-correlation-id'];
  if (!requestId) throw new Error('成本命令请求缺少 x-correlation-id');
  const id = runIdOf(body);
  const receiptId = responseValue(body, 'receiptId', 'receipt_id');
  if (typeof receiptId !== 'string' || receiptId.length === 0)
    throw new Error('成本命令响应缺少不可变事件回执 ID');
  return {
    body,
    observation: {
      outcome: 'committed',
      actorRole,
      objectId: id,
      receiptId,
      requestId,
      statusCode: response.status(),
    },
  };
};

const waitForMutation = (page: Page, path: string) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === path,
  );

const openCostWorkspace = async (page: Page, workOrderNumber: string): Promise<void> => {
  await page.goto('/#/production-orders');
  await expect(page.getByTestId('manufacturing-cost-workbench')).toBeVisible();
  await expect(page.getByText(workOrderNumber, { exact: false }).first()).toBeVisible();
};

const independentRolePage = async (
  source: Page,
  roleKey: string,
  viewport: JourneyViewport,
): Promise<{ page: Page; close: () => Promise<void> }> => {
  const browser = source.context().browser();
  if (!browser) throw new Error('独立审批浏览器上下文不可用');
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
  });
  const page = await context.newPage();
  await signInAsRole(page, roleKey);
  return { page, close: () => context.close() };
};

const formCommand = async (
  page: Page,
  path: string,
  reasonLabel: string,
  evidenceReference: string,
  actionLabel: string,
): Promise<Response> => {
  const responsePromise = waitForMutation(page, path);
  await page.getByLabel(reasonLabel, { exact: true }).fill(`${actionLabel}：制造成本双视口验收`);
  await page.getByLabel('复核凭证编号', { exact: true }).fill(evidenceReference);
  await page.getByRole('button', { name: actionLabel, exact: true }).click();
  const response = await responsePromise;
  expect(response.status(), `${actionLabel} must commit through the API`).toBe(201);
  return response;
};

const productionOrderRow = async (page: Page, orderNumber: string) => {
  await page.goto('/#/production-orders');
  await expect(page.getByTestId('kt-wo-page')).toBeVisible();
  const row = page
    .getByTestId('kt-wo-number')
    .filter({ hasText: orderNumber })
    .first()
    .locator('xpath=ancestor::tr');
  await expect(row).toBeVisible();
  return row;
};

const closeWorkOrder = async (
  page: Page,
  orderNumber: string,
  actorRole: string,
  expectedStatus: number,
): Promise<EvidenceObservation> => {
  const row = await productionOrderRow(page, orderNumber);
  const orderId = await row.getAttribute('data-row-id');
  if (!orderId) throw new Error('工单列表行缺少工单 ID');
  const path = `/api/v1/production-orders/${orderId}/state`;
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && new URL(response.url()).pathname === path,
  );
  await row.getByTestId('kt-wo-next-action').click();
  await page.getByLabel('操作理由', { exact: true }).fill('成本最新版本已批准，执行工单关单验收');
  await page.getByLabel('证据编号', { exact: true }).fill(`${orderNumber}-CLOSE`);
  await page.getByRole('button', { name: '确认执行', exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(expectedStatus);
  const requestId = response.request().headers()['x-correlation-id'];
  if (!requestId) throw new Error('工单关单请求缺少 x-correlation-id');
  const body = asRecord(await response.json());
  if (expectedStatus === 201) {
    expect(responseValue(body, 'state', 'state')).toBe('CLOSED');
    expect(responseValue(body, 'receiptId', 'receipt_id')).toMatch(/^[0-9a-f-]{36}$/iu);
    await expect(row).toContainText('已关闭');
    await expect(row.getByTestId('kt-wo-next-action')).toHaveCount(0);
    return {
      outcome: 'committed',
      actorRole,
      objectId: orderId,
      receiptId: String(responseValue(body, 'receiptId', 'receipt_id')),
      requestId,
      statusCode: response.status(),
    };
  }
  const error = asRecord(body.error);
  expect(error.code).toBe('conflict');
  expect(error.correlationId).toBe(requestId);
  await expect(page.getByTestId('kt-wo-submit-error')).toContainText(String(error.message));
  await page.reload();
  const unchanged = await productionOrderRow(page, orderNumber);
  await expect(unchanged.getByTestId('kt-wo-next-action')).toHaveText('关闭工单');
  return {
    outcome: 'rejected',
    actorRole,
    objectId: orderId,
    requestId,
    statusCode: response.status(),
    errorCode: typeof error.code === 'string' ? error.code : 'unknown',
  };
};

/**
 * T3 real-browser cost lifecycle. All mutations are initiated through the actual
 * production-order/cost workbench UI; API responses are observed only as evidence.
 */
export async function runCostT3Steps(
  journey: JourneyRecorder,
  fixture: ManufacturingCostFixture,
): Promise<Readonly<{ costRunV1Id: string; costRunV2Id: string }>> {
  const { page, recordStep, viewport } = journey;
  const accountantRole = fixture.accountantRole ?? 'KT_MANUFACTURING_COST_ACCOUNTANT';
  const approverRole = fixture.approverRole ?? 'KT_MANUFACTURING_COST_APPROVER';
  const supervisorRole = fixture.supervisorRole ?? 'KT_PRODUCTION_SUPERVISOR';
  if (new Set([accountantRole, approverRole, supervisorRole]).size !== 3)
    throw new Error('成本核算、成本审批与工单关单必须使用不同岗位');
  if (
    fixture.accountantEmployeeId &&
    fixture.approverEmployeeId &&
    fixture.accountantEmployeeId === fixture.approverEmployeeId
  )
    throw new Error('成本核算与审批账号必须属于不同员工');
  const employeeIds = [
    fixture.accountantEmployeeId,
    fixture.approverEmployeeId,
    fixture.supervisorEmployeeId,
  ].filter((id): id is string => Boolean(id));
  if (new Set(employeeIds).size !== employeeIds.length)
    throw new Error('成本核算、成本审批与工单关单必须由不同员工执行');

  const accountant = await independentRolePage(page, accountantRole, viewport);
  const reviewer = await independentRolePage(page, approverRole, viewport);
  const supervisor = await independentRolePage(page, supervisorRole, viewport);
  try {
    const accountantPage = accountant.page;
    await openCostWorkspace(accountantPage, fixture.workOrderNumber);

    const calculateV1Path = '/api/v1/production-cost-runs';
    const calculateV1ResponsePromise = waitForMutation(accountantPage, calculateV1Path);
    await accountantPage
      .getByRole('button', { name: `核算 ${fixture.workOrderNumber}`, exact: true })
      .click();
    const calculateV1Response = await calculateV1ResponsePromise;
    expect(calculateV1Response.status()).toBe(201);
    const calculatedV1 = await readMutation(calculateV1Response, accountantRole);
    const costRunV1Id = runIdOf(calculatedV1.body);
    expect(responseValue(calculatedV1.body, 'policyId', 'policy_id')).toBe(fixture.policyId);
    const runNumberV1 = String(responseValue(calculatedV1.body, 'runNumber', 'run_number'));
    await expect(
      accountantPage.getByText(`${runNumberV1} · 第 1 版`, { exact: false }),
    ).toBeVisible();
    recordStep(
      'cost.calculate-v1',
      [calculatedV1.observation],
      [
        {
          name: '初版成本已由核算员创建',
          expected: 1,
          actual: responseValue(calculatedV1.body, 'revisionNumber', 'revision_number') as number,
        },
      ],
    );

    await openCostWorkspace(reviewer.page, fixture.workOrderNumber);
    const v1Card = reviewer.page
      .locator('article.production-order-card')
      .filter({ hasText: runNumberV1 });
    await expect(v1Card).toBeVisible();
    await expect(v1Card.getByTestId('kt-cost-reject')).toBeVisible();
    await v1Card.getByTestId('kt-cost-reject').click();
    await expect(reviewer.page.getByLabel('驳回理由', { exact: true })).toBeVisible();
    const rejectPath = `/api/v1/production-cost-runs/${costRunV1Id}/reject`;
    const rejectResponse = await formCommand(
      reviewer.page,
      rejectPath,
      '驳回理由',
      `${fixture.workOrderNumber}-COST-R1-REJECT`,
      '确认驳回',
    );
    const rejectedV1 = await readMutation(rejectResponse, approverRole);
    expect(responseValue(rejectedV1.body, 'state', 'state')).toBe('REJECTED');
    await expect(v1Card).toContainText('已驳回');
    recordStep(
      'cost.reject-v1',
      [rejectedV1.observation],
      [
        {
          name: '初版成本进入驳回状态',
          expected: 'REJECTED',
          actual: responseValue(rejectedV1.body, 'state', 'state') as string,
        },
        { name: '驳回人与核算岗位不同', expected: true, actual: approverRole !== accountantRole },
      ],
    );

    await accountantPage.reload();
    await expect(accountantPage.getByTestId('manufacturing-cost-workbench')).toBeVisible();
    const reviseButton = accountantPage.getByRole('button', {
      name: `修订核算 ${fixture.workOrderNumber} · 第 2 版`,
      exact: true,
    });
    const reviseResponsePromise = waitForMutation(accountantPage, calculateV1Path);
    await reviseButton.click();
    const reviseResponse = await reviseResponsePromise;
    expect(reviseResponse.status()).toBe(201);
    const revisedV2 = await readMutation(reviseResponse, accountantRole);
    const costRunV2Id = runIdOf(revisedV2.body);
    expect(responseValue(revisedV2.body, 'revisionNumber', 'revision_number')).toBe(2);
    expect(responseValue(revisedV2.body, 'supersedesCostRunId', 'supersedes_cost_run_id')).toBe(
      costRunV1Id,
    );
    const runNumberV2 = String(responseValue(revisedV2.body, 'runNumber', 'run_number'));
    await expect(
      accountantPage.getByText(`${runNumberV2} · 第 2 版`, { exact: false }),
    ).toBeVisible();
    recordStep(
      'cost.revise-v2',
      [revisedV2.observation],
      [
        {
          name: '修订成本版本号',
          expected: 2,
          actual: responseValue(revisedV2.body, 'revisionNumber', 'revision_number') as number,
        },
        {
          name: '修订指向被驳回版本',
          expected: costRunV1Id,
          actual: responseValue(
            revisedV2.body,
            'supersedesCostRunId',
            'supersedes_cost_run_id',
          ) as string,
        },
      ],
    );

    const closeRejected = await closeWorkOrder(
      supervisor.page,
      fixture.workOrderNumber,
      supervisorRole,
      409,
    );
    recordStep(
      'work-order.reject-close-current-rejected',
      [closeRejected],
      [
        { name: '当前版本未获批时工单不能关单', expected: 409, actual: closeRejected.statusCode },
        { name: '关单被成本门禁拒绝', expected: 'conflict', actual: closeRejected.errorCode ?? '' },
      ],
    );

    await reviewer.page.reload();
    await expect(reviewer.page.getByTestId('manufacturing-cost-workbench')).toBeVisible();
    const v2Card = reviewer.page
      .locator('article.production-order-card')
      .filter({ hasText: runNumberV2 });
    await expect(v2Card.getByRole('button', { name: '批准成本', exact: true })).toBeVisible();
    await v2Card.getByRole('button', { name: '批准成本', exact: true }).click();
    await expect(reviewer.page.getByLabel('审批理由', { exact: true })).toBeVisible();
    const approvePath = `/api/v1/production-cost-runs/${costRunV2Id}/approve`;
    const approveResponse = await formCommand(
      reviewer.page,
      approvePath,
      '审批理由',
      `${fixture.workOrderNumber}-COST-R2-APPROVE`,
      '确认批准',
    );
    const approvedV2 = await readMutation(approveResponse, approverRole);
    expect(responseValue(approvedV2.body, 'state', 'state')).toBe('APPROVED');
    await expect(v2Card).toContainText('已批准');
    await expect(v2Card.getByTestId('kt-cost-reject')).toHaveCount(0);
    recordStep(
      'cost.approve-v2',
      [approvedV2.observation],
      [
        {
          name: '修订成本终态为已批准',
          expected: 'APPROVED',
          actual: responseValue(approvedV2.body, 'state', 'state') as string,
        },
        { name: '核算员与审批员分离', expected: true, actual: accountantRole !== approverRole },
      ],
    );

    const closeCommitted = await closeWorkOrder(
      supervisor.page,
      fixture.workOrderNumber,
      supervisorRole,
      201,
    );
    recordStep(
      'work-order.close-after-approved',
      [closeCommitted],
      [
        { name: '最新成本批准后工单关单成功', expected: 201, actual: closeCommitted.statusCode },
        {
          name: '工单关单返回真实事件回执',
          expected: true,
          actual: Boolean(closeCommitted.receiptId),
        },
      ],
    );

    return { costRunV1Id, costRunV2Id };
  } finally {
    await supervisor.close();
    await reviewer.close();
    await accountant.close();
  }
}
