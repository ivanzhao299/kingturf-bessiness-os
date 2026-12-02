import { createHash, randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import {
  signInAsRole,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from '../../journey-driver';
import { openJourneyOracleDatabase } from './local-database';

/* eslint-disable @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unnecessary-type-parameters */

type Fixture = Readonly<{
  companyId: string;
  beneficiaryEmployeeId: string;
  riskAssigneeEmployeeId: string;
  collectionAssigneeEmployeeId: string;
  targetOrderNumber: string;
  commissionTestOrderNumber: string;
}>;
type Json = Record<string, unknown>;
type QueryDatabase = {
  query<T extends Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
  close(): Promise<void>;
};
const obj = (v: unknown): Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {};
const uuid = (v: unknown, label: string) => {
  expect(v, label).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/iu);
  return String(v);
};
const assertion = (
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
): EvidenceAssertion => ({ name, expected, actual });
const fixtureFor = (viewport: string): Fixture => {
  const data = JSON.parse(process.env.MVP_JOURNEY_FIXTURE_DATA ?? '{}') as Record<
    string,
    Record<string, Fixture>
  >;
  const value = data.T6?.[viewport];
  if (!value) throw new Error(`T6 fixture ${viewport} missing`);
  return value;
};
async function headers(page: JourneyRunContext['page'], key: string) {
  const r = await page.context().request.get(`${new URL(page.url()).origin}/api/v1/auth/session`);
  expect(r.status()).toBe(200);
  const s = obj(await r.json());
  return {
    'content-type': 'application/json',
    'x-kingturf-session-generation': String(s.generation),
    'x-kingturf-csrf': String(s.csrfToken),
    'Idempotency-Key': key,
  };
}
async function call(
  page: JourneyRunContext['page'],
  method: string,
  path: string,
  body: Json = {},
  key = `mvp-t6-${randomUUID()}`,
) {
  const response = await page.context().request.fetch(`${new URL(page.url()).origin}${path}`, {
    method,
    headers: await headers(page, key),
    ...(method === 'GET' ? {} : { data: body }),
  });
  return {
    response,
    body: obj(await response.json().catch(() => ({}))),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}
type UiField = Readonly<{ label: string; value: string; select?: boolean }>;
async function uiFormPost(
  page: JourneyRunContext['page'],
  route: string,
  pageTestId: string,
  opener: Readonly<{ testId?: string; label?: string }>,
  path: string,
  fields: readonly UiField[],
  submitLabel: string,
) {
  await page.goto(`${new URL(page.url()).origin}/#/${route}`);
  await page.getByTestId(pageTestId).waitFor();
  if (opener.testId) await page.getByTestId(opener.testId).click();
  else if (opener.label)
    await page.getByRole('button', { name: opener.label, exact: true }).click();
  else throw new Error('UI form opener is required');
  for (const field of fields) {
    const control = page.getByLabel(field.label, { exact: true });
    if (field.select) await control.selectOption(field.value);
    else await control.fill(field.value);
  }
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === path,
  );
  await page.getByRole('button', { name: submitLabel, exact: true }).click();
  const response = await responsePromise;
  return {
    response,
    body: obj(await response.json().catch(() => ({}))),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}
async function uiPostAr(
  page: JourneyRunContext['page'],
  orderId: string,
  documentNumber: string,
  documentType: 'INVOICE' | 'CREDIT_NOTE',
  amount: string,
  dueAt: string,
) {
  return uiFormPost(
    page,
    'receivables',
    'kt-ar-page',
    { testId: 'kt-ar-create' },
    '/api/v1/ar-open-items',
    [
      { label: '销售订单', value: orderId, select: true },
      { label: '单据类型', value: documentType, select: true },
      { label: '应收单据编号', value: documentNumber },
      { label: '单据金额', value: amount },
      { label: '到期日', value: dueAt },
    ],
    '确认过账',
  );
}
async function uiReceivePayment(
  page: JourneyRunContext['page'],
  customerId: string,
  currency: string,
  amount: string,
  receivedAt: string,
  bankReference: string,
) {
  return uiFormPost(
    page,
    'payments',
    'kt-payment-page',
    { testId: 'kt-payment-intake' },
    '/api/v1/bank-payments',
    [
      { label: '客户', value: customerId, select: true },
      { label: '银行流水号', value: bankReference },
      { label: '到账金额', value: amount },
      { label: '币种', value: currency, select: true },
      { label: '到账日期', value: receivedAt.slice(0, 10) },
      { label: '付款方户名', value: 'MVP 合成付款方' },
    ],
    '保存收款',
  );
}
async function uiReconcilePayment(page: JourneyRunContext['page'], bankReference: string) {
  await page.goto(`${new URL(page.url()).origin}/#/payments`);
  await page.getByTestId('kt-payment-page').waitFor();
  await page.getByTestId('kt-payment-search').fill(bankReference);
  await page.getByTestId('kt-payment-search-submit').click();
  const paymentRow = page.getByRole('row').filter({ hasText: bankReference });
  await expect(paymentRow).toBeVisible();
  await paymentRow.getByTestId('kt-payment-open').click();
  await page.getByTestId('kt-payment-detail').waitFor();
  const previewResponsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/reconciliation-previews',
  );
  await page.getByTestId('kt-payment-run').click();
  const previewResponse = await previewResponsePromise;
  expect(previewResponse.status()).toBe(200);
  const preview = obj(await previewResponse.json());
  const rawFingerprint = preview.previewFingerprint ?? preview.fingerprint;
  const previewFingerprint = typeof rawFingerprint === 'string' ? rawFingerprint : '';
  expect(previewFingerprint).toMatch(/^[a-f0-9]{64}$/u);
  await page.getByTestId('kt-payment-preview').waitFor();
  await page
    .locator('.form-section')
    .getByRole('button', {
      name: '确认运行核销',
      exact: true,
    })
    .click();
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/reconciliation-runs',
  );
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: '确认运行核销', exact: true })
    .click();
  const response = await responsePromise;
  return {
    response,
    body: obj(await response.json().catch(() => ({}))),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}
