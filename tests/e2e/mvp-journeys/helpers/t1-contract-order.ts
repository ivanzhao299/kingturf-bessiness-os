import { randomUUID } from 'node:crypto';
import { expect, type Page, type Response } from '@playwright/test';
import { openNavigation } from '../../mobile-navigation';
import {
  signInAsRole,
  signOutBeforeRoleHandoff,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from '../../journey-driver';
import { openJourneyOracleDatabase, type JourneyOracleDatabase } from './local-database';

/** Stable fields produced by the T1 commercial middle helper for its issued, approval-required quote. */
export type T1IssuedQuoteFlow = Readonly<{
  opportunityId: string;
  customerId: string;
  approvedQuoteId: string;
  approvedQuoteRevisionId: string;
  issuedSnapshotId: string;
  quoteTotal: string;
  currency: string;
  opportunityName: string;
  customerNumber: string;
}>;
export type T1ProductOrderLine = Readonly<{
  lineNumber: number;
  salesOrderLineId: string;
  quoteLineId: string;
  itemVersionId: string;
  requiredAt: string;
  baseQuantity: string;
}>;

export type T1ContractOrderFlow<T extends T1IssuedQuoteFlow = T1IssuedQuoteFlow> = T &
  Readonly<{
    contractRevisionId: string;
    paymentPlanVersionId: string;
    signatureEvidenceId: string;
    creditLimitId: string;
    creditDecisionId: string;
    salesOrderId: string;
    productItemVersionId: string;
    requiredAt: string;
    needByDate: string;
    productLines: readonly T1ProductOrderLine[];
    salesOrderLineId: string;
    orderNumber: string;
    salesOrderNumber: string;
    quoteSnapshotId: string;
    signedTotal: string;
    paymentPlanStages: readonly Readonly<{
      stageNumber: number;
      stageCode: string;
      dueEvent: 'ORDER_RELEASE' | 'SHIPMENT' | 'CALENDAR_DATE';
      cumulativeKind: 'RATIO' | 'FIXED';
      currency: string;
      cumulativeDueAmount: string;
    }>[];
  }>;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const record = (value: unknown): Record<string, unknown> => {
  expect(value).toBeTruthy();
  expect(typeof value).toBe('object');
  return value as Record<string, unknown>;
};
const id = (value: unknown, label: string): string => {
  expect(value, `${label} must be a UUID returned by the command`).toMatch(uuidPattern);
  return value as string;
};
function requiredRow<T>(rows: readonly T[], label: string): T {
  const value = rows[0];
  if (!value) throw new Error(`${label} row is missing`);
  return value;
}
async function openRoute(page: Page, route: string): Promise<void> {
  if (route === 'contracts' || route === 'credit-review') {
    // The role dashboard exposes these restricted workbenches as first-class
    // actions. Use that user-facing entry point here; grouped sidebar navigation
    // is covered separately, while this journey verifies the actual role page.
    const dashboardEntry = page.locator(`button[data-role-task-route="${route}"]`);
    await dashboardEntry.scrollIntoViewIfNeeded();
    if (await dashboardEntry.isVisible()) {
      await dashboardEntry.click();
      await expect(page.locator(`[data-app-route="${route}"]`)).toHaveAttribute(
        'aria-current',
        'page',
      );
      return;
    }
  }
  const group = page.locator(`[data-nav-routes~="${route}"]`);
  await expect(group).toBeAttached();
  await openNavigation(page);
  if ((await group.getAttribute('aria-expanded')) !== 'true') await group.click();
  const item = page.locator(`[data-app-route="${route}"]`);
  await item.click();
  await expect(item).toHaveAttribute('aria-current', 'page');
}
async function logout(page: Page): Promise<void> {
  await page.locator('summary.profile-chip').click();
  await page.getByRole('button', { name: '退出登录' }).click();
  await expect(page.getByPlaceholder('账号')).toBeVisible();
}
async function observed(
  database: JourneyOracleDatabase,
  actorRole: string,
  objectId: string,
  targetId: string,
  action: string,
  response: Response,
): Promise<EvidenceObservation> {
  const requestId = response.headers()['x-correlation-id'];
  expect(requestId, 'write responses must include correlation id').toMatch(uuidPattern);
  const receipt = await database.query<{ id: string }>(
    "SELECT id FROM audit_events WHERE action=$1 AND target_id=$2 AND correlation_id=$3 AND outcome='SUCCESS'",
    [action, targetId, requestId],
  );
  expect(receipt.rows, `${action} must have one matching audit receipt`).toHaveLength(1);
  return {
    outcome: 'committed',
    actorRole,
    objectId,
    requestId: String(requestId),
    statusCode: response.status(),
    receiptId: id(receipt.rows[0]?.id, `${action} audit receipt ID`),
  };
}
function assertion(
  name: string,
  expected: string | number | boolean,
  actual: string | number | boolean,
): EvidenceAssertion {
  return { name, expected, actual };
}
async function writeResponse(page: Page, method: string, pathname: string): Promise<Response> {
  const response = await page.waitForResponse(
    (candidate) =>
      candidate.request().method() === method && new URL(candidate.url()).pathname === pathname,
  );
  expect(response.status(), `${method} ${pathname}`).toBeGreaterThanOrEqual(200);
  expect(response.status(), `${method} ${pathname}`).toBeLessThan(300);
  return response;
}

/** Signs the actual approved-and-issued T1 quote, evaluates and approves its credit, then releases an order through the corresponding consoles. */
export async function runT1ContractCreditOrder<T extends T1IssuedQuoteFlow>(
  context: JourneyRunContext,
  flow: T,
  options: Readonly<{ orderNumberSuffix?: string }> = {},
): Promise<T1ContractOrderFlow<T>> {
  const { page, recordStep } = context;
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for independent SQL checks');
  const database = await openJourneyOracleDatabase(connection, context);
  const contractNumber = `T1-${randomUUID().replaceAll('-', '').slice(0, 18).toUpperCase()}`;
  const runId = (process.env.MVP_JOURNEY_RUN_ID ?? '').replace(/[^A-Za-z0-9-]/gu, '').slice(-24);
  if (!runId) throw new Error('MVP_JOURNEY_RUN_ID is required for a stable T1 order identity');
  const orderNumber = `SO-T1-${runId}-${context.viewport.id}${options.orderNumberSuffix ?? ''}`;
  let contractRevisionId = '';
  let paymentPlanVersionId = '';
  let signatureEvidenceId = '';
  let creditLimitId = '';
  let creditDecisionId = '';
  let salesOrderId = '';
  let salesOrderLineId = '';
  let productItemVersionId = '';
  const requiredAt = new Date(Date.now() + (context.viewport.id === 'mobile' ? 31 : 30) * 86400000)
    .toISOString()
    .slice(0, 10);
  let productLines: T1ProductOrderLine[] = [];
  let paymentPlanStages: Readonly<{
    stageNumber: number;
    stageCode: string;
    dueEvent: 'ORDER_RELEASE' | 'SHIPMENT' | 'CALENDAR_DATE';
    cumulativeKind: 'RATIO' | 'FIXED';
    currency: string;
    cumulativeDueAmount: string;
  }>[] = [];
  try {
    // Create the contract only from the middle helper's explicitly issued quote revision/snapshot.
    await signOutBeforeRoleHandoff(page);
    await signInAsRole(page, 'KT_CONTRACT_SPECIALIST');
    await openRoute(page, 'contracts');
    await page.getByRole('button', { name: /新建合同/ }).click();
    const issuedQuoteSelect = page.getByLabel('已签发报价');
    const issuedQuoteOptions = await issuedQuoteSelect.locator('option').evaluateAll((options) =>
      options.map((option) => ({
        value: (option as HTMLOptionElement).value,
        label: option.textContent.trim(),
      })),
    );
    expect(
      issuedQuoteOptions.map((option) => option.value),
      'the contract role must see the exact issued quote revision returned by T1',
    ).toContain(flow.approvedQuoteRevisionId);
    await issuedQuoteSelect.selectOption(flow.approvedQuoteRevisionId);
    await page.getByLabel('合同编号').fill(contractNumber);
    await page.getByLabel('付款说明').fill('按签署付款计划执行');
    await page.getByLabel('交付条款').fill('按订单约定交付');
    await page.getByLabel('质保条款').fill('按质量保证约定执行');
    await page.getByLabel('验收标准').fill('按双方确认标准验收');
    const planStages = page.locator('.payment-plan-stage');
    await expect(planStages).toHaveCount(2);
    await planStages.nth(0).getByLabel('累计目标类型').selectOption('FIXED');
    await planStages.nth(0).getByLabel('累计目标', { exact: true }).fill('40');
    const addStage = page.getByRole('button', { name: /添加中间阶段/u });
    for (let index = 0; index < 2; index += 1) {
      await addStage.click();
    }
    await expect(planStages).toHaveCount(4);
    for (const [index, stageCode] of ['SHIP_1', 'SHIP_2'].entries()) {
      const stage = planStages.nth(index + 1);
      await stage.getByLabel('阶段代码').fill(stageCode);
      await stage.getByLabel('应达节点').selectOption('SHIPMENT');
      await stage.getByLabel('累计目标类型').selectOption('RATIO');
      await stage.getByLabel('累计目标', { exact: true }).fill('1');
    }
    const createPath = '/api/v1/contracts';
    const createWait = writeResponse(page, 'POST', createPath);
    await page.getByRole('button', { name: '创建合同修订', exact: true }).click();
    const contractResponse = await createWait;
    const contractBody = record(await contractResponse.json());
    contractRevisionId = id(
      contractBody.id ?? contractBody.contractRevisionId,
      'contract revision ID',
    );
    const contractId = id(contractBody.contractId, 'contract ID');
    const contractRow = await database.query<{
      quote_revision_id: string;
      quote_snapshot_id: string;
      contract_id: string;
    }>(
      'SELECT quote_revision_id,quote_snapshot_id,contract_id FROM contract_revisions WHERE id=$1',
      [contractRevisionId],
    );
    expect(contractRow.rows).toHaveLength(1);
    expect(contractRow.rows[0]).toMatchObject({
      quote_revision_id: flow.approvedQuoteRevisionId,
      quote_snapshot_id: flow.issuedSnapshotId,
      contract_id: contractId,
    });
    const plan = await database.query<{
      id: string;
      quote_snapshot_id: string;
      currency: string;
      signed_total: string;
    }>(
      'SELECT id,quote_snapshot_id,currency,signed_total::text FROM contract_payment_plan_versions WHERE contract_revision_id=$1 ORDER BY version DESC LIMIT 1',
      [contractRevisionId],
    );
    paymentPlanVersionId = id(plan.rows[0]?.id, 'contract payment plan version ID');
    expect(plan.rows[0]).toMatchObject({
      quote_snapshot_id: flow.issuedSnapshotId,
      currency: flow.currency,
      signed_total: flow.quoteTotal,
    });
    const stages = await database.query<{
      stage_number: number;
      stage_code: string;
      due_event: 'ORDER_RELEASE' | 'SHIPMENT' | 'CALENDAR_DATE';
      cumulative_kind: 'RATIO' | 'FIXED';
      currency: string;
      cumulative_due_amount: string;
    }>(
      'SELECT stage_number,stage_code,due_event,cumulative_kind,currency,cumulative_due_amount FROM contract_payment_plan_stages WHERE plan_version_id=$1 ORDER BY stage_number',
      [paymentPlanVersionId],
    );
    paymentPlanStages = (
      stages.rows as {
        stage_number: number;
        stage_code: string;
        due_event: 'ORDER_RELEASE' | 'SHIPMENT' | 'CALENDAR_DATE';
        cumulative_kind: 'RATIO' | 'FIXED';
        currency: string;
        cumulative_due_amount: string;
      }[]
    ).map((stage) => ({
      stageNumber: stage.stage_number,
      stageCode: stage.stage_code,
      dueEvent: stage.due_event,
      cumulativeKind: stage.cumulative_kind,
      currency: stage.currency,
      cumulativeDueAmount: stage.cumulative_due_amount,
    }));
    expect(paymentPlanStages).toEqual([
      {
        stageNumber: 1,
        stageCode: 'PREPAYMENT',
        dueEvent: 'ORDER_RELEASE',
        cumulativeKind: 'FIXED',
        currency: flow.currency,
        cumulativeDueAmount: '40.000000',
      },
      {
        stageNumber: 2,
        stageCode: 'SHIP_1',
        dueEvent: 'SHIPMENT',
        cumulativeKind: 'RATIO',
        currency: flow.currency,
        cumulativeDueAmount: flow.quoteTotal,
      },
      {
        stageNumber: 3,
        stageCode: 'SHIP_2',
        dueEvent: 'SHIPMENT',
        cumulativeKind: 'RATIO',
        currency: flow.currency,
        cumulativeDueAmount: flow.quoteTotal,
      },
      {
        stageNumber: 4,
        stageCode: 'FINAL',
        dueEvent: 'SHIPMENT',
        cumulativeKind: 'RATIO',
        currency: flow.currency,
        cumulativeDueAmount: flow.quoteTotal,
      },
    ]);
    recordStep(
      'contract.create',
      [
        await observed(
          database,
          'KT_CONTRACT_SPECIALIST',
          contractRevisionId,
          contractId,
          'contract.revised',
          contractResponse,
        ),
      ],
      [
        assertion(
          'contract_create_uses_issued_quote_revision',
          flow.approvedQuoteRevisionId,
          requiredRow(contractRow.rows, 'contract revision').quote_revision_id,
        ),
        assertion(
          'contract_create_pins_issued_snapshot',
          flow.issuedSnapshotId,
          requiredRow(contractRow.rows, 'contract revision').quote_snapshot_id,
        ),
        assertion('contract_create_saves_four_payment_stages', 4, paymentPlanStages.length),
      ],
    );
    await logout(page);

    await signInAsRole(page, 'KT_CONTRACT_SIGNATORY');
    await openRoute(page, 'contracts');
    const contractCard = page.locator('article.qtc-card').filter({ hasText: contractNumber });
    await expect(contractCard).toHaveCount(1);
    const signWait = writeResponse(page, 'POST', `/api/v1/contracts/${contractRevisionId}/sign`);
    const signButton = contractCard.getByRole('button', { name: '记录签署回执' });
    await signButton.click();
    await page.getByLabel('签署平台').fill('线下盖章');
    await page.getByLabel('回执编号').fill(`T1-SIGN-${randomUUID()}`);
    await page.getByLabel('签署日期').fill(new Date().toISOString().slice(0, 10));
    await page.getByLabel('签署人 / 经办人').fill('T1 合同签署岗位');
    await page.getByRole('button', { name: '确认签署', exact: true }).click();
    const signResponse = await signWait;
    const signBody = record(await signResponse.json());
    signatureEvidenceId = id(signBody.signatureEvidenceId ?? signBody.id, 'signature evidence ID');
    const evidence = await database.query<{ payment_plan_version_id: string }>(
      'SELECT payment_plan_version_id FROM contract_signature_evidence WHERE id=$1 AND contract_revision_id=$2',
      [signatureEvidenceId, contractRevisionId],
    );
    expect(evidence.rows).toEqual([{ payment_plan_version_id: paymentPlanVersionId }]);
    const contractIdentity = await database.query<{ contract_id: string }>(
      'SELECT contract_id FROM contract_revisions WHERE id=$1',
      [contractRevisionId],
    );
    const contractReceipt = await observed(
      database,
      'KT_CONTRACT_SIGNATORY',
      contractRevisionId,
      requiredRow(contractIdentity.rows, 'contract identity').contract_id,
      'contract.signed',
      signResponse,
    );
    recordStep(
      'contract.sign',
      [contractReceipt],
      [
        assertion(
          'signature_pins_contract_plan',
          paymentPlanVersionId,
          requiredRow(evidence.rows, 'signature evidence').payment_plan_version_id,
        ),
        assertion(
          'signature_uses_issued_quote_revision',
          flow.approvedQuoteRevisionId,
          requiredRow(contractRow.rows, 'contract revision').quote_revision_id,
        ),
      ],
    );
    await logout(page);

    // Establish the customer's currency-matched limit, then evaluate this exact quote/snapshot.
    await signInAsRole(page, 'KT_CREDIT_APPROVER');
    await openRoute(page, 'credit-review');
    await page.getByTestId('kt-credit-set-limit').click();
    const limitDialog = page.getByRole('dialog', { name: '设置客户信用额度' });
    await limitDialog.locator('select[name="customerId"]').selectOption(flow.customerId);
    await limitDialog
      .locator('input[name="amount"]')
      .fill((Number(flow.quoteTotal) * 2 + 1).toFixed(2));
    await limitDialog.getByLabel('币种').selectOption(flow.currency);
    const now = new Date();
    const start = now.toISOString().slice(0, 10);
    const expiry = new Date(now.getTime() + 30 * 86400000).toISOString().slice(0, 10);
    await limitDialog.getByLabel('生效日期').fill(start);
    await limitDialog.getByLabel('失效日期').fill(expiry);
    const limitWait = writeResponse(page, 'POST', '/api/v1/credit-limits');
    await limitDialog.getByRole('button', { name: '保存额度', exact: true }).click();
    const limitResponse = await limitWait;
    const limitBody = record(await limitResponse.json());
    creditLimitId = id(limitBody.id ?? limitBody.creditLimitId, 'credit limit ID');
    const savedLimit = await database.query<{
      customer_id: string;
      currency: string;
      amount: string;
    }>('SELECT customer_id,currency,amount::text AS amount FROM credit_limits WHERE id=$1', [
      creditLimitId,
    ]);
    expect(savedLimit.rows).toHaveLength(1);
    const limitRow = requiredRow(savedLimit.rows, 'credit limit');
    expect(limitRow.customer_id).toBe(flow.customerId);
    expect(limitRow.currency.trim()).toBe(flow.currency);
    expect(Number(limitRow.amount)).toBe(Number((Number(flow.quoteTotal) * 2 + 1).toFixed(2)));
    recordStep(
      'credit.limit.set',
      [
        await observed(
          database,
          'KT_CREDIT_APPROVER',
          creditLimitId,
          creditLimitId,
          'credit-limit.set',
          limitResponse,
        ),
      ],
      [
        assertion('credit_limit_customer', flow.customerId, limitRow.customer_id),
        assertion('credit_limit_currency', flow.currency, limitRow.currency.trim()),
      ],
    );
    await logout(page);

    await signInAsRole(page, 'KT_CREDIT_ANALYST');
    await openRoute(page, 'credit-review');
    await page.getByTestId('kt-credit-evaluate').click();
    await page.getByLabel('已签发报价').selectOption(flow.approvedQuoteRevisionId);
    await page.getByLabel('信用额度版本').selectOption(creditLimitId);
    await page.getByLabel('信用决定有效期至').fill(expiry);
    const evaluateWait = writeResponse(page, 'POST', '/api/v1/credit-decisions');
    await page.getByRole('button', { name: '执行信用评估', exact: true }).click();
    const evaluateResponse = await evaluateWait;
    const evaluateBody = record(await evaluateResponse.json());
    creditDecisionId = id(evaluateBody.id, 'credit decision ID');
    const evaluated = await database.query<{
      quote_revision_id: string;
      quote_snapshot_id: string;
      credit_limit_id: string;
      status: string;
    }>(
      'SELECT quote_revision_id,quote_snapshot_id,credit_limit_id,status FROM credit_decisions WHERE id=$1',
      [creditDecisionId],
    );
    expect(evaluated.rows).toEqual([
      {
        quote_revision_id: flow.approvedQuoteRevisionId,
        quote_snapshot_id: flow.issuedSnapshotId,
        credit_limit_id: creditLimitId,
        status: 'PENDING_APPROVAL',
      },
    ]);
    recordStep(
      'credit.evaluate',
      [
        await observed(
          database,
          'KT_CREDIT_ANALYST',
          creditDecisionId,
          creditDecisionId,
          'credit.evaluated',
          evaluateResponse,
        ),
      ],
      [
        assertion(
          'credit_evaluation_uses_quote_revision',
          flow.approvedQuoteRevisionId,
          evaluated.rows[0]?.quote_revision_id ?? '',
        ),
        assertion(
          'credit_evaluation_uses_limit',
          creditLimitId,
          evaluated.rows[0]?.credit_limit_id ?? '',
        ),
      ],
    );
    await logout(page);

    await signInAsRole(page, 'KT_CREDIT_APPROVER');
    await openRoute(page, 'credit-review');
    const quoteForApproval = await database.query<{ quote_number: string }>(
      'SELECT q.quote_number FROM quotes q JOIN quote_revisions r ON r.quote_id=q.id AND r.tenant_id=q.tenant_id WHERE r.id=$1',
      [flow.approvedQuoteRevisionId],
    );
    const quoteNumberForApproval = requiredRow(
      quoteForApproval.rows,
      'credit decision quote',
    ).quote_number;
    // Credit approvers get only this linked quote number/revision label on the
    // credit decision projection; they still cannot read the quote ledger.
    await page.getByTestId('kt-credit-search').fill(quoteNumberForApproval);
    const targetRow = page.getByRole('row').filter({ hasText: quoteNumberForApproval });
    await expect(targetRow).toHaveCount(1);
    await targetRow.getByTestId('kt-credit-open').click();
    const detail = page.getByTestId('kt-credit-detail');
    await expect(detail).toBeVisible();
    const approvePath = `/api/v1/credit-decisions/${creditDecisionId}/state`;
    const approveWait = writeResponse(page, 'PUT', approvePath);
    await detail.getByTestId('kt-credit-approve').click();
    await page.getByLabel('审批理由').fill('T1 双人复核通过，报价、合同和客户额度匹配');
    await page.getByRole('button', { name: '确认批准', exact: true }).click();
    const approveResponse = await approveWait;
    const approved = await database.query<{
      decision: string;
      approver_id: string;
      evaluator_id: string;
    }>(
      'SELECT a.decision,a.actor_id AS approver_id,d.actor_id AS evaluator_id FROM credit_approvals a JOIN credit_decisions d ON d.id=a.credit_decision_id WHERE a.credit_decision_id=$1 ORDER BY a.created_at DESC LIMIT 1',
      [creditDecisionId],
    );
    expect(approved.rows[0]?.decision).toBe('APPROVED');
    recordStep(
      'credit.approve',
      [
        await observed(
          database,
          'KT_CREDIT_APPROVER',
          creditDecisionId,
          creditDecisionId,
          'credit.decided',
          approveResponse,
        ),
      ],
      [
        assertion(
          'decision_approved',
          'APPROVED',
          requiredRow(approved.rows, 'credit decision').decision,
        ),
        assertion(
          'decision_is_distinct_from_evaluator',
          true,
          requiredRow(approved.rows, 'credit decision').approver_id !==
            requiredRow(approved.rows, 'credit decision').evaluator_id,
        ),
      ],
    );
    await page.locator('.detail-drawer').getByRole('button', { name: '关闭详情' }).click();
    const issuedQuote = await database.query<{ quote_number: string }>(
      'SELECT q.quote_number FROM quotes q JOIN quote_revisions r ON r.quote_id=q.id AND r.tenant_id=q.tenant_id WHERE r.id=$1',
      [flow.approvedQuoteRevisionId],
    );
    const quoteNumber = requiredRow(issuedQuote.rows, 'issued quote').quote_number;
    await logout(page);

    await signInAsRole(page, 'KT_ORDER_OPERATOR');
    await openRoute(page, 'sales-orders');
    const product = await database.query<{ id: string; base_unit_code: string }>(
      "SELECT v.id,i.base_unit_code FROM manufacturing_items i JOIN manufacturing_item_versions v ON v.item_id=i.id AND v.tenant_id=i.tenant_id WHERE i.tenant_id=(SELECT tenant_id FROM customers WHERE id=$1) AND i.sku='FG-KT-PRO-50' AND i.item_type='FINISHED_GOOD' AND v.status='PUBLISHED' ORDER BY v.version DESC LIMIT 1",
      [flow.customerId],
    );
    expect(product.rows, 'T1 order requires the published T2 finished-good version').toHaveLength(
      1,
    );
    productItemVersionId = id(product.rows[0]?.id, 'published finished-good item version ID');
    const conversion = await database.query<{ conversion_factor: string }>(
      'SELECT conversion_factor::text FROM commercial_unit_conversions WHERE sales_unit_code=$1 AND base_unit_code=$2',
      ['M2', requiredRow(product.rows, 'published product').base_unit_code],
    );
    expect(conversion.rows).toHaveLength(1);
    expect(conversion.rows[0]?.conversion_factor).toBe('1.000000000000');
    const quoteCard = page.getByRole('button', { name: `释放 ${quoteNumber}`, exact: true });
    await expect(quoteCard).toHaveCount(1);
    await quoteCard.click();
    await expect(
      page.getByRole('heading', { name: `释放 ${quoteNumber}`, exact: true }),
    ).toBeVisible();
    await page.getByLabel('信用决定').selectOption(creditDecisionId);
    await page.getByLabel('已签合同与计划').selectOption(contractRevisionId);
    await page.getByLabel('订单编号').fill(orderNumber);
    const releaseRows = page.locator('.order-release-line');
    await expect(releaseRows).toHaveCount(3);
    for (let index = 0; index < 2; index += 1) {
      const row = releaseRows.nth(index);
      await row.getByLabel('订单行类型').selectOption('PRODUCT');
      await row.getByLabel('成品物料版本').selectOption(productItemVersionId);
      await row.getByLabel('需求日期').fill(requiredAt);
    }
    await releaseRows.nth(2).getByLabel('订单行类型').selectOption('SERVICE');
    const releaseWait = writeResponse(page, 'POST', '/api/v1/sales-orders');
    await page.getByRole('button', { name: '验证并释放订单', exact: true }).click();
    const orderResponse = await releaseWait;
    const orderBody = record(await orderResponse.json());
    salesOrderId = id(orderBody.id, 'sales order ID');
    const orderRow = await database.query<{
      quote_revision_id: string;
      quote_snapshot_id: string;
      payment_plan_version_id: string;
      credit_decision_id: string;
      currency: string;
      total: string;
      status: string;
    }>(
      'SELECT quote_revision_id,quote_snapshot_id,payment_plan_version_id,credit_decision_id,currency,total::text,status FROM sales_orders WHERE id=$1',
      [salesOrderId],
    );
    expect(orderRow.rows).toHaveLength(1);
    expect(orderRow.rows[0]).toEqual({
      quote_revision_id: flow.approvedQuoteRevisionId,
      quote_snapshot_id: flow.issuedSnapshotId,
      payment_plan_version_id: paymentPlanVersionId,
      credit_decision_id: creditDecisionId,
      currency: flow.currency,
      total: flow.quoteTotal,
      status: 'RELEASED',
    });
    const lines = await database.query<{
      id: string;
      line_number: number;
      quote_line_id: string | null;
      line_kind: string | null;
      item_version_id: string | null;
      required_at: string | null;
      base_quantity: string | null;
    }>(
      'SELECT id,line_number,quote_line_id,line_kind,item_version_id,required_at::text,base_quantity::text FROM sales_order_lines WHERE sales_order_id=$1 ORDER BY line_number',
      [salesOrderId],
    );
    expect(lines.rows.length).toBeGreaterThan(0);
    const orderLineRows = lines.rows as {
      id: string;
      line_number: number;
      quote_line_id: string | null;
      line_kind: string | null;
      item_version_id: string | null;
      required_at: string | null;
      base_quantity: string | null;
    }[];
    const savedLines = orderLineRows;
    const productRows = orderLineRows.filter((line) => line.line_kind === 'PRODUCT');
    expect(productRows).toHaveLength(2);
    const approvedQuoteLines = await database.query<{
      id: string;
      quantity: string;
    }>(
      'SELECT id,quantity::text FROM quote_lines WHERE quote_revision_id=$1 ORDER BY line_number',
      [flow.approvedQuoteRevisionId],
    );
    const approvedQuoteQuantities = new Map(
      approvedQuoteLines.rows.map((line) => [line.id, line.quantity]),
    );
    const productLinesMatchApprovedQuote = productRows.every(
      (line) =>
        line.quote_line_id !== null &&
        approvedQuoteQuantities.get(line.quote_line_id) === line.base_quantity,
    );
    if (!options.orderNumberSuffix)
      expect(productRows.map((line) => line.base_quantity)).toEqual(['4.000000', '6.000000']);
    expect(productLinesMatchApprovedQuote).toBe(true);
    expect(
      productRows.every(
        (line) =>
          line.item_version_id === productItemVersionId &&
          line.required_at === requiredAt &&
          line.quote_line_id !== null,
      ),
    ).toBe(true);
    expect(savedLines.filter((line) => line.line_kind === 'SERVICE')).toHaveLength(1);
    salesOrderLineId = id(productRows[0]?.id, 'first released product order line ID');
    productLines = productRows.map((line) => ({
      lineNumber: line.line_number,
      salesOrderLineId: id(line.id, 'released product order line ID'),
      quoteLineId: id(line.quote_line_id, 'released quote line ID'),
      itemVersionId: id(line.item_version_id, 'released product item version ID'),
      requiredAt: String(line.required_at),
      baseQuantity: String(line.base_quantity),
    }));
    recordStep(
      'order.release',
      [
        await observed(
          database,
          'KT_ORDER_OPERATOR',
          salesOrderId,
          salesOrderId,
          'sales-order.released',
          orderResponse,
        ),
      ],
      [
        assertion(
          'order_pins_signed_plan',
          paymentPlanVersionId,
          requiredRow(orderRow.rows, 'released order').payment_plan_version_id,
        ),
        assertion(
          'order_uses_approved_credit',
          creditDecisionId,
          requiredRow(orderRow.rows, 'released order').credit_decision_id,
        ),
        assertion(
          'order_lines_preserve_quote_lineage',
          true,
          savedLines.every((line) => line.quote_line_id !== null),
        ),
        assertion(
          'order_lines_match_approved_quote_quantities',
          true,
          productLinesMatchApprovedQuote,
        ),
      ],
    );
  } finally {
    await database.close();
  }
  return {
    ...flow,
    contractRevisionId,
    paymentPlanVersionId,
    signatureEvidenceId,
    creditLimitId,
    creditDecisionId,
    salesOrderId,
    productItemVersionId,
    requiredAt,
    needByDate: requiredAt,
    productLines,
    salesOrderLineId,
    orderNumber,
    salesOrderNumber: orderNumber,
    quoteSnapshotId: flow.issuedSnapshotId,
    signedTotal: flow.quoteTotal,
    paymentPlanStages,
  };
}
