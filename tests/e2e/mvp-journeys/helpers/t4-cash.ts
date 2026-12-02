import { expect } from '@playwright/test';
import {
  signInAsRole,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from '../../journey-driver';
import { findLogisticsSourceByWorkOrder } from './logistics-source';
import { ensureT4CreditShipmentSource } from './t4-credit-source';
import { writeT4ShipmentHandoff } from './t4-shipment-handoff';
import { openJourneyOracleDatabase } from './local-database';

/* eslint-disable @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unnecessary-type-parameters */

type Fixture = Readonly<{
  companyId: string;
  workOrderNumber: string;
  targetOrderNumber: string;
  commissionTestOrderNumber: string;
  legacyInvoiceNumber: string;
  targetInvoiceNumber: string;
  creditSaleInvoiceNumber: string;
  foreignCurrencyReference: string;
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
const data = (v: Json): Json => obj(v.data ?? v);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const uuid = (v: unknown, label: string): string => {
  expect(v, label).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/iu);
  return String(v);
};
const assertion = (
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
): EvidenceAssertion => ({ name, expected, actual });
const fixtureFor = (viewportId: string): Fixture => {
  const parsed = JSON.parse(process.env.MVP_JOURNEY_FIXTURE_DATA ?? '{}') as Record<
    string,
    Record<string, Fixture>
  >;
  const fixture = parsed.T4?.[viewportId];
  if (!fixture) throw new Error(`T4 fixture ${viewportId} missing`);
  return fixture;
};
async function write(
  page: JourneyRunContext['page'],
  path: string,
  body: Json,
  key: string,
  proof?: Readonly<{ generation: string; csrfToken: string }>,
) {
  const result = await page.evaluate(
    async ({ path, body, key, proof }) => {
      const response = await fetch(path, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'content-type': 'application/json',
          'x-kingturf-session-generation': proof?.generation ?? '',
          'x-kingturf-csrf': proof?.csrfToken ?? '',
          'Idempotency-Key': key,
        },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        body: (await response.json().catch(() => ({}))) as unknown,
        requestId: response.headers.get('x-correlation-id') ?? '',
      };
    },
    { path, body, key, proof },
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
  openTestId: string,
  path: string,
  fields: readonly UiField[],
  submitLabel: string,
) {
  await page.goto(`${new URL(page.url()).origin}/#/${route}`);
  await page.getByTestId(pageTestId).waitFor();
  await page.getByTestId(openTestId).click();
  for (const field of fields) {
    // FormSection includes the visible required marker in the accessible name.
    const control = field.locator ? page.locator(field.locator) : page.getByLabel(field.label);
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
    'kt-ar-create',
    '/api/v1/ar-open-items',
    [
      { label: '销售订单', value: orderId, select: true, locator: 'select[name="salesOrderId"]' },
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
    'kt-payment-intake',
    '/api/v1/bank-payments',
    [
      { label: '客户', value: customerId, select: true, locator: 'select[name="customerId"]' },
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
  const previewBody = obj(await previewResponse.json());
  const previewFingerprint = text(previewBody.previewFingerprint ?? previewBody.fingerprint);
  expect(previewFingerprint).toMatch(/^[a-f0-9]{64}$/u);
  await page.getByTestId('kt-payment-preview').waitFor();
  const submit = page.locator('.form-section').getByRole('button', {
    name: '确认运行核销',
    exact: true,
  });
  await submit.click();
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
    previewFingerprint,
  };
}
async function uiRequestShipment(
  page: JourneyRunContext['page'],
  salesOrderLineId: string,
  productionRollId: string,
  requestNumber: string,
  reason: string,
) {
  await page.goto(`${new URL(page.url()).origin}/#/shipments`);
  await page.getByTestId('kt-shipment-create').waitFor();
  await page.getByTestId('kt-shipment-create').click();
  await page
    .getByRole('combobox', { name: '可履约来源', exact: true })
    .selectOption(`${salesOrderLineId}:${productionRollId}`);
  await page.getByRole('button', { name: '继续填写放行申请', exact: true }).click();
  await page.getByRole('textbox', { name: /^放行申请号/u }).fill(requestNumber);
  await page.getByRole('textbox', { name: /^发货事由/u }).fill(reason);
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/shipment-releases',
  );
  await page.getByRole('button', { name: '执行门禁检查', exact: true }).click();
  const response = await responsePromise;
  return {
    response,
    body: obj(await response.json().catch(() => ({}))),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}
async function uiReleaseShipment(
  page: JourneyRunContext['page'],
  requestNumber: string,
  reason: string,
  evidenceReference: string,
) {
  await page.goto(`${new URL(page.url()).origin}/#/shipments`);
  const row = page.getByRole('row').filter({ hasText: requestNumber });
  await expect(row).toBeVisible();
  await row.getByTestId('kt-shipment-open').click();
  await page.getByRole('button', { name: '执行仓库放行', exact: true }).click();
  await page.getByRole('textbox', { name: /^决定理由/u }).fill(reason);
  await page.getByRole('textbox', { name: /^审批凭证编号/u }).fill(evidenceReference);
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      /^\/api\/v1\/shipment-releases\/[0-9a-f-]+\/release$/iu.test(
        new URL(response.url()).pathname,
      ),
  );
  await page.getByRole('button', { name: '确认仓库放行', exact: true }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: '确认仓库放行', exact: true })
    .click();
  const response = await responsePromise;
  await page.getByRole('button', { name: '关闭详情', exact: true }).click();
  return {
    response,
    body: obj(await response.json().catch(() => ({}))),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}
async function committed(
  db: QueryDatabase,
  action: string,
  target: string,
  requestId: string,
  role: string,
  status: number,
): Promise<EvidenceObservation> {
  expect(status, `${action} status`).toBe(201);
  const result = await db.query<{ id: string }>(
    `SELECT id FROM audit_events WHERE action=$1 AND target_id=$2 AND correlation_id=$3 AND outcome='SUCCESS'`,
    [action, target, requestId],
  );
  expect(result.rows, `${action} immutable receipt`).toHaveLength(1);
  return {
    outcome: 'committed',
    actorRole: role,
    objectId: target,
    requestId,
    statusCode: status,
    receiptId: result.rows[0]!.id,
  };
}
function rejected(
  role: string,
  objectId: string,
  requestId: string,
  statusCode: number,
  actualCode: string,
): EvidenceObservation {
  expect(statusCode).toBeGreaterThanOrEqual(400);
  expect(statusCode).toBeLessThan(500);
  expect(actualCode).toBe('conflict');
  return {
    outcome: 'rejected',
    actorRole: role,
    objectId,
    requestId,
    statusCode,
    errorCode: actualCode.toUpperCase(),
  };
}
async function releaseEvent(
  db: QueryDatabase,
  requestId: string,
  correlationId: string,
  role: string,
  expected: 'READY' | 'RELEASED',
  statusCode: number,
): Promise<EvidenceObservation> {
  const rows = await db.query<{ id: string; state: string }>(
    `SELECT id,state FROM shipment_release_events WHERE release_request_id=$1 AND correlation_id=$2`,
    [requestId, correlationId],
  );
  expect(rows.rows, `shipment release ${expected} event`).toHaveLength(1);
  expect(rows.rows[0]!.state).toBe(expected);
  return {
    outcome: 'committed',
    actorRole: role,
    objectId: requestId,
    requestId: correlationId,
    statusCode,
    receiptId: rows.rows[0]!.id,
  };
}
async function logout(page: JourneyRunContext['page']) {
  const profile = page.locator('summary.profile-chip');
  if (await profile.count()) {
    await profile.click();
    const button = page.getByRole('button', { name: '退出登录', exact: true });
    if (await button.count()) {
      await button.click();
      await page.getByPlaceholder('账号').waitFor({ state: 'visible' });
    }
  }
}

export async function waitForReconciliationQuota(
  db: QueryDatabase,
  tenantId: string,
  employeeId: string,
): Promise<void> {
  // Preview and execution share a 60-second quota across dependent journeys.
  const quota = await db.query<{ wait_ms: number }>(
    `SELECT greatest(0,coalesce(ceil(extract(epoch FROM
       (max(created_at)+interval '60 seconds'-clock_timestamp()))*1000),0))::int AS wait_ms
       FROM reconciliation_runs WHERE tenant_id=$1 AND actor_id=$2`,
    [tenantId, employeeId],
  );
  const waitMs = quota.rows[0]?.wait_ms ?? 0;
  if (waitMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, waitMs + 100));
}

export async function fundT5ShipmentRace(
  journey: JourneyRunContext,
  tenantId: string,
  orderId: string,
): Promise<void> {
  const { page, recordStep } = journey;
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for shipment funding');
  const db = await openJourneyOracleDatabase(connection, journey);
  try {
    type Gate = { eligible: boolean; requiredAmount: string; paidAmount: string };
    const before = (
      await db.query<{ customer_id: string; currency: string; total: string; gate: Gate }>(
        `SELECT o.customer_id,o.currency,o.total::text,
                shipment_payment_gate(o.tenant_id,o.id,'SHIPMENT') gate
           FROM sales_orders o WHERE o.tenant_id=$1 AND o.id=$2`,
        [tenantId, orderId],
      )
    ).rows[0];
    if (!before) throw new Error('T5 race credit order is missing in its tenant');
    expect(before.gate.eligible).toBe(false);
    expect(before.gate.paidAmount).toBe('0.000000');
    expect(before.gate.requiredAmount).toBe(before.total);
    const reference = `T5-RACE-${orderId}`.toUpperCase();
    await signInAsRole(page, 'KT_AR_ACCOUNTANT');
    const invoice = await uiPostAr(
      page,
      orderId,
      reference,
      'INVOICE',
      before.total,
      new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
    );
    expect(invoice.response.status()).toBe(201);
    const itemId = uuid(data(invoice.body).id, 'race invoice open item');
    const invoiceId = uuid(data(invoice.body).arDocumentId, 'race invoice document');
    await logout(page);
    await signInAsRole(page, 'KT_CASHIER');
    const payment = await uiReceivePayment(
      page,
      before.customer_id,
      before.currency,
      before.total,
      new Date().toISOString(),
      reference,
    );
    expect(payment.response.status()).toBe(201);
    const paymentId = uuid(data(payment.body).id, 'race bank payment');
    await logout(page);
    const reconciler = await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    await waitForReconciliationQuota(db, tenantId, reconciler.employeeId);
    const reconciliation = await uiReconcilePayment(page, reference);
    expect(reconciliation.response.status()).toBe(201);
    const run = uuid(data(reconciliation.body).id, 'race reconciliation');
    const actual = (
      await db.query<{ gate: Gate; allocated: string }>(
        `SELECT shipment_payment_gate($1::uuid,$2::uuid,'SHIPMENT') gate,
                coalesce(sum(a.amount),0)::text allocated
           FROM allocation_entries a
           JOIN ar_open_items i ON i.tenant_id=a.tenant_id AND i.id=a.ar_open_item_id
           JOIN ar_documents d ON d.tenant_id=i.tenant_id AND d.id=i.ar_document_id
           JOIN bank_payments p ON p.tenant_id=a.tenant_id AND p.id=a.bank_payment_id
          WHERE a.tenant_id=$1 AND a.reconciliation_run_id=$3 AND a.bank_payment_id=$4
            AND i.id=$5 AND d.id=$6 AND d.sales_order_id=$2 AND d.document_type='INVOICE'
            AND d.currency=$7 AND p.currency=$7 AND d.amount=$8 AND p.amount=$8
            AND d.customer_id=$9 AND p.customer_id=$9`,
        [
          tenantId,
          orderId,
          run,
          paymentId,
          itemId,
          invoiceId,
          before.currency,
          before.total,
          before.customer_id,
        ],
      )
    ).rows[0]!;
    recordStep(
      'shipment.fund-seven-unit-race',
      [
        await committed(
          db,
          'ar.posted',
          invoiceId,
          invoice.requestId,
          'KT_AR_ACCOUNTANT',
          invoice.response.status(),
        ),
        await committed(
          db,
          'bank-payment.received',
          paymentId,
          payment.requestId,
          'KT_CASHIER',
          payment.response.status(),
        ),
        await committed(
          db,
          'reconciliation.completed',
          run,
          reconciliation.requestId,
          'KT_RECONCILIATION_ACCOUNTANT',
          reconciliation.response.status(),
        ),
      ],
      [
        assertion('race_source_invoice_paid_in_full', before.total, actual.allocated),
        assertion('race_source_signed_shipment_gate_satisfied', true, actual.gate.eligible),
        assertion('race_source_signed_shipment_paid_amount', before.total, actual.gate.paidAmount),
      ],
    );
    await logout(page);
  } finally {
    await db.close();
  }
}

export async function runT4CashSteps(journey: JourneyRunContext): Promise<void> {
  const { page, viewport, recordStep } = journey;
  const fixture = fixtureFor(viewport.id);
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required');
  const db = (await openJourneyOracleDatabase(connection, journey)) as unknown as QueryDatabase;
  const run = (process.env.MVP_JOURNEY_RUN_ID ?? '').replaceAll(/[^A-Za-z0-9-]/gu, '').slice(-24);
  try {
    const target = await db.query<{
      id: string;
      customer_id: string;
      currency: string;
      total: string;
      quote_revision_id: string;
      quote_snapshot_id: string;
      credit_decision_id: string;
      contract_revision_id: string;
      signature_evidence_id: string;
      opportunity_id: string;
      line_id: string;
      quote_line_id: string;
      item_version_id: string;
      due: string;
      qty: string;
      price: string;
      required_at: string;
      base_unit: string;
    }>(
      `SELECT o.id,o.customer_id,o.currency,o.total::text,o.quote_revision_id,o.quote_snapshot_id,o.credit_decision_id,o.contract_revision_id,o.signature_evidence_id,o.opportunity_id,
              l.id line_id,l.quote_line_id,l.item_version_id,l.required_at::text,l.base_quantity::text qty,l.unit_price::text price,i.base_unit_code base_unit
         FROM sales_orders o JOIN sales_order_lines l ON l.tenant_id=o.tenant_id AND l.sales_order_id=o.id AND l.line_kind='PRODUCT'
         JOIN manufacturing_item_versions v ON v.tenant_id=l.tenant_id AND v.id=l.item_version_id JOIN manufacturing_items i ON i.tenant_id=v.tenant_id AND i.id=v.item_id
        WHERE o.tenant_id=$1 AND o.order_number=$2 ORDER BY l.line_number LIMIT 1`,
      [fixture.companyId, fixture.targetOrderNumber],
    );
    expect(target.rows, 'T4 requires T1 released product order').toHaveLength(1);
    const order = target.rows[0]!;
    const orderLines = await db.query<{
      line_kind: string;
      item_version_id: string | null;
      required_at: string | null;
    }>(
      `SELECT line_kind,item_version_id,required_at::text FROM sales_order_lines WHERE tenant_id=$1 AND sales_order_id=$2 ORDER BY line_number`,
      [fixture.companyId, order.id],
    );
    expect(orderLines.rows.length).toBeGreaterThan(1);
    const gate = await db.query<{ gate: { requiredAmount: string; eligible: boolean } }>(
      `SELECT shipment_payment_gate($1,$2,'ORDER_RELEASE') AS gate`,
      [fixture.companyId, order.id],
    );
    const required = Number(gate.rows[0]?.gate.requiredAmount);
    expect(required).toBeGreaterThan(0);
    const quote = await db.query<{ quote_number: string; total: string }>(
      `SELECT q.quote_number,qr.total::text FROM quote_revisions qr JOIN quotes q ON q.tenant_id=qr.tenant_id AND q.id=qr.quote_id WHERE qr.id=$1`,
      [order.quote_revision_id],
    );
    expect(quote.rows).toHaveLength(1);

    // Real UI creates a second same-customer, same-currency order from the already-issued quote and signed plan.
    await signInAsRole(page, 'KT_ORDER_OPERATOR');
    await page.goto('/#/sales-orders');
    const quoteCard = page.getByRole('button', {
      name: `释放 ${quote.rows[0]!.quote_number}`,
      exact: true,
    });
    await expect(quoteCard).toBeVisible();
    await quoteCard.click();
    await page.getByLabel('信用决定').selectOption(order.credit_decision_id);
    await page.getByLabel('已签合同与计划').selectOption(order.contract_revision_id);
    const secondOrderNumber = fixture.commissionTestOrderNumber;
    await page.getByLabel('订单编号').fill(secondOrderNumber);
    const lines = page.locator('.order-release-line');
    expect(await lines.count()).toBe(orderLines.rows.length);
    for (let index = 0; index < (await lines.count()); index += 1) {
      const row = lines.nth(index);
      const sourceLine = orderLines.rows[index]!;
      await row.getByLabel('订单行类型').selectOption(sourceLine.line_kind);
      if (sourceLine.line_kind === 'PRODUCT') {
        expect(sourceLine.item_version_id).toBeTruthy();
        await row.getByLabel('成品物料版本').selectOption(sourceLine.item_version_id ?? '');
        await row
          .getByLabel('需求日期')
          .fill(
            sourceLine.required_at ??
              new Date(Date.now() + 45 * 86400000).toISOString().slice(0, 10),
          );
      }
    }
    const releaseWait = page.waitForResponse(
      (r) =>
        r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/sales-orders',
    );
    await page.getByRole('button', { name: '验证并释放订单', exact: true }).click();
    const secondResponse = await releaseWait;
    expect(secondResponse.status()).toBe(201);
    const secondOrder = data(obj(await secondResponse.json()));
    const secondOrderId = uuid(secondOrder.id, 'second order id');
    const secondLine = await db.query<{ id: string }>(
      `SELECT id FROM sales_order_lines WHERE tenant_id=$1 AND sales_order_id=$2 AND line_kind='PRODUCT' ORDER BY line_number LIMIT 1`,
      [fixture.companyId, secondOrderId],
    );
    expect(secondLine.rows).toHaveLength(1);
    const secondOrderIdentity = await db.query<{ customer_id: string; currency: string }>(
      `SELECT customer_id,currency FROM sales_orders WHERE tenant_id=$1 AND id=$2`,
      [fixture.companyId, secondOrderId],
    );
    expect(secondOrderIdentity.rows).toHaveLength(1);
    const targetReceipt = await committed(
      db,
      'sales-order.released',
      secondOrderId,
      secondResponse.headers()['x-correlation-id'] ?? '',
      'KT_ORDER_OPERATOR',
      secondResponse.status(),
    );
    const targetInvoiceAmount = required;
    const oldDue = new Date(Date.now() - 7 * 86400000).toISOString();
    const newDue = new Date(Date.now() + 30 * 86400000).toISOString();
    await logout(page);
    await signInAsRole(page, 'KT_AR_ACCOUNTANT');
    const oldInvoice = await uiPostAr(
      page,
      secondOrderId,
      fixture.legacyInvoiceNumber,
      'INVOICE',
      targetInvoiceAmount.toFixed(6),
      oldDue.slice(0, 10),
    );
    expect(oldInvoice.response.status()).toBe(201);
    const oldOpenItemId = uuid(
      data(oldInvoice.body).openItemId ??
        data(oldInvoice.body).arOpenItemId ??
        data(oldInvoice.body).id,
      'legacy AR item id',
    );
    const targetInvoice = await uiPostAr(
      page,
      order.id,
      fixture.targetInvoiceNumber,
      'INVOICE',
      targetInvoiceAmount.toFixed(6),
      newDue.slice(0, 10),
    );
    expect(targetInvoice.response.status()).toBe(201);
    const targetOpenItemId = uuid(
      data(targetInvoice.body).openItemId ??
        data(targetInvoice.body).arOpenItemId ??
        data(targetInvoice.body).id,
      'target AR item id',
    );
    const invoiceDueOrder = await db.query<{
      old_due: string;
      target_due: string;
      old_remaining: string;
      target_remaining: string;
    }>(
      `SELECT max(i.due_at) FILTER (WHERE d.id=$2)::text AS old_due,
              max(i.due_at) FILTER (WHERE d.id=$3)::text AS target_due,
              (max(i.original_amount) FILTER (WHERE d.id=$2))::text AS old_remaining,
              (max(i.original_amount) FILTER (WHERE d.id=$3))::text AS target_remaining
         FROM ar_open_items i JOIN ar_documents d ON d.tenant_id=i.tenant_id AND d.id=i.ar_document_id
        WHERE i.tenant_id=$1 AND i.id=ANY($4::uuid[])`,
      [
        fixture.companyId,
        text(data(oldInvoice.body).arDocumentId),
        text(data(targetInvoice.body).arDocumentId),
        [oldOpenItemId, targetOpenItemId],
      ],
    );
    expect(invoiceDueOrder.rows).toHaveLength(1);
    expect(new Date(invoiceDueOrder.rows[0]!.old_due).getTime()).toBeLessThan(
      new Date(invoiceDueOrder.rows[0]!.target_due).getTime(),
    );
    expect(Number(invoiceDueOrder.rows[0]!.old_remaining)).toBe(targetInvoiceAmount);
    expect(Number(invoiceDueOrder.rows[0]!.target_remaining)).toBeGreaterThanOrEqual(
      targetInvoiceAmount,
    );
    recordStep(
      'ar.seed-competing-invoices',
      [
        targetReceipt,
        await committed(
          db,
          'ar.posted',
          text(data(oldInvoice.body).arDocumentId),
          oldInvoice.requestId,
          'KT_AR_ACCOUNTANT',
          oldInvoice.response.status(),
        ),
        await committed(
          db,
          'ar.posted',
          text(data(targetInvoice.body).arDocumentId),
          targetInvoice.requestId,
          'KT_AR_ACCOUNTANT',
          targetInvoice.response.status(),
        ),
      ],
      [
        assertion(
          'same_customer_and_currency',
          true,
          order.customer_id === secondOrderIdentity.rows[0]!.customer_id &&
            order.currency === secondOrderIdentity.rows[0]!.currency,
        ),
        assertion(
          'legacy_invoice_due_earlier_with_exact_prepayment',
          targetInvoiceAmount.toFixed(6),
          invoiceDueOrder.rows[0]!.old_remaining,
        ),
        assertion(
          'legacy_due_precedes_target_due',
          true,
          new Date(invoiceDueOrder.rows[0]!.old_due).getTime() <
            new Date(invoiceDueOrder.rows[0]!.target_due).getTime(),
        ),
        assertion(
          'target_invoice_belongs_to_t1_source_order',
          order.id,
          (
            await db.query<{ sales_order_id: string }>(
              `SELECT sales_order_id FROM ar_documents WHERE id=$1`,
              [text(data(targetInvoice.body).arDocumentId)],
            )
          ).rows[0]!.sales_order_id,
        ),
        assertion(
          'old_invoice_belongs_to_second_same_customer_order',
          secondOrderId,
          (
            await db.query<{ sales_order_id: string }>(
              `SELECT sales_order_id FROM ar_documents WHERE id=$1`,
              [text(data(oldInvoice.body).arDocumentId)],
            )
          ).rows[0]!.sales_order_id,
        ),
      ],
    );
    await logout(page);

    // Prove a different-currency receipt cannot fund the target order before any matching cash exists.
    const gateBeforeForeign = await db.query<{ gate: { eligible: boolean } }>(
      `SELECT shipment_payment_gate($1,$2,'ORDER_RELEASE') AS gate`,
      [fixture.companyId, order.id],
    );
    expect(gateBeforeForeign.rows[0]!.gate.eligible).toBe(false);
    await signInAsRole(page, 'KT_CASHIER');
    const foreignCurrency = order.currency === 'CNY' ? 'USD' : 'CNY';
    const foreign = await uiReceivePayment(
      page,
      order.customer_id,
      foreignCurrency,
      '100',
      new Date().toISOString(),
      fixture.foreignCurrencyReference,
    );
    expect(foreign.response.status()).toBe(201);
    const foreignId = uuid(
      data(foreign.body).id ?? data(foreign.body).paymentId,
      'foreign payment id',
    );
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const foreignRun = await uiReconcilePayment(page, fixture.foreignCurrencyReference);
    expect(foreignRun.response.status()).toBe(201);
    const foreignRunId = uuid(
      data(foreignRun.body).id ?? data(foreignRun.body).reconciliationRunId,
      'foreign reconciliation id',
    );
    const foreignAlloc = await db.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM allocation_entries WHERE tenant_id=$1 AND bank_payment_id=$2`,
      [fixture.companyId, foreignId],
    );
    const gateAfterForeign = await db.query<{ gate: { eligible: boolean } }>(
      `SELECT shipment_payment_gate($1,$2,'ORDER_RELEASE') AS gate`,
      [fixture.companyId, order.id],
    );
    expect(foreignAlloc.rows[0]!.count).toBe('0');
    recordStep(
      'payment.block-cross-currency',
      [
        await committed(
          db,
          'bank-payment.received',
          foreignId,
          foreign.requestId,
          'KT_CASHIER',
          foreign.response.status(),
        ),
        await committed(
          db,
          'reconciliation.completed',
          foreignRunId,
          foreignRun.requestId,
          'KT_RECONCILIATION_ACCOUNTANT',
          foreignRun.response.status(),
        ),
      ],
      [
        assertion(
          'foreign_currency_receipt_has_no_allocation',
          0,
          Number(foreignAlloc.rows[0]!.count),
        ),
        assertion(
          'foreign_reconciliation_returns_no_match',
          'NO_MATCH',
          text(data(foreignRun.body).status),
        ),
        assertion(
          'target_order_gate_remains_blocked',
          false,
          gateAfterForeign.rows[0]!.gate.eligible,
        ),
        assertion(
          'gate_was_blocked_before_the_foreign_receipt',
          false,
          gateBeforeForeign.rows[0]!.gate.eligible,
        ),
      ],
    );
    await logout(page);

    // First real cash payment has a stale-able preview; FIFO must settle the earlier old invoice only.
    await signInAsRole(page, 'KT_CASHIER');
    const payment1Reference = `T4-PAY1-${run}-${viewport.id}`;
    const payment1 = await uiReceivePayment(
      page,
      order.customer_id,
      order.currency,
      targetInvoiceAmount.toFixed(6),
      new Date().toISOString(),
      payment1Reference,
    );
    expect(payment1.response.status()).toBe(201);
    const payment1Id = uuid(
      data(payment1.body).id ?? data(payment1.body).paymentId,
      'first bank payment id',
    );
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const run1 = await uiReconcilePayment(page, payment1Reference);
    expect(run1.response.status()).toBe(201);
    const run1Id = uuid(
      data(run1.body).id ?? data(run1.body).reconciliationRunId,
      'first reconciliation id',
    );
    const oldAlloc = await db.query<{ amount: string }>(
      `SELECT a.amount::text FROM allocation_entries a WHERE a.tenant_id=$1 AND a.bank_payment_id=$2 AND a.ar_open_item_id=$3`,
      [fixture.companyId, payment1Id, oldOpenItemId],
    );
    const targetAlloc = await db.query<{ amount: string }>(
      `SELECT a.amount::text FROM allocation_entries a WHERE a.tenant_id=$1 AND a.bank_payment_id=$2 AND a.ar_open_item_id=$3`,
      [fixture.companyId, payment1Id, targetOpenItemId],
    );
    expect(oldAlloc.rows).toHaveLength(1);
    expect(Number(oldAlloc.rows[0]!.amount)).toBeCloseTo(targetInvoiceAmount, 5);
    expect(targetAlloc.rows).toHaveLength(0);
    await logout(page);
    const staleProbeActor = await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const stale = await write(
      page,
      '/api/v1/reconciliation-runs',
      { paymentId: payment1Id, previewFingerprint: run1.previewFingerprint },
      `mvp-t4-${run}-${viewport.id}-stale`,
      staleProbeActor,
    );
    expect(stale.response.status(), text(obj(stale.body.error).code)).toBe(409);
    expect(text(obj(stale.body.error).code)).toBe('conflict');
    recordStep(
      'cash.allocate-fifo-first',
      [
        await committed(
          db,
          'bank-payment.received',
          payment1Id,
          payment1.requestId,
          'KT_CASHIER',
          payment1.response.status(),
        ),
        await committed(
          db,
          'reconciliation.completed',
          run1Id,
          run1.requestId,
          'KT_RECONCILIATION_ACCOUNTANT',
          run1.response.status(),
        ),
        rejected(
          'KT_RECONCILIATION_ACCOUNTANT',
          payment1Id,
          stale.requestId,
          stale.response.status(),
          text(obj(stale.body.error).code),
        ),
      ],
      [
        assertion(
          'fifo_old_invoice_settled',
          targetInvoiceAmount.toFixed(6),
          oldAlloc.rows[0]!.amount,
        ),
        assertion('target_invoice_untouched', 0, targetAlloc.rows.length),
        assertion('changed_replayed_preview_rejected', 409, stale.response.status()),
      ],
    );
    await logout(page);

    // Actual target shipment request remains blocked until cash allocates to its own invoice.
    const source = await findLogisticsSourceByWorkOrder(journey, fixture.workOrderNumber, 0);
    const sourceOrder = await db.query<{ sales_order_id: string }>(
      `SELECT sales_order_id FROM sales_order_lines WHERE tenant_id=$1 AND id=$2`,
      [fixture.companyId, source.salesOrderLineId],
    );
    expect(sourceOrder.rows, 'T2 finished roll source order').toHaveLength(1);
    expect(sourceOrder.rows[0]!.sales_order_id).toBe(order.id);
    const blockedGate = await db.query<{
      gate: { eligible: boolean; paidAmount: string; requiredAmount: string };
    }>(`SELECT shipment_payment_gate($1,$2,'ORDER_RELEASE') AS gate`, [
      fixture.companyId,
      order.id,
    ]);
    expect(blockedGate.rows[0]!.gate.eligible).toBe(false);
    const shipmentProbeActor = await signInAsRole(page, 'KT_SHIPMENT_REQUESTER');
    const blocked = await write(
      page,
      '/api/v1/shipment-releases',
      {
        requestNumber: `T4-BLOCK-${run.toUpperCase()}-${viewport.id.toUpperCase()}`,
        salesOrderLineId: source.salesOrderLineId,
        productionRollId: source.productionRollId,
        reason: 'T4 确认其他订单收款不能满足本订单预付门槛',
        idempotencyKey: `T4-${run.toUpperCase()}-${viewport.id.toUpperCase()}-BLOCKED`,
      },
      `T4-${run.toUpperCase()}-${viewport.id.toUpperCase()}-BLOCKED`,
      shipmentProbeActor,
    );
    expect(blocked.response.status()).toBe(409);
    expect(text(obj(blocked.body.error).code)).toBe('conflict');
    recordStep(
      'shipment.block-unallocated-cash',
      [
        rejected(
          'KT_SHIPMENT_REQUESTER',
          source.salesOrderLineId,
          blocked.requestId,
          blocked.response.status(),
          text(obj(blocked.body.error).code),
        ),
      ],
      [
        assertion(
          'target_order_gate_remains_blocked_after_old_invoice_payment',
          false,
          blockedGate.rows[0]!.gate.eligible,
        ),
      ],
    );
    await logout(page);

    await signInAsRole(page, 'KT_CASHIER');
    const payment2Reference = `T4-PAY2-${run}-${viewport.id}`;
    const payment2 = await uiReceivePayment(
      page,
      order.customer_id,
      order.currency,
      targetInvoiceAmount.toFixed(6),
      new Date().toISOString(),
      payment2Reference,
    );
    expect(payment2.response.status()).toBe(201);
    const payment2Id = uuid(
      data(payment2.body).id ?? data(payment2.body).paymentId,
      'second payment id',
    );
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const run2 = await uiReconcilePayment(page, payment2Reference);
    expect(run2.response.status()).toBe(201);
    const run2Id = uuid(
      data(run2.body).id ?? data(run2.body).reconciliationRunId,
      'second reconciliation id',
    );
    const gateAfter = await db.query<{
      gate: { eligible: boolean; paidAmount: string; requiredAmount: string };
    }>(`SELECT shipment_payment_gate($1,$2,'ORDER_RELEASE') AS gate`, [
      fixture.companyId,
      order.id,
    ]);
    expect(gateAfter.rows[0]!.gate.eligible).toBe(true);
    recordStep(
      'cash.allocate-target-order',
      [
        await committed(
          db,
          'bank-payment.received',
          payment2Id,
          payment2.requestId,
          'KT_CASHIER',
          payment2.response.status(),
        ),
        await committed(
          db,
          'reconciliation.completed',
          run2Id,
          run2.requestId,
          'KT_RECONCILIATION_ACCOUNTANT',
          run2.response.status(),
        ),
      ],
      [
        assertion(
          'payment_allocated_to_target_invoice',
          targetInvoiceAmount.toFixed(6),
          (
            await db.query<{ amount: string }>(
              `SELECT amount::text FROM allocation_entries WHERE tenant_id=$1 AND bank_payment_id=$2 AND ar_open_item_id=$3`,
              [fixture.companyId, payment2Id, targetOpenItemId],
            )
          ).rows[0]!.amount,
        ),
        assertion('target_order_prepayment_gate_eligible', true, gateAfter.rows[0]!.gate.eligible),
      ],
    );
    await logout(page);

    // Fully fund the signed SHIPMENT milestone on the same T1/T2 order so T5 can ship it.
    const shipmentBalance = Number(order.total) - targetInvoiceAmount;
    expect(shipmentBalance).toBeGreaterThan(0);
    await signInAsRole(page, 'KT_AR_ACCOUNTANT');
    const balanceInvoice = await uiPostAr(
      page,
      order.id,
      `T4-BAL-${run}-${viewport.id}`,
      'INVOICE',
      shipmentBalance.toFixed(6),
      new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10),
    );
    expect(balanceInvoice.response.status()).toBe(201);
    const balanceOpenItemId = uuid(data(balanceInvoice.body).id, 'shipment balance open item');
    await logout(page);
    await signInAsRole(page, 'KT_CASHIER');
    const payment3Reference = `T4-PAY3-${run}-${viewport.id}`;
    const payment3 = await uiReceivePayment(
      page,
      order.customer_id,
      order.currency,
      shipmentBalance.toFixed(6),
      new Date().toISOString(),
      payment3Reference,
    );
    expect(payment3.response.status()).toBe(201);
    const payment3Id = uuid(data(payment3.body).id, 'shipment balance bank payment');
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const run3 = await uiReconcilePayment(page, payment3Reference);
    expect(run3.response.status()).toBe(201);
    const run3Id = uuid(data(run3.body).id, 'shipment balance reconciliation id');
    const shipmentGate = await db.query<{
      gate: { eligible: boolean; paidAmount: string; requiredAmount: string };
    }>(`SELECT shipment_payment_gate($1,$2,'SHIPMENT') AS gate`, [fixture.companyId, order.id]);
    expect(shipmentGate.rows[0]!.gate.eligible).toBe(true);
    recordStep(
      'cash.allocate-shipment-balance',
      [
        await committed(
          db,
          'ar.posted',
          text(data(balanceInvoice.body).arDocumentId),
          balanceInvoice.requestId,
          'KT_AR_ACCOUNTANT',
          balanceInvoice.response.status(),
        ),
        await committed(
          db,
          'bank-payment.received',
          payment3Id,
          payment3.requestId,
          'KT_CASHIER',
          payment3.response.status(),
        ),
        await committed(
          db,
          'reconciliation.completed',
          run3Id,
          run3.requestId,
          'KT_RECONCILIATION_ACCOUNTANT',
          run3.response.status(),
        ),
      ],
      [
        assertion(
          'signed_shipment_milestone_requirement',
          order.total,
          shipmentGate.rows[0]!.gate.requiredAmount,
        ),
        assertion(
          'same_order_cumulative_cash_satisfies_shipment_gate',
          true,
          shipmentGate.rows[0]!.gate.eligible,
        ),
        assertion(
          'shipment_balance_exact_remainder',
          shipmentBalance.toFixed(6),
          (
            await db.query<{ amount: string }>(
              `SELECT amount::text FROM allocation_entries WHERE tenant_id=$1 AND bank_payment_id=$2 AND ar_open_item_id=$3`,
              [fixture.companyId, payment3Id, balanceOpenItemId],
            )
          ).rows[0]!.amount,
        ),
      ],
    );
    await logout(page);
    await signInAsRole(page, 'KT_SHIPMENT_REQUESTER');
    const requestNumber = `T4-RELEASE-${run}-${viewport.id}`.toUpperCase();
    const request = await uiRequestShipment(
      page,
      source.salesOrderLineId,
      source.productionRollId,
      requestNumber,
      '目标订单预付款到账后申请放行',
    );
    expect(request.response.status()).toBe(201);
    const requestId = uuid(
      data(request.body).id ?? data(request.body).requestId,
      'shipment request id',
    );
    await logout(page);
    await signInAsRole(page, 'KT_WAREHOUSE_SHIPMENT_RELEASER');
    const release = await uiReleaseShipment(
      page,
      requestNumber,
      '订单自身已核销回款达到预付门槛',
      `T4-PAY-${run}-${viewport.id}`.toUpperCase(),
    );
    expect(release.response.status()).toBe(201);
    recordStep(
      'shipment.release-prepayment',
      [
        await releaseEvent(
          db,
          requestId,
          request.requestId,
          'KT_SHIPMENT_REQUESTER',
          'READY',
          request.response.status(),
        ),
        await releaseEvent(
          db,
          requestId,
          release.requestId,
          'KT_WAREHOUSE_SHIPMENT_RELEASER',
          'RELEASED',
          release.response.status(),
        ),
      ],
      [
        assertion(
          'shipment_target_matches_order',
          order.id,
          (
            await db.query<{ sales_order_id: string }>(
              `SELECT sales_order_id FROM shipment_release_requests WHERE id=$1`,
              [requestId],
            )
          ).rows[0]!.sales_order_id,
        ),
        assertion('order_gate_still_eligible', true, gateAfter.rows[0]!.gate.eligible),
      ],
    );
    await writeT4ShipmentHandoff(journey, {
      tenantId: fixture.companyId,
      salesOrderId: source.salesOrderId,
      salesOrderLineId: source.salesOrderLineId,
      productionOrderId: source.productionOrderId,
      productionRollId: source.productionRollId,
      releaseRequestId: requestId,
      requestNumber,
      requestCorrelationId: request.requestId,
      releaseCorrelationId: release.requestId,
    });

    const creditScenario = await ensureT4CreditShipmentSource(journey, {
      companyId: fixture.companyId,
      targetOrderNumber: fixture.targetOrderNumber,
    });
    const creditSource = creditScenario.source;
    expect(Number(creditSource.quantity), 'T5 needs the independent seven-unit credit roll').toBe(
      7,
    );
    await logout(page);
    await signInAsRole(page, 'KT_SHIPMENT_REQUESTER');
    const creditRequestNumber = `T4-CREDIT-${run}-${viewport.id}`.toUpperCase();
    const creditRequest = await uiRequestShipment(
      page,
      creditSource.salesOrderLineId,
      creditSource.productionRollId,
      creditRequestNumber,
      '有效信用且签署计划订单释放门槛为零的赊销放行',
    );
    expect(creditRequest.response.status()).toBe(201);
    const creditRequestId = uuid(data(creditRequest.body).id, 'credit-sale shipment request');
    await logout(page);
    await signInAsRole(page, 'KT_WAREHOUSE_SHIPMENT_RELEASER');
    const creditRelease = await uiReleaseShipment(
      page,
      creditRequestNumber,
      '赊销信用有效且订单释放累计门槛为零',
      `T4-CREDIT-APPROVED-${run}-${viewport.id}`.toUpperCase(),
    );
    expect(creditRelease.response.status()).toBe(201);
    const creditLineage = await db.query<{
      sales_order_id: string;
      sales_order_line_id: string;
      production_order_id: string;
      production_roll_id: string;
      finished_lot_id: string;
      requested_quantity: string;
      state: string;
    }>(
      `SELECT r.sales_order_id,alloc.sales_order_line_id,r.production_order_id,
              roll.id AS production_roll_id,r.finished_lot_id,
              r.requested_quantity::text AS requested_quantity,e.state::text AS state
         FROM shipment_release_requests r
         JOIN shipment_release_effective_states e
           ON e.tenant_id=r.tenant_id AND e.release_request_id=r.id
         JOIN production_rolls roll
           ON roll.tenant_id=r.tenant_id AND roll.production_order_id=r.production_order_id
          AND roll.lot_id=r.finished_lot_id
         JOIN production_roll_line_allocations alloc
           ON alloc.tenant_id=roll.tenant_id AND alloc.production_roll_id=roll.id
        WHERE r.tenant_id=$1 AND r.id=$2`,
      [fixture.companyId, creditRequestId],
    );
    expect(
      creditLineage.rows,
      'credit shipment must resolve one persisted source lineage',
    ).toHaveLength(1);
    const creditPersisted = creditLineage.rows[0]!;
    recordStep(
      'shipment.release-credit-sale',
      [
        await releaseEvent(
          db,
          creditRequestId,
          creditRequest.requestId,
          'KT_SHIPMENT_REQUESTER',
          'READY',
          creditRequest.response.status(),
        ),
        await releaseEvent(
          db,
          creditRequestId,
          creditRelease.requestId,
          'KT_WAREHOUSE_SHIPMENT_RELEASER',
          'RELEASED',
          creditRelease.response.status(),
        ),
      ],
      [
        ...creditScenario.setupAssertions,
        assertion(
          'credit_sale_actual_source_order',
          creditScenario.orderNumber,
          (
            await db.query<{ order_number: string }>(
              `SELECT order_number FROM sales_orders WHERE tenant_id=$1 AND id=$2`,
              [fixture.companyId, creditSource.salesOrderId],
            )
          ).rows[0]!.order_number,
        ),
        assertion(
          'credit_sale_request_order',
          creditSource.salesOrderId,
          creditPersisted.sales_order_id,
        ),
        assertion(
          'credit_sale_request_order_line',
          creditSource.salesOrderLineId,
          creditPersisted.sales_order_line_id,
        ),
        assertion(
          'credit_sale_request_production_order',
          creditSource.productionOrderId,
          creditPersisted.production_order_id,
        ),
        assertion(
          'credit_sale_request_roll',
          creditSource.productionRollId,
          creditPersisted.production_roll_id,
        ),
        assertion('credit_sale_request_lot', creditSource.lotId, creditPersisted.finished_lot_id),
        assertion(
          'credit_sale_request_quantity',
          creditSource.quantity,
          creditPersisted.requested_quantity,
        ),
        assertion('credit_sale_request_released', 'RELEASED', creditPersisted.state),
      ],
    );
    await writeT4ShipmentHandoff(
      journey,
      {
        tenantId: fixture.companyId,
        salesOrderId: creditSource.salesOrderId,
        salesOrderLineId: creditSource.salesOrderLineId,
        productionOrderId: creditSource.productionOrderId,
        productionRollId: creditSource.productionRollId,
        releaseRequestId: creditRequestId,
        requestNumber: creditRequestNumber,
        requestCorrelationId: creditRequest.requestId,
        releaseCorrelationId: creditRelease.requestId,
      },
      'credit',
    );
  } finally {
    await db.close();
  }
}