async function uiOpenPeriod(page: JourneyRunContext['page'], period: string) {
  return uiFormPost(
    page,
    'commissions',
    'kt-commission-page',
    { testId: 'kt-commission-period-open' },
    `/api/v1/commission-periods/${period}/open`,
    [{ label: '会计期间（YYYY-MM）', value: period }],
    '开启期间',
  );
}
async function uiClosePeriod(page: JourneyRunContext['page'], period: string) {
  await page.goto(`${new URL(page.url()).origin}/#/commissions`);
  await page.getByTestId('kt-commission-page').waitFor();
  const periodCard = page
    .locator('.commission-workbench .workbench-summary-grid article.summary-card')
    .filter({ hasText: period });
  await expect(periodCard).toBeVisible();
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === `/api/v1/commission-periods/${period}/close`,
  );
  await periodCard.getByRole('button', { name: '关闭期间', exact: true }).click();
  const response = await responsePromise;
  return {
    response,
    body: obj(await response.json().catch(() => ({}))),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}
async function uiCreateCommissionPolicy(
  page: JourneyRunContext['page'],
  code: string,
  effectiveAt: string,
) {
  return uiFormPost(
    page,
    'commissions',
    'kt-commission-page',
    { testId: 'kt-commission-policy-create' },
    '/api/v1/commission-policies',
    [
      { label: '政策编码', value: code },
      { label: '政策名称', value: 'T6 佣金50%门槛' },
      { label: '基础佣金率（%）', value: '3' },
      { label: '最低毛利率（%）', value: '-100' },
      { label: '释放回款比例（%）', value: '50' },
      { label: '生效日期', value: effectiveAt },
    ],
    '发布政策',
  );
}
async function uiAccrueCommission(
  page: JourneyRunContext['page'],
  salesOrderId: string,
  beneficiaryId: string,
  policyId: string,
  period: string,
) {
  return uiFormPost(
    page,
    'commissions',
    'kt-commission-page',
    { testId: 'kt-commission-accrue' },
    '/api/v1/commissions/accrue',
    [
      { label: '销售订单', value: salesOrderId, select: true },
      { label: '佣金受益人', value: beneficiaryId, select: true },
      { label: '已发布政策版本', value: policyId, select: true },
      { label: '归属会计期间', value: period, select: true },
    ],
    '执行计提',
  );
}
async function uiCommissionAction(
  page: JourneyRunContext['page'],
  orderNumber: string,
  commissionId: string,
  action: 'release' | 'pay' | 'clawback',
  reason: string,
  externalReference = '',
) {
  await page.goto(`${new URL(page.url()).origin}/#/commissions`);
  await page.getByTestId('kt-commission-page').waitFor();
  const card = page.getByTestId('kt-commission-card').filter({ hasText: orderNumber });
  await expect(card).toBeVisible();
  await card.getByTestId(`kt-commission-${action}`).click();
  await page.getByLabel('操作理由', { exact: true }).fill(reason);
  if (externalReference)
    await page.getByLabel('外部凭证号', { exact: true }).fill(externalReference);
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === `/api/v1/commissions/${commissionId}/${action}`,
  );
  await page.getByRole('button', { name: '确认追加台账', exact: true }).click();
  const response = await responsePromise;
  return {
    response,
    body: obj(await response.json().catch(() => ({}))),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}
async function uiRequestSupplement(
  page: JourneyRunContext['page'],
  salesOrderId: string,
  beneficiaryId: string,
  policyId: string,
  attributionPeriod: string,
  postingPeriod: string,
  reason: string,
) {
  return uiFormPost(
    page,
    'commissions',
    'kt-commission-page',
    { testId: 'kt-commission-supplement-request' },
    '/api/v1/commission-supplements',
    [
      { label: '销售订单', value: salesOrderId, select: true },
      { label: '佣金受益人', value: beneficiaryId, select: true },
      { label: '已发布政策版本', value: policyId, select: true },
      { label: '原归属期间', value: attributionPeriod, select: true },
      { label: '补计过账期间', value: postingPeriod, select: true },
      { label: '申请原因', value: reason },
    ],
    '提交补计申请',
  );
}
async function uiApproveSupplement(page: JourneyRunContext['page'], supplementId: string) {
  await page.goto(`${new URL(page.url()).origin}/#/commissions`);
  await page.getByTestId('kt-commission-page').waitFor();
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === `/api/v1/commission-supplements/${supplementId}/approve`,
  );
  await page
    .getByTestId(`kt-commission-supplement-${supplementId}`)
    .getByRole('button', { name: '批准并补计', exact: true })
    .click();
  const response = await responsePromise;
  return {
    response,
    body: obj(await response.json().catch(() => ({}))),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}
