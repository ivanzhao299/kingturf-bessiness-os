import { createHash, randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import {
  signInAsRole,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from '../../journey-driver';
import { openJourneyOracleDatabase } from './local-database';
import { waitForReconciliationQuota } from './t4-cash';
import { createT6ControlOrders } from './t6-orders';

/* eslint-disable @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unnecessary-type-parameters */

type Fixture = Readonly<{
  companyId: string;
  riskAssigneeEmployeeId: string;
  collectionAssigneeEmployeeId: string;
  targetOrderNumber: string;
  t4FifoOrderNumber: string;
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
const errorCodeFromBody = (v: Json): string => {
  const code = obj(v.error).code;
  return typeof code === 'string' ? code : '';
};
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
async function call(
  page: JourneyRunContext['page'],
  method: string,
  path: string,
  body: Json = {},
  key = `mvp-t6-${randomUUID()}`,
  proof?: Readonly<{ generation: string; csrfToken: string }>,
) {
  const result = await page.evaluate(
    async ({ method, path, body, key, proof }) => {
      const response = await fetch(path, {
        method,
        credentials: 'include',
        headers: {
          'content-type': 'application/json',
          'x-kingturf-session-generation': proof?.generation ?? '',
          'x-kingturf-csrf': proof?.csrfToken ?? '',
          'Idempotency-Key': key,
        },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      });
      return {
        status: response.status,
        body: (await response.json().catch(() => ({}))) as unknown,
        requestId: response.headers.get('x-correlation-id') ?? '',
      };
    },
    { method, path, body, key, proof },
  );
  return {
    response: { status: () => result.status },
    body: obj(result.body),
    requestId: result.requestId,
  };
}
type UiField = Readonly<{ label: string; value: string; select?: boolean; locator?: string }>;
async function uiFormPost(
  page: JourneyRunContext['page'],
  route: string,
  pageTestId: string,
  opener: Readonly<{ testId?: string; label?: string }>,
  path: string,
  fields: readonly UiField[],
  submitLabel: string,
  afterOpen?: () => Promise<void>,
) {
  const currentUrl = new URL(page.url());
  if (currentUrl.hash !== `#/${route}`) await page.goto(`${currentUrl.origin}/#/${route}`);
  await page.getByTestId(pageTestId).waitFor();
  if (opener.testId) await page.getByTestId(opener.testId).click();
  else if (opener.label)
    await page.getByRole('button', { name: opener.label, exact: true }).click();
  else throw new Error('UI form opener is required');
  if (afterOpen) await afterOpen();
  for (const field of fields) {
    const control = field.locator
      ? page.locator(field.locator)
      : page.getByLabel(
          new RegExp(
            `^${field.label.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:\\s*必填)?$`,
            'u',
          ),
        );
    if (field.select) await control.selectOption(field.value);
    else await control.fill(field.value);
  }
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === path,
  );
  const submit = page.getByRole('button', { name: submitLabel, exact: true });
  const modal = page.locator('dialog.form-dialog[open]');
  const usesNativeDialog = (await modal.count()) > 0;
  await submit.click();
  const response = await responsePromise;
  if (response.ok() && usesNativeDialog) await expect(modal).toHaveCount(0);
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
      { label: '销售订单', value: orderId, select: true, locator: 'select[name="salesOrderId"]' },
      {
        label: '单据类型',
        value: documentType,
        select: true,
        locator: 'select[name="documentType"]',
      },
      { label: '应收单据编号', value: documentNumber, locator: 'input[name="documentNumber"]' },
      { label: '单据金额', value: amount, locator: 'input[name="amount"]' },
      { label: '到期日', value: dueAt, locator: 'input[name="dueAt"]' },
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
      { label: '客户', value: customerId, select: true, locator: 'select[name="customerId"]' },
      { label: '银行流水号', value: bankReference, locator: 'input[name="bankReference"]' },
      { label: '到账金额', value: amount, locator: 'input[name="amount"]' },
      { label: '币种', value: currency, select: true, locator: 'select[name="currency"]' },
      { label: '到账日期', value: receivedAt.slice(0, 10), locator: 'input[name="receivedAt"]' },
      { label: '付款方户名', value: 'MVP 合成付款方', locator: 'input[name="payer"]' },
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
  await page.getByRole('button', { name: '关闭详情', exact: true }).click();
  return {
    response,
    body: obj(await response.json().catch(() => ({}))),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}
async function uiOpenPeriod(page: JourneyRunContext['page'], period: string) {
  const result = await uiFormPost(
    page,
    'commissions',
    'kt-commission-page',
    { testId: 'kt-commission-period-open' },
    `/api/v1/commission-periods/${period}/open`,
    [{ label: '会计期间（YYYY-MM）', value: period, locator: 'dialog[open] input[name="period"]' }],
    '开启期间',
  );
  if (result.response.ok())
    await expect(page.getByTestId(`kt-commission-period-close-${period}`)).toBeVisible();
  return result;
}
async function uiClosePeriod(page: JourneyRunContext['page'], period: string) {
  const currentUrl = new URL(page.url());
  if (currentUrl.hash !== '#/commissions') await page.goto(`${currentUrl.origin}/#/commissions`);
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
  if (response.ok()) await expect(periodCard).toContainText('已关期');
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
  beneficiarySearch: string,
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
      {
        label: '销售订单',
        value: salesOrderId,
        select: true,
        locator: 'select[name="salesOrderId"]',
      },
      {
        label: '佣金受益人',
        value: beneficiaryId,
        select: true,
        locator: 'select[name="beneficiaryEmployeeId"]',
      },
      {
        label: '已发布政策版本',
        value: policyId,
        select: true,
        locator: 'select[name="policyVersionId"]',
      },
      {
        label: '归属会计期间',
        value: period,
        select: true,
        locator: 'select[name="accountingPeriod"]',
      },
    ],
    '执行计提',
    () => uiChooseCommissionBeneficiary(page, beneficiaryId, beneficiarySearch),
  );
}
async function uiChooseCommissionBeneficiary(
  page: JourneyRunContext['page'],
  beneficiaryId: string,
  search: string,
): Promise<void> {
  await page.getByTestId('kt-commission-beneficiary-search').fill(search);
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/v1/commission-beneficiary-options' &&
      new URL(response.url()).searchParams.get('query') === search,
  );
  await page.getByTestId('kt-commission-beneficiary-search-submit').click();
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  const payload = obj(await response.json());
  const items = Array.isArray(payload.items) ? payload.items.map(obj) : [];
  expect(
    items.some((item) => item.id === beneficiaryId),
    'searched beneficiary options must contain the T1 order owner',
  ).toBe(true);
  await page.getByTestId(`kt-commission-beneficiary-select-${beneficiaryId}`).click();
}
async function uiCommissionAction(
  page: JourneyRunContext['page'],
  orderNumber: string,
  commissionId: string,
  action: 'release' | 'pay' | 'clawback',
  reason: string,
  externalReference = '',
) {
  const currentUrl = new URL(page.url());
  if (currentUrl.hash !== '#/commissions') await page.goto(`${currentUrl.origin}/#/commissions`);
  await page.getByTestId('kt-commission-page').waitFor();
  const card = page.getByTestId('kt-commission-card').filter({ hasText: orderNumber });
  await expect(card).toBeVisible();
  await card.getByTestId(`kt-commission-${action}`).click();
  const form = page.locator('dialog.form-dialog[open]');
  await form.locator('textarea[name="reason"]').fill(reason);
  if (externalReference)
    await form.locator('input[name="externalReference"]').fill(externalReference);
  if (action === 'clawback')
    await form
      .getByRole('checkbox', { name: '我已核对当前单据、操作理由及其对后续流程的影响' })
      .check();
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === `/api/v1/commissions/${commissionId}/${action}`,
  );
  await form
    .getByRole('button', {
      name: action === 'clawback' ? '确认追回佣金' : '确认追加台账',
      exact: true,
    })
    .click();
  const response = await responsePromise;
  if (response.ok()) {
    const status = { release: '已释放', pay: '已支付', clawback: '已追回' } as const;
    await expect(form).toHaveCount(0);
    await expect(card.locator('.ctr-state')).toHaveText(status[action]);
  }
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
  beneficiarySearch: string,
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
      {
        label: '销售订单',
        value: salesOrderId,
        select: true,
        locator: 'select[name="salesOrderId"]',
      },
      {
        label: '佣金受益人',
        value: beneficiaryId,
        select: true,
        locator: 'select[name="beneficiaryEmployeeId"]',
      },
      {
        label: '已发布政策版本',
        value: policyId,
        select: true,
        locator: 'select[name="policyVersionId"]',
      },
      {
        label: '原归属期间',
        value: attributionPeriod,
        select: true,
        locator: 'select[name="attributionPeriod"]',
      },
      {
        label: '补计过账期间',
        value: postingPeriod,
        select: true,
        locator: 'select[name="postingPeriod"]',
      },
      { label: '申请原因', value: reason, locator: 'input[name="reason"]' },
    ],
    '提交补计申请',
    () => uiChooseCommissionBeneficiary(page, beneficiaryId, beneficiarySearch),
  );
}
async function uiApproveSupplement(page: JourneyRunContext['page'], supplementId: string) {
  const currentUrl = new URL(page.url());
  if (currentUrl.hash !== '#/commissions') await page.goto(`${currentUrl.origin}/#/commissions`);
  await page.getByTestId('kt-commission-page').waitFor();
  const row = page.getByTestId(`kt-commission-supplement-${supplementId}`);
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === `/api/v1/commission-supplements/${supplementId}/approve`,
  );
  await row.getByRole('button', { name: '批准并补计', exact: true }).click();
  const response = await responsePromise;
  if (response.ok()) await expect(row).toContainText('POSTED');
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
  const employees = JSON.parse(process.env.MVP_JOURNEY_ACTOR_EMPLOYEES ?? '{}') as Record<
    string,
    string
  >;
  const employeeId = uuid(employees[role], 'authenticated T6 actor');
  const r = await db.query<{ id: string }>(
    `SELECT a.id FROM audit_events a JOIN employees e ON a.actor_id=e.id
       AND a.organization_id=e.company_id
     WHERE a.action=$1 AND a.target_id=$2 AND a.correlation_id=$3 AND a.actor_id=$4 AND a.outcome='SUCCESS'`,
    [action, target, requestId, employeeId],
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
  actualCode: string,
): EvidenceObservation {
  expect(status).toBeGreaterThanOrEqual(400);
  expect(status).toBeLessThan(500);
  expect(actualCode).toBe('conflict');
  return {
    outcome: 'rejected',
    actorRole: role,
    objectId: target,
    requestId,
    statusCode: status,
    errorCode: actualCode.toUpperCase(),
  };
}
async function logout(page: JourneyRunContext['page']) {
  const profile = page.locator('summary.profile-chip');
  if (await profile.count()) {
    await profile.click();
    const b = page.getByRole('button', { name: '退出登录', exact: true });
    if (await b.count()) {
      await b.click();
      await page.getByPlaceholder('账号').waitFor({ state: 'visible' });
    }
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
  const suffix = `${run}-${viewport.id}`.toUpperCase();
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
        credit_limit_id: string;
        credit_valid_until: string;
      }>(
        `SELECT o.id,o.total::text,o.customer_id,o.currency,op.owner_id,
                to_char(o.created_at AT TIME ZONE 'UTC','YYYY-MM') AS created_month,
                credit.credit_limit_id,credit.valid_until::text AS credit_valid_until
           FROM sales_orders o
           JOIN opportunities op ON op.tenant_id=o.tenant_id AND op.id=o.opportunity_id
           JOIN credit_decisions credit ON credit.tenant_id=o.tenant_id AND credit.id=o.credit_decision_id
          WHERE o.tenant_id=$1 AND o.order_number=$2`,
        [fixture.companyId, fixture.targetOrderNumber],
      )
    ).rows[0];
    expect(source, 'T6 requires the T1 order').toBeTruthy();
    const beneficiary = source!.owner_id;
    const beneficiaryDirectory = (
      await db.query<{ employee_number: string }>(
        `SELECT employee_number FROM employees WHERE company_id=$1 AND id=$2
           AND active AND deleted_at IS NULL`,
        [fixture.companyId, beneficiary],
      )
    ).rows[0];
    expect(beneficiaryDirectory?.employee_number, 'T1 owner employee number').toBeTruthy();
    const beneficiarySearch = beneficiaryDirectory!.employee_number;
    expect(source!.created_month).toMatch(/^\d{4}-\d{2}$/u);
    await signInAsRole(page, 'KT_COMMISSION_POLICY_ADMIN');
    const policy = await uiCreateCommissionPolicy(
      page,
      `T6-${suffix}`,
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
          'published_policy_release_threshold_bps',
          5000,
          (
            await db.query<{ release_collection_basis_points: number }>(
              `SELECT release_collection_basis_points FROM commission_policy_versions WHERE id=$1`,
              [policyId],
            )
          ).rows[0]!.release_collection_basis_points,
        ),
        assertion(
          'attribution_month_is_closed',
          'CLOSED',
          (
            await db.query<{ state: string }>(
              `SELECT state FROM commission_accounting_periods WHERE tenant_id=$1 AND period=$2`,
              [fixture.companyId, attribution],
            )
          ).rows[0]!.state,
        ),
        assertion(
          'supplement_posting_month_is_open',
          'OPEN',
          (
            await db.query<{ state: string }>(
              `SELECT state FROM commission_accounting_periods WHERE tenant_id=$1 AND period=$2`,
              [fixture.companyId, posting],
            )
          ).rows[0]!.state,
        ),
        assertion(
          'order_accrual_month_stays_open',
          'OPEN',
          (
            await db.query<{ state: string }>(
              `SELECT state FROM commission_accounting_periods WHERE tenant_id=$1 AND period=$2`,
              [fixture.companyId, current],
            )
          ).rows[0]!.state,
        ),
        assertion(
          'source_order_retains_creation_month_for_traceability',
          current,
          (
            await db.query<{ created_month: string }>(
              `SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM') AS created_month FROM sales_orders WHERE tenant_id=$1 AND id=$2`,
              [fixture.companyId, source!.id],
            )
          ).rows[0]!.created_month,
        ),
        assertion(
          'attribution_period_next_year',
          `${String(Number(current.slice(0, 4)) + 1)}-01`,
          attribution,
        ),
        assertion(
          'cross_year_posting_period_follows_attribution_period',
          true,
          posting > attribution,
        ),
      ],
    );
    await logout(page);

    const priorUnpaid = await db.query<{ amount: string; t4_order_exists: boolean }>(
      `SELECT coalesce(sum(b.remaining_amount),0)::text AS amount,
              EXISTS(
                SELECT 1 FROM sales_orders o WHERE o.tenant_id=$1 AND o.customer_id=$2
                     AND o.currency=$3 AND o.order_number=$4
              ) AS t4_order_exists
         FROM ar_open_item_balances b
         JOIN ar_documents d ON d.id=b.ar_document_id AND d.tenant_id=b.tenant_id
        WHERE b.tenant_id=$1 AND b.customer_id=$2 AND b.currency=$3 AND d.document_type='INVOICE'`,
      [fixture.companyId, source!.customer_id, source!.currency, fixture.t4FifoOrderNumber],
    );
    expect(Number(priorUnpaid.rows[0]!.amount), 'T4 must settle the prior FIFO candidates').toBe(0);
    expect(source!.currency).toBe('CNY');
    const controls = await createT6ControlOrders(
      journey,
      {
        companyId: fixture.companyId,
        customerId: source!.customer_id,
        creditLimitId: source!.credit_limit_id,
        creditValidUntil: new Date(source!.credit_valid_until).toISOString(),
      },
      suffix,
    );
    const arOrder = controls.receivable;
    const financeOrders = await db.query<{
      id: string;
      total: string;
      customer_id: string;
      currency: string;
      created_month: string;
      invoice_count: number;
    }>(
      `SELECT o.id,o.total::text,o.customer_id,o.currency,
              to_char(o.created_at AT TIME ZONE 'UTC','YYYY-MM') AS created_month,
              (SELECT count(*)::int FROM ar_documents d WHERE d.tenant_id=o.tenant_id AND d.sales_order_id=o.id) AS invoice_count
         FROM sales_orders o WHERE o.tenant_id=$1 AND o.id=ANY($2::uuid[])`,
      [fixture.companyId, [arOrder.id, controls.commission.id]],
    );
    expect(financeOrders.rows).toHaveLength(2);
    const order = financeOrders.rows.find((row) => row.id === controls.commission.id);
    if (!order) throw new Error('T6 commission control order is missing');
    recordStep(
      'ar.prepare-control-orders',
      await Promise.all(
        [arOrder, controls.commission].map((control) =>
          commit(
            db,
            'sales-order.released',
            control.id,
            control.requestId,
            'KT_ORDER_OPERATOR',
            control.status,
          ),
        ),
      ),
      [
        assertion('prior_invoices_settled_before_controls', 0, Number(priorUnpaid.rows[0]!.amount)),
        assertion(
          't4_fifo_control_has_same_customer_currency',
          true,
          priorUnpaid.rows[0]!.t4_order_exists,
        ),
        assertion(
          'control_orders_share_t1_customer_currency',
          true,
          financeOrders.rows.every(
            (row) => row.customer_id === source!.customer_id && row.currency === source!.currency,
          ),
        ),
        assertion(
          'control_orders_are_distinct_from_t1',
          true,
          financeOrders.rows.every((row) => row.id !== source!.id),
        ),
        assertion(
          'two_unbilled_orders_of_100',
          true,
          financeOrders.rows.every((row) => Number(row.total) === 100 && row.invoice_count === 0),
        ),
      ],
    );

    // A real overdue invoice 100 and payment 40 form the control balance for AR/risk assertions.
    await signInAsRole(page, 'KT_AR_ACCOUNTANT');
    const overdueInvoice = await uiPostAr(
      page,
      arOrder.id,
      `T6-AR100-${suffix}`,
      'INVOICE',
      '100',
      new Date(Date.now() - 31 * 86400000).toISOString().slice(0, 10),
    );
    expect(overdueInvoice.response.status()).toBe(201);
    const overdueItemId = uuid(overdueInvoice.body.id, 'T6 overdue item');
    const overdueDocId = uuid(overdueInvoice.body.arDocumentId, 'T6 overdue invoice');
    await logout(page);
    await signInAsRole(page, 'KT_CASHIER');
    const arPaymentReference = `T6-AR40-${suffix}`;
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
    const reconciler = await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    await waitForReconciliationQuota(db, fixture.companyId, reconciler.employeeId);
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
          'overdue_invoice_original',
          '100.000000',
          (
            await db.query<{ amount: string }>(
              `SELECT original_amount::text amount FROM ar_open_items WHERE id=$1`,
              [overdueItemId],
            )
          ).rows[0]!.amount,
        ),
        assertion(
          'overdue_invoice_remaining_after_payment',
          '60.000000',
          (
            await db.query<{ amount: string }>(
              `SELECT remaining_amount::text amount FROM ar_open_item_balances WHERE id=$1`,
              [overdueItemId],
            )
          ).rows[0]!.amount,
        ),
        assertion(
          'cash_allocated',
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
      arOrder.id,
      `T6-CN-${suffix}`,
      'CREDIT_NOTE',
      '30',
      new Date(Date.now() + 86400000).toISOString().slice(0, 10),
    );
    expect(credit.response.status()).toBe(201);
    const creditOpen = uuid(credit.body.id, 'credit-note open item');
    const creditDoc = uuid(credit.body.arDocumentId, 'credit-note document');
    const postedCredit = await db.query<{
      amount: string;
      item_amount: string;
      document_type: string;
      sales_order_id: string;
      customer_id: string;
      currency: string;
    }>(
      `SELECT d.amount::text,i.original_amount::text AS item_amount,d.document_type,
              d.sales_order_id,d.customer_id,d.currency
         FROM ar_documents d
         JOIN ar_open_items i ON i.tenant_id=d.tenant_id AND i.ar_document_id=d.id
        WHERE d.tenant_id=$1 AND d.id=$2 AND i.id=$3`,
      [fixture.companyId, creditDoc, creditOpen],
    );
    expect(postedCredit.rows).toEqual([
      {
        amount: '30.000000',
        item_amount: '30.000000',
        document_type: 'CREDIT_NOTE',
        sales_order_id: arOrder.id,
        customer_id: source!.customer_id,
        currency: source!.currency,
      },
    ]);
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
        assertion('credit_note_amount', '30.000000', postedCredit.rows[0]?.amount ?? ''),
        assertion(
          'unapplied_credit_note_remains_separate',
          0,
          (
            await db.query<{ count: number }>(
              `SELECT count(*)::int count FROM allocation_entries WHERE tenant_id=$1 AND ar_open_item_id=$2`,
              [fixture.companyId, creditOpen],
            )
          ).rows[0]!.count,
        ),
        assertion(
          'overdue_invoice_balance_remains_60',
          '60.000000',
          (
            await db.query<{ remaining_amount: string }>(
              `SELECT remaining_amount::text FROM ar_open_item_balances WHERE id=$1`,
              [overdueItemId],
            )
          ).rows[0]!.remaining_amount,
        ),
        assertion(
          'invoice_net_of_unapplied_credit_is_30',
          '30.000000',
          (
            await db.query<{ net: string }>(
              `SELECT (sum(CASE WHEN d.document_type='INVOICE' THEN b.remaining_amount ELSE -b.remaining_amount END))::text AS net FROM ar_open_item_balances b JOIN ar_documents d ON d.tenant_id=b.tenant_id AND d.id=b.ar_document_id WHERE b.tenant_id=$1 AND b.customer_id=$2 AND d.sales_order_id=$3`,
              [fixture.companyId, source!.customer_id, arOrder.id],
            )
          ).rows[0]!.net,
        ),
      ],
    );
    await logout(page);
    const collectionProbeActor = await signInAsRole(page, 'KT_COLLECTION_SPECIALIST');
    const collectionKey = `MVP-T6-${suffix}-CREDIT-COLLECTION`;
    const blockedCollection = await call(
      page,
      'POST',
      '/api/v1/collection-cases',
      {
        caseNumber: `T6-COL-${suffix}`,
        arOpenItemId: creditOpen,
        assignedTo: fixture.collectionAssigneeEmployeeId,
        priority: 'MEDIUM',
        reason: '验证贷项不得发起催收',
        idempotencyKey: collectionKey,
      },
      collectionKey,
      collectionProbeActor,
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
          errorCodeFromBody(blockedCollection.body),
        ),
      ],
      [
        assertion(
          'credit_note_has_no_collection_case',
          0,
          (
            await db.query<{ count: number }>(
              `SELECT count(*)::int count FROM collection_cases WHERE tenant_id=$1 AND ar_open_item_id=$2`,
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
    const riskActor = await signInAsRole(page, 'KT_RISK_MANAGER');
    expect(riskActor.employeeId).toBe(fixture.riskAssigneeEmployeeId);
    const nextBusinessDay = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const risk = await uiFormPost(
      page,
      'business-risks',
      'kt-risk-page',
      { testId: 'kt-risk-evaluate' },
      '/api/v1/risk-evaluations',
      [
        {
          label: '销售订单',
          value: arOrder.id,
          select: true,
          locator: 'select[name="salesOrderId"]',
        },
        {
          label: '已发布政策',
          value: riskPolicy.id,
          select: true,
          locator: 'select[name="policyVersionId"]',
        },
        {
          label: '责任人',
          value: riskActor.employeeId,
          select: true,
          locator: 'select[name="assigneeEmployeeId"]',
        },
        { label: '评价有效至', value: nextBusinessDay, locator: 'input[name="validUntil"]' },
        { label: '任务到期日', value: nextBusinessDay, locator: 'input[name="dueAt"]' },
      ],
      '计算风险',
      async () => {
        const lookup = page.locator('dialog[open]');
        await lookup.locator('input[name="query"]').fill(arOrder.orderNumber);
        const query = page.waitForResponse((response) => {
          const url = new URL(response.url());
          return (
            response.request().method() === 'GET' &&
            url.pathname === '/api/v1/risk-evaluation-order-options' &&
            url.searchParams.get('query') === arOrder.orderNumber
          );
        });
        await lookup.getByRole('button', { name: '查找订单', exact: true }).click();
        const response = await query;
        expect(response.status()).toBe(200);
        expect(obj(await response.json()).items).toContainEqual({
          id: arOrder.id,
          orderNumber: arOrder.orderNumber,
        });
        await page.getByRole('heading', { name: '运行订单风险评价', exact: true }).waitFor();
      },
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
          'risk_evaluation_binds_overdue_control_order',
          arOrder.id,
          (
            await db.query<{ sales_order_id: string }>(
              `SELECT sales_order_id FROM risk_evaluations WHERE id=$1`,
              [riskId],
            )
          ).rows[0]!.sales_order_id,
        ),
        assertion(
          'credit_balance_retained',
          '30.000000',
          (
            await db.query<{ remaining_amount: string }>(
              `SELECT remaining_amount::text FROM ar_open_item_balances WHERE tenant_id=$1 AND id=$2`,
              [fixture.companyId, creditOpen],
            )
          ).rows[0]!.remaining_amount,
        ),
      ],
    );
    await logout(page);

    // Clear the overdue FIFO candidate only after risk and collection checks, isolating T6's separate commission order.
    await signInAsRole(page, 'KT_CASHIER');
    const clearPaymentReference = `T6-AR60-${suffix}`;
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
          'oldest_overdue_invoice_cleared',
          '0.000000',
          (
            await db.query<{ remaining_amount: string }>(
              `SELECT remaining_amount::text FROM ar_open_item_balances WHERE id=$1`,
              [overdueItemId],
            )
          ).rows[0]!.remaining_amount,
        ),
        assertion(
          'credit_note_still_unapplied',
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
      `T6-49-${suffix}`,
      'INVOICE',
      addTo49.toFixed(6),
      new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
    );
    expect(invoice49.response.status()).toBe(201);
    const item49 = uuid(invoice49.body.id, '49 percent open item');
    const doc49 = uuid(invoice49.body.arDocumentId, '49 percent invoice');
    await logout(page);
    await signInAsRole(page, 'KT_CASHIER');
    const pay49Reference = `T6-49-${suffix}`;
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
          'collected_ratio_basis_points',
          4900,
          (
            await db.query<{ bps: number }>(
              `SELECT trunc(sum(a.amount)/$2*10000)::int bps FROM allocation_entries a JOIN ar_open_items oi ON oi.tenant_id=a.tenant_id AND oi.id=a.ar_open_item_id JOIN ar_documents d ON d.tenant_id=oi.tenant_id AND d.id=oi.ar_document_id WHERE a.tenant_id=$1 AND d.sales_order_id=$3`,
              [fixture.companyId, order.total, order.id],
            )
          ).rows[0]!.bps,
        ),
        assertion(
          'invoice_49_exact_amount',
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
    const accrue49 = await uiAccrueCommission(
      page,
      order.id,
      beneficiary,
      beneficiarySearch,
      policyId,
      current,
    );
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
          'commission_case_frozen_below_threshold',
          'FROZEN',
          String(accrue49.body.effectiveState),
        ),
        assertion('commission_order_created_month', current, order.created_month),
        assertion(
          'commission_case_links_order_policy_and_beneficiary',
          1,
          (
            await db.query<{ count: number }>(
              `SELECT count(*)::int count FROM commission_cases WHERE tenant_id=$1 AND id=$2 AND sales_order_id=$3 AND policy_version_id=$4 AND beneficiary_employee_id=$5`,
              [fixture.companyId, commissionId, order.id, policyId, beneficiary],
            )
          ).rows[0]!.count,
        ),
        assertion(
          'commission_accounting_period_matches_current_month',
          current,
          (
            await db.query<{ accounting_period: string }>(
              `SELECT accounting_period FROM commission_cases WHERE tenant_id=$1 AND id=$2 AND sales_order_id=$3`,
              [fixture.companyId, commissionId, order.id],
            )
          ).rows[0]!.accounting_period,
        ),
        assertion(
          'commission_amount_matches_persisted_detail',
          String(accrue49.body.commissionAmount),
          (
            await db.query<{ commission_amount: string }>(
              `SELECT commission_amount::text FROM commission_cases WHERE tenant_id=$1 AND id=$2`,
              [fixture.companyId, commissionId],
            )
          ).rows[0]!.commission_amount,
        ),
        assertion(
          'collection_threshold_bps',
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
    await logout(page);
    const releaseProbeActor = await signInAsRole(page, 'KT_COMMISSION_ACCOUNTANT');
    const blockedRelease = await call(
      page,
      'POST',
      `/api/v1/commissions/${commissionId}/release`,
      { reason: '低于已发布佣金回款门槛' },
      `MVP-T6-${suffix}-RELEASE49`,
      releaseProbeActor,
    );
    expect(blockedRelease.response.status()).toBe(409);
    const rejectedReleaseWrites = (
      await db.query<{ ledger: number; audit: number }>(
        `SELECT
           (SELECT count(*)::int FROM commission_ledger_entries WHERE tenant_id=$1 AND commission_case_id=$2 AND correlation_id=$3) ledger,
           (SELECT count(*)::int FROM audit_events WHERE organization_id=$1 AND target_id=$2 AND correlation_id=$3 AND outcome='SUCCESS') audit`,
        [fixture.companyId, commissionId, blockedRelease.requestId],
      )
    ).rows[0]!;
    recordStep(
      'commission.reject-below-threshold',
      [
        reject(
          'KT_COMMISSION_ACCOUNTANT',
          commissionId,
          blockedRelease.requestId,
          blockedRelease.response.status(),
          errorCodeFromBody(blockedRelease.body),
        ),
      ],
      [
        assertion(
          'commission_remains_frozen',
          'FROZEN',
          (
            await db.query<{ state: string }>(
              `SELECT effective_state state FROM effective_commission_cases WHERE id=$1`,
              [commissionId],
            )
          ).rows[0]!.state,
        ),
        assertion('rejected_release_leaves_no_ledger_entry', 0, rejectedReleaseWrites.ledger),
        assertion('rejected_release_leaves_no_success_receipt', 0, rejectedReleaseWrites.audit),
      ],
    );
    await logout(page);
    const topup = base * 0.01;
    await signInAsRole(page, 'KT_AR_ACCOUNTANT');
    const invoice50 = await uiPostAr(
      page,
      order.id,
      `T6-50-${suffix}`,
      'INVOICE',
      topup.toFixed(6),
      new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
    );
    expect(invoice50.response.status()).toBe(201);
    const item50 = uuid(invoice50.body.id, '50 percent open item');
    const doc50 = uuid(invoice50.body.arDocumentId, '50 percent invoice');
    await logout(page);
    await signInAsRole(page, 'KT_CASHIER');
    const pay50Reference = `T6-50-${suffix}`;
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
          'threshold_50_percent_exact',
          5000,
          (
            await db.query<{ bps: number }>(
              `SELECT trunc(sum(a.amount)/$2*10000)::int bps FROM allocation_entries a JOIN ar_open_items oi ON oi.tenant_id=a.tenant_id AND oi.id=a.ar_open_item_id JOIN ar_documents d ON d.tenant_id=oi.tenant_id AND d.id=oi.ar_document_id WHERE a.tenant_id=$1 AND d.sales_order_id=$3`,
              [fixture.companyId, order.total, order.id],
            )
          ).rows[0]!.bps,
        ),
        assertion(
          'top_up_reconciliation_applies_to_exact_invoice',
          topup.toFixed(6),
          (
            await db.query<{ amount: string }>(
              `SELECT coalesce(sum(a.amount),0)::text amount
                 FROM allocation_entries a
                 JOIN ar_open_items oi ON oi.tenant_id=a.tenant_id AND oi.id=a.ar_open_item_id
                WHERE a.tenant_id=$1 AND a.reconciliation_run_id=$2 AND a.bank_payment_id=$3
                  AND oi.id=$4 AND oi.ar_document_id=$5 AND a.currency=$6`,
              [fixture.companyId, rr50Id, pay50Id, item50, doc50, order.currency],
            )
          ).rows[0]!.amount,
        ),
        assertion(
          'commission_beneficiary_unchanged',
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
      controls.commission.orderNumber,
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
          'commission_released_at_exact_threshold',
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
      controls.commission.orderNumber,
      commissionId,
      'pay',
      '合成工资支付凭证',
      `T6-PAY-${suffix}`,
    );
    expect(paid.response.status()).toBe(201);
    const paidLedger = await db.query<{
      amount: string;
      external_reference: string | null;
      event_month: string;
    }>(
      `SELECT amount::text,external_reference,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM') AS event_month FROM commission_ledger_entries WHERE tenant_id=$1 AND commission_case_id=$2 AND correlation_id=$3 AND state='PAID'`,
      [fixture.companyId, commissionId, paid.requestId],
    );
    expect(paidLedger.rows).toHaveLength(1);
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
          'payment_has_external_reference',
          `T6-PAY-${suffix}`,
          String(paid.body.externalReference),
        ),
        assertion(
          'case_paid',
          'PAID',
          (
            await db.query<{ state: string }>(
              `SELECT effective_state state FROM effective_commission_cases WHERE id=$1`,
              [commissionId],
            )
          ).rows[0]!.state,
        ),
        assertion(
          'payment_ledger_amount_matches_response',
          String(paid.body.amount),
          paidLedger.rows[0]!.amount,
        ),
        assertion(
          'payment_ledger_external_reference_matches_response',
          String(paid.body.externalReference),
          paidLedger.rows[0]!.external_reference ?? '',
        ),
        assertion('payment_event_month_is_actual_month', current, paidLedger.rows[0]!.event_month),
      ],
    );
    await logout(page);
    const closedAccrualActor = await signInAsRole(page, 'KT_COMMISSION_ACCOUNTANT');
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
      `MVP-T6-${suffix}-CLOSED-ACCRUE`,
      closedAccrualActor,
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
          errorCodeFromBody(closedAccrual.body),
        ),
      ],
      [
        assertion(
          'closed_attribution_period_remains_closed',
          'CLOSED',
          (
            await db.query<{ state: string }>(
              `SELECT state FROM commission_accounting_periods WHERE tenant_id=$1 AND period=$2`,
              [fixture.companyId, attribution],
            )
          ).rows[0]!.state,
        ),
        assertion(
          'rejected_closed_period_accrual_leaves_no_commission_case',
          0,
          (
            await db.query<{ count: number }>(
              `SELECT count(*)::int count FROM commission_cases WHERE tenant_id=$1 AND sales_order_id=$2 AND beneficiary_employee_id=$3 AND policy_version_id=$4`,
              [fixture.companyId, source!.id, beneficiary, policyId],
            )
          ).rows[0]!.count,
        ),
      ],
    );
    const supplement = await uiRequestSupplement(
      page,
      source!.id,
      beneficiary,
      beneficiarySearch,
      policyId,
      attribution,
      posting,
      '上期关闭后发现需补记佣金，保留原归属月',
    );
    expect(supplement.response.status()).toBe(201);
    const supplementId = uuid(supplement.body.id, 'commission supplement');
    const supplementSource = await db.query<{ sales_order_id: string; order_month: string }>(
      `SELECT sa.sales_order_id,to_char(o.created_at AT TIME ZONE 'UTC','YYYY-MM') AS order_month FROM commission_supplement_adjustments sa JOIN sales_orders o ON o.tenant_id=sa.tenant_id AND o.id=sa.sales_order_id WHERE sa.tenant_id=$1 AND sa.id=$2`,
      [fixture.companyId, supplementId],
    );
    expect(supplementSource.rows).toHaveLength(1);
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
          'supplement_keeps_original_attribution_period',
          attribution,
          (
            await db.query<{ attribution_period: string }>(
              `SELECT attribution_period FROM commission_supplement_adjustments WHERE tenant_id=$1 AND id=$2`,
              [fixture.companyId, supplementId],
            )
          ).rows[0]!.attribution_period,
        ),
        assertion(
          'supplement_names_later_posting_period',
          posting,
          (
            await db.query<{ posting_period: string }>(
              `SELECT posting_period FROM commission_supplement_adjustments WHERE tenant_id=$1 AND id=$2`,
              [fixture.companyId, supplementId],
            )
          ).rows[0]!.posting_period,
        ),
        assertion(
          'supplement_request_remains_pending_before_review',
          'PENDING',
          (
            await db.query<{ state: string }>(
              `SELECT state FROM commission_supplement_adjustments WHERE tenant_id=$1 AND id=$2`,
              [fixture.companyId, supplementId],
            )
          ).rows[0]!.state,
        ),
        assertion(
          'supplement_preserves_source_order_identity',
          source!.id,
          supplementSource.rows[0]!.sales_order_id,
        ),
        assertion(
          'supplement_source_order_creation_month',
          source!.created_month,
          supplementSource.rows[0]!.order_month,
        ),
      ],
    );
    await logout(page);
    await signInAsRole(page, 'KT_COMMISSION_PAYROLL_APPROVER');
    const posted = await uiApproveSupplement(page, supplementId);
    expect(posted.response.status()).toBe(201);
    const supplementCase = uuid(posted.body.id, 'supplement accrued commission');
    const postedSupplement = await db.query<{
      commission_amount: string;
      accounting_period: string;
      posting_period: string;
      ledger_amount: string;
      event_month: string;
    }>(
      `SELECT c.commission_amount::text,c.accounting_period,c.posting_period,le.amount::text AS ledger_amount,to_char(le.occurred_at AT TIME ZONE 'UTC','YYYY-MM') AS event_month FROM commission_cases c JOIN commission_ledger_entries le ON le.tenant_id=c.tenant_id AND le.commission_case_id=c.id AND le.correlation_id=$3 AND le.state='ACCRUED' WHERE c.tenant_id=$1 AND c.id=$2`,
      [fixture.companyId, supplementCase, posted.requestId],
    );
    expect(postedSupplement.rows).toHaveLength(1);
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
          'attribution_month_preserved',
          attribution,
          (
            await db.query<{ accounting_period: string }>(
              `SELECT accounting_period FROM commission_cases WHERE id=$1`,
              [supplementCase],
            )
          ).rows[0]!.accounting_period,
        ),
        assertion(
          'posting_month_is_open',
          posting,
          (
            await db.query<{ posting_period: string }>(
              `SELECT posting_period FROM commission_cases WHERE id=$1`,
              [supplementCase],
            )
          ).rows[0]!.posting_period,
        ),
        assertion(
          'supplement_is_posted',
          'POSTED',
          (
            await db.query<{ state: string }>(
              `SELECT state FROM commission_supplement_adjustments WHERE id=$1`,
              [supplementId],
            )
          ).rows[0]!.state,
        ),
        assertion(
          'approver_is_a_different_employee_from_requester',
          true,
          (
            await db.query<{ independent: boolean }>(
              `SELECT request_actor_id<>approved_by AS independent FROM commission_supplement_adjustments WHERE tenant_id=$1 AND id=$2`,
              [fixture.companyId, supplementId],
            )
          ).rows[0]!.independent,
        ),
        assertion(
          'supplement_case_amount_matches_response',
          String(posted.body.commissionAmount),
          postedSupplement.rows[0]!.commission_amount,
        ),
        assertion(
          'supplement_ledger_amount_matches_case_detail',
          postedSupplement.rows[0]!.commission_amount,
          postedSupplement.rows[0]!.ledger_amount,
        ),
        assertion(
          'supplement_accrual_event_month_is_actual_month',
          current,
          postedSupplement.rows[0]!.event_month,
        ),
      ],
    );
    await logout(page);
    await signInAsRole(page, 'KT_COMMISSION_ACCOUNTANT');
    const claw = await uiCommissionAction(
      page,
      controls.commission.orderNumber,
      commissionId,
      'clawback',
      '本期按原支付分录全额追回',
      `T6-CLAW-${suffix}`,
    );
    expect(claw.response.status()).toBe(201);
    const clawLedger = await db.query<{
      amount: string;
      external_reference: string | null;
      event_month: string;
    }>(
      `SELECT amount::text,external_reference,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM') AS event_month FROM commission_ledger_entries WHERE tenant_id=$1 AND commission_case_id=$2 AND correlation_id=$3 AND state='CLAWED_BACK'`,
      [fixture.companyId, commissionId, claw.requestId],
    );
    expect(clawLedger.rows).toHaveLength(1);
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
          'clawback_external_evidence',
          `T6-CLAW-${suffix}`,
          String(claw.body.externalReference),
        ),
        assertion(
          'paid_amount_reversed_by_equal_amount',
          String(paid.body.amount),
          String(claw.body.amount),
        ),
        assertion(
          'clawback_ledger_amount_matches_response',
          String(claw.body.amount),
          clawLedger.rows[0]!.amount,
        ),
        assertion(
          'clawback_ledger_external_reference_matches_response',
          String(claw.body.externalReference),
          clawLedger.rows[0]!.external_reference ?? '',
        ),
        assertion('clawback_event_month_is_actual_month', current, clawLedger.rows[0]!.event_month),
      ],
    );
    await logout(page);
    const executive = await signInAsRole(page, 'KT_EXECUTIVE_VIEWER');
    const dashboardScope = await db.query<{ company_id: string }>(
      'SELECT company_id FROM employees WHERE id=$1 AND company_id=$2',
      [executive.employeeId, fixture.companyId],
    );
    expect(dashboardScope.rows).toEqual([{ company_id: fixture.companyId }]);
    const dashboardCompanyId = uuid(dashboardScope.rows[0]?.company_id, 'dashboard company');
    const from = `${current}-01T00:00:00.000Z`,
      to = `${dashboardTo}-01T00:00:00.000Z`;
    const throughDate = new Date(`${dashboardTo}-01T00:00:00.000Z`);
    throughDate.setUTCDate(0);
    const through = throughDate.toISOString().slice(0, 10);
    await page.goto(`${new URL(page.url()).origin}/#/overview`);
    const filters = page.getByTestId('kt-dashboard').locator('form.dashboard-period-controls');
    await expect(filters).toBeVisible();
    await filters.getByRole('combobox', { name: '币种', exact: true }).selectOption(order.currency);
    const dates = filters.locator('input[type="date"]');
    await expect(dates).toHaveCount(2);
    await dates.first().fill(from.slice(0, 10));
    await dates.last().fill(through);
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
    await filters.getByRole('button', { name: '更新指标', exact: true }).click();
    const dashboardResponse = await dashboardResponsePromise;
    const dashboard = {
      response: dashboardResponse,
      body: obj(await dashboardResponse.json()),
      requestId: dashboardResponse.headers()['x-correlation-id'] ?? '',
    };
    expect(dashboard.response.status()).toBe(200);
    await expect(filters.getByRole('status')).toHaveText('指标已更新');
    const metrics = obj(dashboard.body.metrics);
    const accrualMetric = obj(metrics.commissionAccrued);
    const paidMetric = obj(metrics.commissionPaid);
    const clawMetric = obj(metrics.commissionClawedBack);
    const actual = await db.query<{ accrued: string; paid: string; clawed: string }>(
      `SELECT (SELECT coalesce(sum(commission_amount),0)::text FROM effective_commission_cases WHERE tenant_id=$1 AND accounting_period >= $2 AND accounting_period <= $3 AND currency=$4 AND effective_state<>'CANCELLED') accrued,(SELECT coalesce(sum(amount),0)::text FROM commission_ledger_entries le JOIN commission_cases c ON c.id=le.commission_case_id AND c.tenant_id=le.tenant_id WHERE c.tenant_id=$1 AND c.currency=$4 AND le.state='PAID' AND le.occurred_at >= $5 AND le.occurred_at < $6) paid,(SELECT coalesce(sum(amount),0)::text FROM commission_ledger_entries le JOIN commission_cases c ON c.id=le.commission_case_id AND c.tenant_id=le.tenant_id WHERE c.tenant_id=$1 AND c.currency=$4 AND le.state='CLAWED_BACK' AND le.occurred_at >= $5 AND le.occurred_at < $6) clawed`,
      [fixture.companyId, current, through.slice(0, 7), order.currency, from, to],
    );
    expect(Number(accrualMetric.value).toFixed(6)).toBe(Number(actual.rows[0]!.accrued).toFixed(6));
    expect(Number(paidMetric.value).toFixed(6)).toBe(Number(actual.rows[0]!.paid).toFixed(6));
    expect(Number(clawMetric.value).toFixed(6)).toBe(Number(actual.rows[0]!.clawed).toFixed(6));
    recordStep(
      'dashboard.reconcile-ledger',
      [
        {
          outcome: 'observed',
          actorRole: 'KT_EXECUTIVE_VIEWER',
          objectId: dashboardCompanyId,
          requestId: dashboard.requestId,
          statusCode: dashboard.response.status(),
        },
      ],
      [
        assertion(
          'attribution_month_accrued_metric',
          Number(actual.rows[0]!.accrued).toFixed(6),
          Number(accrualMetric.value).toFixed(6),
        ),
        assertion(
          'event_period_paid_metric',
          Number(actual.rows[0]!.paid).toFixed(6),
          Number(paidMetric.value).toFixed(6),
        ),
        assertion(
          'event_period_clawback_metric',
          Number(actual.rows[0]!.clawed).toFixed(6),
          Number(clawMetric.value).toFixed(6),
        ),
      ],
    );
  } finally {
    await db.close();
  }
}