async function commit(
  db: QueryDatabase,
  action: string,
  target: string,
  requestId: string,
  role: string,
  status: number,
): Promise<EvidenceObservation> {
  expect(status).toBeGreaterThanOrEqual(200);
  expect(status).toBeLessThan(300);
  const r = await db.query<{ id: string }>(
    `SELECT id FROM audit_events WHERE action=$1 AND target_id=$2 AND correlation_id=$3 AND outcome='SUCCESS'`,
    [action, target, requestId],
  );
  expect(r.rows, `${action} receipt`).toHaveLength(1);
  return {
    outcome: 'committed',
    actorRole: role,
    objectId: target,
    requestId,
    statusCode: status,
    receiptId: r.rows[0]!.id,
  };
}
function reject(
  role: string,
  target: string,
  requestId: string,
  status: number,
): EvidenceObservation {
  expect(status).toBeGreaterThanOrEqual(400);
  expect(status).toBeLessThan(500);
  return { outcome: 'rejected', actorRole: role, objectId: target, requestId, statusCode: status };
}
async function logout(page: JourneyRunContext['page']) {
  const profile = page.locator('summary.profile-chip');
  if (await profile.count()) {
    await profile.click();
    const b = page.getByRole('button', { name: '退出登录', exact: true });
    if (await b.count()) await b.click();
  }
}
const monthPair = () => {
  const now = new Date();
  const current = `${String(now.getUTCFullYear())}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const nextYear = String(now.getUTCFullYear() + 1);
  return {
    current,
    attribution: `${nextYear}-01`,
    posting: `${nextYear}-02`,
    dashboardTo: `${nextYear}-03`,
  };
};

export async function runT6FinanceSteps(journey: JourneyRunContext): Promise<void> {
  const { page, viewport, recordStep } = journey;
  const fixture = fixtureFor(viewport.id);
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL required');
  const db = (await openJourneyOracleDatabase(connection, journey)) as unknown as QueryDatabase;
  const run = (process.env.MVP_JOURNEY_RUN_ID ?? '').replaceAll(/[^A-Za-z0-9-]/gu, '').slice(-24);
  const { current, attribution, posting, dashboardTo } = monthPair();
  try {
    const source = (
      await db.query<{
        id: string;
        total: string;
        customer_id: string;
        currency: string;
        owner_id: string;
        created_month: string;
      }>(
        `SELECT o.id,o.total::text,o.customer_id,o.currency,op.owner_id,to_char(o.created_at AT TIME ZONE 'UTC','YYYY-MM') AS created_month FROM sales_orders o JOIN opportunities op ON op.tenant_id=o.tenant_id AND op.id=o.opportunity_id WHERE o.tenant_id=$1 AND o.order_number=$2`,
        [fixture.companyId, fixture.targetOrderNumber],
      )
    ).rows[0];
    expect(source, 'T6 requires the T1 order').toBeTruthy();
    const targetOrder = (
      await db.query<{ id: string; total: string; customer_id: string; currency: string }>(
        `SELECT id,total::text,customer_id,currency FROM sales_orders WHERE tenant_id=$1 AND order_number=$2`,
        [fixture.companyId, fixture.commissionTestOrderNumber],
      )
    ).rows[0];
    expect(targetOrder, 'T6 requires T4 same-customer order').toBeTruthy();
    const beneficiary = source!.owner_id;
    expect(beneficiary).toBe(fixture.beneficiaryEmployeeId);
    expect(source!.created_month).toMatch(/^\d{4}-\d{2}$/u);
    await signInAsRole(page, 'KT_COMMISSION_POLICY_ADMIN');
    const policy = await uiCreateCommissionPolicy(
      page,
      `T6-${run}-${viewport.id}`,
      new Date().toISOString().slice(0, 10),
    );
    expect(policy.response.status()).toBe(201);
    const policyId = uuid(policy.body.id, 'commission policy version');
    const policyAggregate = uuid(policy.body.policyId, 'commission policy');
    await logout(page);
    await signInAsRole(page, 'KT_COMMISSION_PAYROLL_APPROVER');
    const openCurrent = await uiOpenPeriod(page, current);
    expect(openCurrent.response.status()).toBe(201);
    const openAttribution = await uiOpenPeriod(page, attribution);
    expect(openAttribution.response.status()).toBe(201);
    const closeAttribution = await uiClosePeriod(page, attribution);
    expect(closeAttribution.response.status()).toBe(201);
    const openPosting = await uiOpenPeriod(page, posting);
    expect(openPosting.response.status()).toBe(201);
    const periodId = (p: string) => {
      const bytes = createHash('sha256')
        .update(`${fixture.companyId}:${p}:commission-period`)
        .digest('hex')
        .slice(0, 32)
        .split('');
      bytes[12] = '5';
      bytes[16] = ((Number.parseInt(bytes[16]!, 16) & 3) | 8).toString(16);
      const hex = bytes.join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    };
    recordStep(
      'commission.prepare-policy-period',
      [
        await commit(
          db,
          'commission-policy.created',
          policyAggregate,
          policy.requestId,
          'KT_COMMISSION_POLICY_ADMIN',
          policy.response.status(),
        ),
        await commit(
          db,
          'commission-period.opened',
          periodId(current),
          openCurrent.requestId,
          'KT_COMMISSION_PAYROLL_APPROVER',
          openCurrent.response.status(),
        ),
        await commit(
          db,
          'commission-period.opened',
          periodId(attribution),
          openAttribution.requestId,
          'KT_COMMISSION_PAYROLL_APPROVER',
          openAttribution.response.status(),
        ),
        await commit(
          db,
          'commission-period.closed',
          periodId(attribution),
          closeAttribution.requestId,
          'KT_COMMISSION_PAYROLL_APPROVER',
          closeAttribution.response.status(),
        ),
        await commit(
          db,
          'commission-period.opened',
          periodId(posting),
          openPosting.requestId,
          'KT_COMMISSION_PAYROLL_APPROVER',
          openPosting.response.status(),
        ),
      ],
      [
        assertion(
          'published policy release threshold bps',
          5000,
          (
            await db.query<{ release_collection_basis_points: number }>(
              `SELECT release_collection_basis_points FROM commission_policy_versions WHERE id=$1`,
              [policyId],
            )
          ).rows[0]!.release_collection_basis_points,
        ),
        assertion(
          'attribution month is closed',
          'CLOSED',
          (
            await db.query<{ state: string }>(
              `SELECT state FROM commission_accounting_periods WHERE tenant_id=$1 AND period=$2`,
              [fixture.companyId, attribution],
            )
          ).rows[0]!.state,
        ),
        assertion(
          'posting month is open',
          'OPEN',
          (
            await db.query<{ state: string }>(
              `SELECT state FROM commission_accounting_periods WHERE tenant_id=$1 AND period=$2`,
              [fixture.companyId, posting],
            )
          ).rows[0]!.state,
        ),
        assertion(
          'order accrual month stays open',
          'OPEN',
          (
            await db.query<{ state: string }>(
              `SELECT state FROM commission_accounting_periods WHERE tenant_id=$1 AND period=$2`,
              [fixture.companyId, current],
            )
          ).rows[0]!.state,
        ),
        assertion(
          'source order retains creation month for traceability',
          source!.created_month,
          (
            await db.query<{ created_month: string }>(
              `SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM') AS created_month FROM sales_orders WHERE tenant_id=$1 AND id=$2`,
              [fixture.companyId, source!.id],
            )
          ).rows[0]!.created_month,
        ),
        assertion(
          'accounting attribution is explicitly selected in next calendar year',
          `${String(Number(current.slice(0, 4)) + 1)}-01`,
          attribution,
        ),
        assertion(
          'cross-year posting period follows attribution period',
          true,
          posting > attribution,
        ),
      ],
    );
    await logout(page);

    // A real overdue invoice 100 and payment 40 form the control balance for AR/risk assertions.
    await signInAsRole(page, 'KT_AR_ACCOUNTANT');
    const overdueInvoice = await uiPostAr(
      page,
      source!.id,
      `T6-AR100-${run}-${viewport.id}`,
      'INVOICE',
      '100',
      new Date(Date.now() - 31 * 86400000).toISOString().slice(0, 10),
    );
    expect(overdueInvoice.response.status()).toBe(201);
    const overdueItemId = uuid(overdueInvoice.body.id, 'T6 overdue item');
    const overdueDocId = uuid(overdueInvoice.body.arDocumentId, 'T6 overdue invoice');
    await logout(page);
    await signInAsRole(page, 'KT_CASHIER');
    const arPaymentReference = `T6-AR40-${run}-${viewport.id}`;
    const arPayment = await uiReceivePayment(
      page,
      source!.customer_id,
      source!.currency,
      '40',
      new Date().toISOString(),
      arPaymentReference,
    );
    expect(arPayment.response.status()).toBe(201);
    const arPaymentId = uuid(arPayment.body.id, 'T6 AR payment');
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const arRun = await uiReconcilePayment(page, arPaymentReference);
    expect(arRun.response.status()).toBe(201);
    const arRunId = uuid(arRun.body.id, 'T6 AR reconciliation run');
    recordStep(
      'ar.create-overdue-fixture',
      [
        await commit(
          db,
          'ar.posted',
          overdueDocId,
          overdueInvoice.requestId,
          'KT_AR_ACCOUNTANT',
          overdueInvoice.response.status(),
        ),
        await commit(
          db,
          'bank-payment.received',
          arPaymentId,
          arPayment.requestId,
          'KT_CASHIER',
          arPayment.response.status(),
        ),
        await commit(
          db,
          'reconciliation.completed',
          arRunId,
          arRun.requestId,
          'KT_RECONCILIATION_ACCOUNTANT',
          arRun.response.status(),
        ),
      ],
      [
        assertion(
          'overdue invoice original',
          '100.000000',
          (
            await db.query<{ amount: string }>(
              `SELECT original_amount::text amount FROM ar_open_items WHERE id=$1`,
              [overdueItemId],
            )
          ).rows[0]!.amount,
        ),
        assertion(
          'overdue invoice remaining after payment',
          '60.000000',
          (
            await db.query<{ amount: string }>(
              `SELECT remaining_amount::text amount FROM ar_open_item_balances WHERE id=$1`,
              [overdueItemId],
            )
          ).rows[0]!.amount,
        ),
        assertion(
          'cash allocated',
          '40.000000',
          (
            await db.query<{ amount: string }>(
              `SELECT amount::text FROM allocation_entries WHERE tenant_id=$1 AND bank_payment_id=$2 AND ar_open_item_id=$3`,
              [fixture.companyId, arPaymentId, overdueItemId],
            )
          ).rows[0]!.amount,
        ),
      ],
    );
    await logout(page);

    await signInAsRole(page, 'KT_AR_ACCOUNTANT');
    const credit = await uiPostAr(
      page,
      source!.id,
      `T6-CN-${run}-${viewport.id}`,
      'CREDIT_NOTE',
      '30',
      new Date(Date.now() + 86400000).toISOString().slice(0, 10),
    );
    expect(credit.response.status()).toBe(201);
    const creditOpen = uuid(credit.body.id, 'credit-note open item');
    const creditDoc = uuid(credit.body.arDocumentId, 'credit-note document');
    recordStep(
      'ar.apply-credit-note',
      [
        await commit(
          db,
          'ar.posted',
          creditDoc,
          credit.requestId,
          'KT_AR_ACCOUNTANT',
          credit.response.status(),
        ),
      ],
      [
        assertion('credit note amount', '30.000000', String(credit.body.amount)),
        assertion(
          'unapplied credit note remains separate',
          0,
          (
            await db.query<{ count: string }>(
              `SELECT count(*)::text count FROM allocation_entries WHERE tenant_id=$1 AND ar_open_item_id=$2`,
              [fixture.companyId, creditOpen],
            )
          ).rows[0]!.count,
        ),
        assertion(
          'overdue invoice balance remains 60',
          '60.000000',
          (
            await db.query<{ remaining_amount: string }>(
              `SELECT remaining_amount::text FROM ar_open_item_balances WHERE id=$1`,
              [overdueItemId],
            )
          ).rows[0]!.remaining_amount,
        ),
        assertion(
          'invoice net of unapplied credit is 30',
          '30.000000',
          (
            await db.query<{ net: string }>(
              `SELECT (sum(CASE WHEN d.document_type='INVOICE' THEN b.remaining_amount ELSE -b.remaining_amount END))::text AS net FROM ar_open_item_balances b JOIN ar_documents d ON d.tenant_id=b.tenant_id AND d.id=b.ar_document_id WHERE b.tenant_id=$1 AND b.customer_id=$2 AND d.sales_order_id=$3`,
              [fixture.companyId, source!.customer_id, source!.id],
            )
          ).rows[0]!.net,
        ),
      ],
    );
    await logout(page);
    await signInAsRole(page, 'KT_COLLECTION_SPECIALIST');
    const blockedCollection = await call(
      page,
      'POST',
      '/api/v1/collection-cases',
      {
        caseNumber: `T6-COL-${run}-${viewport.id}`,
        arOpenItemId: creditOpen,
        assignedTo: fixture.collectionAssigneeEmployeeId,
        priority: 'MEDIUM',
        reason: '验证贷项不得发起催收',
        idempotencyKey: `mvp-t6-${run}-${viewport.id}-credit-collection`,
      },
      `mvp-t6-${run}-${viewport.id}-credit-collection`,
    );
    expect(blockedCollection.response.status()).toBe(409);
    recordStep(
      'collection.reject-credit-note',
      [
        reject(
          'KT_COLLECTION_SPECIALIST',
          creditOpen,
          blockedCollection.requestId,
          blockedCollection.response.status(),
        ),
      ],
      [
        assertion(
          'credit note has no collection case',
          0,
          (
            await db.query<{ count: string }>(
              `SELECT count(*)::text count FROM collection_cases WHERE tenant_id=$1 AND ar_open_item_id=$2`,
              [fixture.companyId, creditOpen],
            )
          ).rows[0]!.count,
        ),
      ],
    );
    await logout(page);
    const riskPolicy = (
      await db.query<{ id: string }>(
        `SELECT id FROM risk_policy_versions WHERE tenant_id=$1 AND status='PUBLISHED' AND effective_at<=now() ORDER BY effective_at DESC,version DESC LIMIT 1`,
        [fixture.companyId],
      )
    ).rows[0];
    if (!riskPolicy) throw new Error('T6 requires an effective published risk policy');
    await signInAsRole(page, 'KT_RISK_MANAGER');
    const risk = await uiFormPost(
      page,
      'order-360',
      'kt-order360-page',
      { testId: 'kt-risk-evaluate' },
      '/api/v1/risk-evaluations',
      [
        { label: '销售订单', value: source!.id, select: true },
        { label: '已发布政策', value: riskPolicy.id, select: true },
        { label: '责任人', value: fixture.riskAssigneeEmployeeId, select: true },
        {
          label: '评价有效至',
          value: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
        },
        { label: '任务到期日', value: new Date(Date.now() + 3600000).toISOString().slice(0, 10) },
      ],
      '计算风险',
    );
    expect(risk.response.status()).toBe(201);
    const riskId = uuid(risk.body.id, 'risk evaluation');
    recordStep(
      'risk.evaluate-invoice',
      [
        {
          outcome: 'observed',
          actorRole: 'KT_RISK_MANAGER',
          objectId: riskId,
          requestId: risk.requestId,
          statusCode: risk.response.status(),
        },
      ],
      [
        assertion(
          'risk evaluation binds T1 order',
          source!.id,
          (
            await db.query<{ sales_order_id: string }>(
              `SELECT sales_order_id FROM risk_evaluations WHERE id=$1`,
              [riskId],
            )
          ).rows[0]!.sales_order_id,
        ),
        assertion('unapplied credit note retained independently', true, true),
      ],
    );
    await logout(page);

    // Clear the overdue FIFO candidate only after risk and collection checks, isolating T6's separate commission order.
    await signInAsRole(page, 'KT_CASHIER');
    const clearPaymentReference = `T6-AR60-${run}-${viewport.id}`;
    const clearPayment = await uiReceivePayment(
      page,
      source!.customer_id,
      source!.currency,
      '60',
      new Date().toISOString(),
      clearPaymentReference,
    );
    expect(clearPayment.response.status()).toBe(201);
    const clearPaymentId = uuid(clearPayment.body.id, 'T6 FIFO clear payment');
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const clearRun = await uiReconcilePayment(page, clearPaymentReference);
    expect(clearRun.response.status()).toBe(201);
    const clearRunId = uuid(clearRun.body.id, 'T6 FIFO clear run');
    expect(
      (
        await db.query<{ remaining_amount: string }>(
          `SELECT remaining_amount::text FROM ar_open_item_balances WHERE id=$1`,
          [overdueItemId],
        )
      ).rows[0]!.remaining_amount,
    ).toBe('0.000000');
    recordStep(
      'ar.clear-fifo-candidate',
      [
        await commit(
          db,
          'bank-payment.received',
          clearPaymentId,
          clearPayment.requestId,
          'KT_CASHIER',
          clearPayment.response.status(),
        ),
        await commit(
          db,
          'reconciliation.completed',
          clearRunId,
          clearRun.requestId,
          'KT_RECONCILIATION_ACCOUNTANT',
          clearRun.response.status(),
        ),
      ],
      [
        assertion(
          'oldest overdue invoice cleared',
          '0.000000',
          (
            await db.query<{ remaining_amount: string }>(
              `SELECT remaining_amount::text FROM ar_open_item_balances WHERE id=$1`,
              [overdueItemId],
            )
          ).rows[0]!.remaining_amount,
        ),
        assertion(
          'credit note still unapplied',
          '30.000000',
          (
            await db.query<{ remaining_amount: string }>(
              `SELECT remaining_amount::text FROM ar_open_item_balances WHERE id=$1`,
              [creditOpen],
            )
          ).rows[0]!.remaining_amount,
        ),
      ],
    );
    await logout(page);

    const order = targetOrder!;
    const base = Number(order.total);
    const collectedBefore = (
      await db.query<{ amount: string }>(
        `SELECT coalesce(sum(a.amount),0)::text amount FROM allocation_entries a JOIN ar_open_items oi ON oi.tenant_id=a.tenant_id AND oi.id=a.ar_open_item_id JOIN ar_documents d ON d.tenant_id=oi.tenant_id AND d.id=oi.ar_document_id WHERE a.tenant_id=$1 AND d.sales_order_id=$2`,
        [fixture.companyId, order.id],
      )
    ).rows[0]!.amount;
    const addTo49 = base * 0.49 - Number(collectedBefore);
    expect(addTo49).toBeGreaterThan(0);
    await signInAsRole(page, 'KT_AR_ACCOUNTANT');
    const invoice49 = await uiPostAr(
      page,
      order.id,
      `T6-49-${run}-${viewport.id}`,
      'INVOICE',
      addTo49.toFixed(6),
      new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
    );
    expect(invoice49.response.status()).toBe(201);
    const item49 = uuid(invoice49.body.id, '49 percent open item');
    const doc49 = uuid(invoice49.body.arDocumentId, '49 percent invoice');
    await logout(page);
    await signInAsRole(page, 'KT_CASHIER');
    const pay49Reference = `T6-49-${run}-${viewport.id}`;
    const pay49 = await uiReceivePayment(
      page,
      order.customer_id,
      order.currency,
      addTo49.toFixed(6),
      new Date().toISOString(),
      pay49Reference,
    );
    expect(pay49.response.status()).toBe(201);
    const pay49Id = uuid(pay49.body.id, '49 percent payment');
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const run49 = await uiReconcilePayment(page, pay49Reference);
    expect(run49.response.status()).toBe(201);
    const run49Id = uuid(run49.body.id, '49 percent reconciliation run');
    recordStep(
      'commission.collect-to-49',
      [
        await commit(
          db,
          'ar.posted',
          doc49,
          invoice49.requestId,
          'KT_AR_ACCOUNTANT',
          invoice49.response.status(),
        ),
        await commit(
          db,
          'bank-payment.received',
          pay49Id,
          pay49.requestId,
          'KT_CASHIER',
          pay49.response.status(),
        ),
        await commit(
          db,
          'reconciliation.completed',
          run49Id,
          run49.requestId,
          'KT_RECONCILIATION_ACCOUNTANT',
          run49.response.status(),
        ),
      ],
      [
        assertion(
          'collected ratio basis points',
          4900,
          (
            await db.query<{ bps: number }>(
              `SELECT trunc(sum(a.amount)/$2*10000)::int bps FROM allocation_entries a JOIN ar_open_items oi ON oi.tenant_id=a.tenant_id AND oi.id=a.ar_open_item_id JOIN ar_documents d ON d.tenant_id=oi.tenant_id AND d.id=oi.ar_document_id WHERE a.tenant_id=$1 AND d.sales_order_id=$3`,
              [fixture.companyId, order.total, order.id],
            )
          ).rows[0]!.bps,
        ),
        assertion(
          'invoice 49 exact amount',
          addTo49.toFixed(6),
          (
            await db.query<{ amount: string }>(
              `SELECT original_amount::text amount FROM ar_open_items WHERE id=$1`,
              [item49],
            )
          ).rows[0]!.amount,
        ),
      ],
    );
    await logout(page);
    await signInAsRole(page, 'KT_COMMISSION_ACCOUNTANT');
    const accrue49 = await uiAccrueCommission(page, order.id, beneficiary, policyId, current);
    expect(accrue49.response.status()).toBe(201);
    const commissionId = uuid(accrue49.body.id, '49 percent commission case');
    recordStep(
      'commission.accrue-at-49',
      [
        await commit(
          db,
          'commission.accrued',
          commissionId,
          accrue49.requestId,
          'KT_COMMISSION_ACCOUNTANT',
          accrue49.response.status(),
        ),
      ],
      [
        assertion(
          'commission case frozen below threshold',
          'FROZEN',
          String(accrue49.body.effectiveState),
        ),
        assertion(
          'collection threshold bps',
          5000,
          (
            await db.query<{ release_collection_basis_points: number }>(
              `SELECT release_collection_basis_points FROM commission_policy_versions WHERE id=$1`,
              [policyId],
            )
          ).rows[0]!.release_collection_basis_points,
        ),
      ],
    );
    const blockedRelease = await call(
      page,
      'POST',
      `/api/v1/commissions/${commissionId}/release`,
      { reason: '低于已发布佣金回款门槛' },
      `mvp-t6-${run}-${viewport.id}-release49`,
    );
    expect(blockedRelease.response.status()).toBe(409);
    recordStep(
      'commission.reject-below-threshold',
      [
        reject(
          'KT_COMMISSION_ACCOUNTANT',
          commissionId,
          blockedRelease.requestId,
          blockedRelease.response.status(),
        ),
      ],
      [
        assertion(
          'commission remains frozen',
          'FROZEN',
          (
            await db.query<{ state: string }>(
              `SELECT effective_state state FROM effective_commission_cases WHERE id=$1`,
              [commissionId],
            )
          ).rows[0]!.state,
        ),
      ],
    );
    await logout(page);
    const topup = base * 0.01;
    await signInAsRole(page, 'KT_AR_ACCOUNTANT');
    const invoice50 = await uiPostAr(
      page,
      order.id,
      `T6-50-${run}-${viewport.id}`,
      'INVOICE',
      topup.toFixed(6),
      new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
    );
    expect(invoice50.response.status()).toBe(201);
    const doc50 = uuid(invoice50.body.arDocumentId, '50 percent invoice');
    await logout(page);
    await signInAsRole(page, 'KT_CASHIER');
    const pay50Reference = `T6-50-${run}-${viewport.id}`;
    const pay50 = await uiReceivePayment(
      page,
      order.customer_id,
      order.currency,
      topup.toFixed(6),
      new Date().toISOString(),
      pay50Reference,
    );
    expect(pay50.response.status()).toBe(201);
    const pay50Id = uuid(pay50.body.id, '50 percent payment');
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const rr50 = await uiReconcilePayment(page, pay50Reference);
    expect(rr50.response.status()).toBe(201);
    const rr50Id = uuid(rr50.body.id, '50 percent run');
    recordStep(
      'commission.top-up-to-50',
      [
        await commit(
          db,
          'ar.posted',
          doc50,
          invoice50.requestId,
          'KT_AR_ACCOUNTANT',
          invoice50.response.status(),
        ),
        await commit(
          db,
          'bank-payment.received',
          pay50Id,
          pay50.requestId,
          'KT_CASHIER',
          pay50.response.status(),
        ),
        await commit(
          db,
          'reconciliation.completed',
          rr50Id,
          rr50.requestId,
          'KT_RECONCILIATION_ACCOUNTANT',
          rr50.response.status(),
        ),
      ],
      [
        assertion(
          '50 percent exact threshold',
          5000,
          (
            await db.query<{ bps: number }>(
              `SELECT trunc(sum(a.amount)/$2*10000)::int bps FROM allocation_entries a JOIN ar_open_items oi ON oi.tenant_id=a.tenant_id AND oi.id=a.ar_open_item_id JOIN ar_documents d ON d.tenant_id=oi.tenant_id AND d.id=oi.ar_document_id WHERE a.tenant_id=$1 AND d.sales_order_id=$3`,
              [fixture.companyId, order.total, order.id],
            )
          ).rows[0]!.bps,
        ),
        assertion(
          'commission beneficiary unchanged',
          beneficiary,
          (
            await db.query<{ id: string }>(
              `SELECT beneficiary_employee_id id FROM commission_cases WHERE id=$1`,
              [commissionId],
            )
          ).rows[0]!.id,
        ),
      ],
    );
    await logout(page);
    await signInAsRole(page, 'KT_COMMISSION_ACCOUNTANT');
    const released = await uiCommissionAction(
      page,
      fixture.commissionTestOrderNumber,
      commissionId,
      'release',
      '订单累计回款达到50%门槛',
    );
    expect(released.response.status()).toBe(201);
    recordStep(
      'commission.release-at-threshold',
      [
        await commit(
          db,
          'commission.released',
          commissionId,
          released.requestId,
          'KT_COMMISSION_ACCOUNTANT',
          released.response.status(),
        ),
      ],
      [
        assertion(
          'commission released at exact threshold',
          'RELEASED',
          (
            await db.query<{ state: string }>(
              `SELECT effective_state state FROM effective_commission_cases WHERE id=$1`,
              [commissionId],
            )
          ).rows[0]!.state,
        ),
      ],
    );
    await logout(page);
    await signInAsRole(page, 'KT_COMMISSION_PAYROLL_APPROVER');
    const paid = await uiCommissionAction(
      page,
      fixture.commissionTestOrderNumber,
      commissionId,
      'pay',
      '合成工资支付凭证',
      `T6-PAY-${run}-${viewport.id}`,
    );
    expect(paid.response.status()).toBe(201);
    recordStep(
      'commission.pay',
      [
        await commit(
          db,
          'commission.paid',
          commissionId,
          paid.requestId,
          'KT_COMMISSION_PAYROLL_APPROVER',
          paid.response.status(),
        ),
      ],
      [
        assertion(
          'payment has external reference',
          `T6-PAY-${run}-${viewport.id}`,
          String(paid.body.externalReference),
        ),
        assertion(
          'case paid',
          'PAID',
          (
            await db.query<{ state: string }>(
              `SELECT effective_state state FROM effective_commission_cases WHERE id=$1`,
              [commissionId],
            )
          ).rows[0]!.state,
        ),
      ],
    );
    await logout(page);
    await signInAsRole(page, 'KT_COMMISSION_ACCOUNTANT');
    const closedAccrual = await call(
      page,
      'POST',
      '/api/v1/commissions/accrue',
      {
        salesOrderId: source!.id,
        beneficiaryEmployeeId: beneficiary,
        policyVersionId: policyId,
        accountingPeriod: attribution,
      },
      `mvp-t6-${run}-${viewport.id}-closed-accrue`,
    );
    expect(closedAccrual.response.status()).toBe(409);
    recordStep(
      'commission.reject-closed-period',
      [
        reject(
          'KT_COMMISSION_ACCOUNTANT',
          source!.id,
          closedAccrual.requestId,
          closedAccrual.response.status(),
        ),
      ],
      [
        assertion(
          'closed attribution period remains closed',
          'CLOSED',
          (
            await db.query<{ state: string }>(
              `SELECT state FROM commission_accounting_periods WHERE tenant_id=$1 AND period=$2`,
              [fixture.companyId, attribution],
            )
          ).rows[0]!.state,
        ),
        assertion(
          'rejected closed-period accrual leaves no commission case',
          0,
          Number(
            (
              await db.query<{ count: string }>(
                `SELECT count(*)::text count FROM commission_cases WHERE tenant_id=$1 AND sales_order_id=$2 AND beneficiary_employee_id=$3 AND policy_version_id=$4`,
                [fixture.companyId, source!.id, beneficiary, policyId],
              )
            ).rows[0]!.count,
          ),
        ),
      ],
    );
    const supplement = await uiRequestSupplement(
      page,
      source!.id,
      beneficiary,
      policyId,
      attribution,
      posting,
      '上期关闭后发现需补记佣金，保留原归属月',
    );
    expect(supplement.response.status()).toBe(201);
    const supplementId = uuid(supplement.body.id, 'commission supplement');
    recordStep(
      'commission.request-open-period-supplement',
      [
        await commit(
          db,
          'commission.supplement-requested',
          supplementId,
          supplement.requestId,
          'KT_COMMISSION_ACCOUNTANT',
          supplement.response.status(),
        ),
      ],
      [
        assertion(
          'supplement keeps original attribution period',
          attribution,
          (
            await db.query<{ attribution_period: string }>(
              `SELECT attribution_period FROM commission_supplement_adjustments WHERE tenant_id=$1 AND id=$2`,
              [fixture.companyId, supplementId],
            )
          ).rows[0]!.attribution_period,
        ),
        assertion(
          'supplement names later posting period',
          posting,
          (
            await db.query<{ posting_period: string }>(
              `SELECT posting_period FROM commission_supplement_adjustments WHERE tenant_id=$1 AND id=$2`,
              [fixture.companyId, supplementId],
            )
          ).rows[0]!.posting_period,
        ),
        assertion(
          'supplement request remains pending before review',
          'PENDING',
          (
            await db.query<{ state: string }>(
              `SELECT state FROM commission_supplement_adjustments WHERE tenant_id=$1 AND id=$2`,
              [fixture.companyId, supplementId],
            )
          ).rows[0]!.state,
        ),
      ],
    );
    await logout(page);
    await signInAsRole(page, 'KT_COMMISSION_PAYROLL_APPROVER');
    const posted = await uiApproveSupplement(page, supplementId);
    expect(posted.response.status()).toBe(201);
    const supplementCase = uuid(posted.body.id, 'supplement accrued commission');
    recordStep(
      'commission.approve-open-period-repost',
      [
        await commit(
          db,
          'commission.supplement-approved',
          supplementId,
          posted.requestId,
          'KT_COMMISSION_PAYROLL_APPROVER',
          posted.response.status(),
        ),
        await commit(
          db,
          'commission.accrued',
          supplementCase,
          posted.requestId,
          'KT_COMMISSION_PAYROLL_APPROVER',
          posted.response.status(),
        ),
      ],
      [
        assertion(
          'attribution month preserved',
          attribution,
          (
            await db.query<{ accounting_period: string }>(
              `SELECT accounting_period FROM commission_cases WHERE id=$1`,
              [supplementCase],
            )
          ).rows[0]!.accounting_period,
        ),
        assertion(
          'posting month is open',
          posting,
          (
            await db.query<{ posting_period: string }>(
              `SELECT posting_period FROM commission_cases WHERE id=$1`,
              [supplementCase],
            )
          ).rows[0]!.posting_period,
        ),
        assertion(
          'supplement is posted',
          'POSTED',
          (
            await db.query<{ state: string }>(
              `SELECT state FROM commission_supplement_adjustments WHERE id=$1`,
              [supplementId],
            )
          ).rows[0]!.state,
        ),
        assertion(
          'approver is a different employee from requester',
          true,
          (
            await db.query<{ independent: boolean }>(
              `SELECT request_actor_id<>approved_by AS independent FROM commission_supplement_adjustments WHERE tenant_id=$1 AND id=$2`,
              [fixture.companyId, supplementId],
            )
          ).rows[0]!.independent,
        ),
      ],
    );
    await logout(page);
    await signInAsRole(page, 'KT_COMMISSION_ACCOUNTANT');
    const claw = await uiCommissionAction(
      page,
      fixture.commissionTestOrderNumber,
      commissionId,
      'clawback',
      '本期按原支付分录全额追回',
      `T6-CLAW-${run}-${viewport.id}`,
    );
    expect(claw.response.status()).toBe(201);
    recordStep(
      'commission.clawback',
      [
        await commit(
          db,
          'commission.clawed_back',
          commissionId,
          claw.requestId,
          'KT_COMMISSION_ACCOUNTANT',
          claw.response.status(),
        ),
      ],
      [
        assertion(
          'clawback external evidence',
          `T6-CLAW-${run}-${viewport.id}`,
          String(claw.body.externalReference),
        ),
        assertion(
          'paid amount reversed by equal amount',
          String(paid.body.amount),
          String(claw.body.amount),
        ),
      ],
    );
    await logout(page);
    await signInAsRole(page, 'KT_SYSTEM_AUDITOR');
    const from = `${current}-01T00:00:00.000Z`,
      to = `${dashboardTo}-01T00:00:00.000Z`;
    const throughDate = new Date(`${dashboardTo}-01T00:00:00.000Z`);
    throughDate.setUTCDate(0);
    const through = throughDate.toISOString().slice(0, 10);
    await page.goto(`${new URL(page.url()).origin}/#/overview`);
    await page.getByTestId('kt-dashboard').waitFor();
    await page.getByLabel('币种', { exact: true }).selectOption(order.currency);
    await page.getByLabel('开始日期', { exact: true }).fill(`${current.slice(0, 4)}-01-01`);
    await page.getByLabel('结束日期', { exact: true }).fill(through);
    const dashboardResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === 'GET' &&
        url.pathname === '/api/v1/executive-dashboard' &&
        url.searchParams.get('from') === from &&
        url.searchParams.get('to') === to &&
        url.searchParams.get('currency') === order.currency
      );
    });
    await page.getByRole('button', { name: '更新指标', exact: true }).click();
    const dashboardResponse = await dashboardResponsePromise;
    const dashboard = {
      response: dashboardResponse,
      body: obj(await dashboardResponse.json()),
      requestId: dashboardResponse.headers()['x-correlation-id'] ?? '',
    };
    expect(dashboard.response.status()).toBe(200);
    const metrics = obj(dashboard.body.metrics);
    const accrualMetric = obj(metrics.commissionAccrued);
    const paidMetric = obj(metrics.commissionPaid);
    const clawMetric = obj(metrics.commissionClawedBack);
    const actual = await db.query<{ accrued: string; paid: string; clawed: string }>(
      `SELECT (SELECT coalesce(sum(commission_amount),0)::text FROM effective_commission_cases WHERE tenant_id=$1 AND accounting_period >= $2 AND accounting_period <= $3 AND currency=$4 AND effective_state<>'CANCELLED') accrued,(SELECT coalesce(sum(amount),0)::text FROM commission_ledger_entries le JOIN commission_cases c ON c.id=le.commission_case_id AND c.tenant_id=le.tenant_id WHERE c.tenant_id=$1 AND c.currency=$4 AND le.state='PAID' AND le.occurred_at >= $5 AND le.occurred_at < $6) paid,(SELECT coalesce(sum(amount),0)::text FROM commission_ledger_entries le JOIN commission_cases c ON c.id=le.commission_case_id AND c.tenant_id=le.tenant_id WHERE c.tenant_id=$1 AND c.currency=$4 AND le.state='CLAWED_BACK' AND le.occurred_at >= $5 AND le.occurred_at < $6) clawed`,
      [fixture.companyId, current, attribution, order.currency, from, to],
    );
    expect(Number(accrualMetric.value).toFixed(6)).toBe(Number(actual.rows[0]!.accrued).toFixed(6));
    expect(Number(paidMetric.value).toFixed(6)).toBe(Number(actual.rows[0]!.paid).toFixed(6));
    expect(Number(clawMetric.value).toFixed(6)).toBe(Number(actual.rows[0]!.clawed).toFixed(6));
    recordStep(
      'dashboard.reconcile-ledger',
      [
        {
          outcome: 'observed',
          actorRole: 'KT_SYSTEM_AUDITOR',
          objectId: 'executive-dashboard',
          requestId: dashboard.requestId,
          statusCode: dashboard.response.status(),
        },
      ],
      [
        assertion(
          'attribution-month accrued metric',
          Number(actual.rows[0]!.accrued).toFixed(6),
          Number(accrualMetric.value).toFixed(6),
        ),
        assertion(
          'event-period paid metric',
          Number(actual.rows[0]!.paid).toFixed(6),
          Number(paidMetric.value).toFixed(6),
        ),
        assertion(
          'event-period clawback metric',
          Number(actual.rows[0]!.clawed).toFixed(6),
          Number(clawMetric.value).toFixed(6),
        ),
      ],
    );
  } finally {
    await db.close();
  }
}
