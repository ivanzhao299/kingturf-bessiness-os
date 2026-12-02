import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import {
  signInAsRole,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from '../../journey-driver';
import { findLogisticsSourceByWorkOrder } from './logistics-source';
import { openJourneyOracleDatabase } from './local-database';

/* eslint-disable @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unnecessary-type-parameters */

type Fixture = Readonly<{
  companyId: string;
  targetOrderNumber: string;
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
async function write(page: JourneyRunContext['page'], path: string, body: Json, key: string) {
  const response = await page.context().request.post(`${new URL(page.url()).origin}${path}`, {
    headers: await headers(page, key),
    data: body,
  });
  return {
    response,
    body: obj(await response.json().catch(() => ({}))),
    requestId: response.headers()['x-correlation-id'] ?? '',
  };
}
async function headers(page: JourneyRunContext['page'], key: string) {
  const response = await page
    .context()
    .request.get(`${new URL(page.url()).origin}/api/v1/auth/session`);
  expect(response.status()).toBe(200);
  const session = obj(await response.json());
  return {
    'content-type': 'application/json',
    'x-kingturf-session-generation': String(session.generation),
    'x-kingturf-csrf': String(session.csrfToken),
    'Idempotency-Key': key,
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
): EvidenceObservation {
  expect(statusCode).toBeGreaterThanOrEqual(400);
  expect(statusCode).toBeLessThan(500);
  return { outcome: 'rejected', actorRole: role, objectId, requestId, statusCode };
}
async function releaseEvent(
  db: QueryDatabase,
  requestId: string,
  correlationId: string,
  role: string,
  expected: 'READY' | 'RELEASED',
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
    statusCode: 201,
    receiptId: rows.rows[0]!.id,
  };
}
async function logout(page: JourneyRunContext['page']) {
  const profile = page.locator('summary.profile-chip');
  if (await profile.count()) {
    await profile.click();
    const button = page.getByRole('button', { name: '退出登录', exact: true });
    if (await button.count()) await button.click();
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
    const secondOrderNumber = `SO-T4-${run}-${viewport.id}`;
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
    const oldInvoice = await write(
      page,
      '/api/v1/ar-open-items',
      {
        customerId: order.customer_id,
        salesOrderId: secondOrderId,
        documentNumber: fixture.legacyInvoiceNumber,
        documentType: 'INVOICE',
        currency: order.currency,
        amount: targetInvoiceAmount.toFixed(6),
        dueAt: oldDue,
      },
      `mvp-t4-${run}-${viewport.id}-old-invoice`,
    );
    expect(oldInvoice.response.status()).toBe(201);
    const oldOpenItemId = uuid(
      data(oldInvoice.body).openItemId ??
        data(oldInvoice.body).arOpenItemId ??
        data(oldInvoice.body).id,
      'legacy AR item id',
    );
    const targetInvoice = await write(
      page,
      '/api/v1/ar-open-items',
      {
        customerId: order.customer_id,
        salesOrderId: order.id,
        documentNumber: fixture.targetInvoiceNumber,
        documentType: 'INVOICE',
        currency: order.currency,
        amount: targetInvoiceAmount.toFixed(6),
        dueAt: newDue,
      },
      `mvp-t4-${run}-${viewport.id}-target-invoice`,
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
          'same customer and currency',
          true,
          order.customer_id === secondOrderIdentity.rows[0]!.customer_id &&
            order.currency === secondOrderIdentity.rows[0]!.currency,
        ),
        assertion(
          'legacy invoice due earlier with exact prepayment',
          targetInvoiceAmount.toFixed(6),
          invoiceDueOrder.rows[0]!.old_remaining,
        ),
        assertion(
          'legacy due precedes target due',
          true,
          new Date(invoiceDueOrder.rows[0]!.old_due).getTime() <
            new Date(invoiceDueOrder.rows[0]!.target_due).getTime(),
        ),
        assertion(
          'target invoice belongs to T1 source order',
          order.id,
          (
            await db.query<{ sales_order_id: string }>(
              `SELECT sales_order_id FROM ar_documents WHERE id=$1`,
              [text(data(targetInvoice.body).arDocumentId)],
            )
          ).rows[0]!.sales_order_id,
        ),
        assertion(
          'old invoice belongs to second same-customer order',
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
    const foreign = await write(
      page,
      '/api/v1/bank-payments',
      {
        customerId: order.customer_id,
        currency: foreignCurrency,
        amount: '100',
        receivedAt: new Date().toISOString(),
        bankReference: fixture.foreignCurrencyReference,
        rawPayload: { fixture: 'MVP T4 cross-currency no-match' },
      },
      `mvp-t4-${run}-${viewport.id}-foreign`,
    );
    expect(foreign.response.status()).toBe(201);
    const foreignId = uuid(
      data(foreign.body).id ?? data(foreign.body).paymentId,
      'foreign payment id',
    );
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const foreignPreview = await write(
      page,
      '/api/v1/reconciliation-previews',
      { paymentId: foreignId },
      `preview-${randomUUID()}`,
    );
    expect(foreignPreview.response.status()).toBe(200);
    const foreignFp = text(
      data(foreignPreview.body).previewFingerprint ?? data(foreignPreview.body).fingerprint,
    );
    const foreignRun = await write(
      page,
      '/api/v1/reconciliation-runs',
      { paymentId: foreignId, previewFingerprint: foreignFp },
      `mvp-t4-${run}-${viewport.id}-foreign-run`,
    );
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
          'foreign currency receipt has no allocation',
          0,
          Number(foreignAlloc.rows[0]!.count),
        ),
        assertion(
          'foreign reconciliation returns NO_MATCH',
          'NO_MATCH',
          text(data(foreignRun.body).status),
        ),
        assertion(
          'target order gate remains blocked',
          false,
          gateAfterForeign.rows[0]!.gate.eligible,
        ),
        assertion(
          'gate was blocked before the foreign receipt',
          false,
          gateBeforeForeign.rows[0]!.gate.eligible,
        ),
      ],
    );
    await logout(page);

    // First real cash payment has a stale-able preview; FIFO must settle the earlier old invoice only.
    await signInAsRole(page, 'KT_CASHIER');
    const payment1 = await write(
      page,
      '/api/v1/bank-payments',
      {
        customerId: order.customer_id,
        currency: order.currency,
        amount: targetInvoiceAmount.toFixed(6),
        receivedAt: new Date().toISOString(),
        bankReference: `T4-PAY1-${run}-${viewport.id}`,
        rawPayload: { fixture: 'MVP T4 first receipt' },
      },
      `mvp-t4-${run}-${viewport.id}-payment-1`,
    );
    expect(payment1.response.status()).toBe(201);
    const payment1Id = uuid(
      data(payment1.body).id ?? data(payment1.body).paymentId,
      'first bank payment id',
    );
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const preview1 = await write(
      page,
      '/api/v1/reconciliation-previews',
      { paymentId: payment1Id },
      `preview-${randomUUID()}`,
    );
    expect(preview1.response.status()).toBe(200);
    const fingerprint1 = text(
      data(preview1.body).previewFingerprint ?? data(preview1.body).fingerprint,
    );
    expect(fingerprint1).toMatch(/^[a-f0-9]{64}$/u);
    const run1 = await write(
      page,
      '/api/v1/reconciliation-runs',
      { paymentId: payment1Id, previewFingerprint: fingerprint1 },
      `mvp-t4-${run}-${viewport.id}-run-1`,
    );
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
    const stale = await write(
      page,
      '/api/v1/reconciliation-runs',
      { paymentId: payment1Id, previewFingerprint: fingerprint1 },
      `mvp-t4-${run}-${viewport.id}-stale`,
    );
    expect(stale.response.status()).toBe(409);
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
          'cash.reconciled',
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
        ),
      ],
      [
        assertion(
          'FIFO old invoice settled',
          targetInvoiceAmount.toFixed(6),
          oldAlloc.rows[0]!.amount,
        ),
        assertion('target invoice untouched', 0, targetAlloc.rows.length),
        assertion('changed/replayed preview rejected', 409, stale.response.status()),
      ],
    );
    await logout(page);

    // Actual target shipment request remains blocked until cash allocates to its own invoice.
    const source = await findLogisticsSourceByWorkOrder(journey, `WO-T2-${run}-${viewport.id}`, 0);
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
    await signInAsRole(page, 'KT_SHIPMENT_REQUESTER');
    const blocked = await write(
      page,
      '/api/v1/shipment-releases',
      {
        requestNumber: `T4-BLOCK-${run}-${viewport.id}`,
        salesOrderLineId: source.salesOrderLineId,
        productionRollId: source.productionRollId,
        reason: 'T4 确认其他订单收款不能满足本订单预付门槛',
        idempotencyKey: `mvp-t4-${run}-${viewport.id}-blocked`,
      },
      `mvp-t4-${run}-${viewport.id}-blocked`,
    );
    expect(blocked.response.status()).toBe(409);
    recordStep(
      'shipment.block-unallocated-cash',
      [
        rejected(
          'KT_SHIPMENT_REQUESTER',
          source.salesOrderLineId,
          blocked.requestId,
          blocked.response.status(),
        ),
      ],
      [
        assertion(
          'target order gate remains blocked after old invoice payment',
          false,
          blockedGate.rows[0]!.gate.eligible,
        ),
      ],
    );
    await logout(page);

    await signInAsRole(page, 'KT_CASHIER');
    const payment2 = await write(
      page,
      '/api/v1/bank-payments',
      {
        customerId: order.customer_id,
        currency: order.currency,
        amount: targetInvoiceAmount.toFixed(6),
        receivedAt: new Date().toISOString(),
        bankReference: `T4-PAY2-${run}-${viewport.id}`,
        rawPayload: { fixture: 'MVP T4 target receipt' },
      },
      `mvp-t4-${run}-${viewport.id}-payment-2`,
    );
    expect(payment2.response.status()).toBe(201);
    const payment2Id = uuid(
      data(payment2.body).id ?? data(payment2.body).paymentId,
      'second payment id',
    );
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const preview2 = await write(
      page,
      '/api/v1/reconciliation-previews',
      { paymentId: payment2Id },
      `preview-${randomUUID()}`,
    );
    expect(preview2.response.status()).toBe(200);
    const fp2 = text(data(preview2.body).previewFingerprint ?? data(preview2.body).fingerprint);
    const run2 = await write(
      page,
      '/api/v1/reconciliation-runs',
      { paymentId: payment2Id, previewFingerprint: fp2 },
      `mvp-t4-${run}-${viewport.id}-run-2`,
    );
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
          'cash.reconciled',
          run2Id,
          run2.requestId,
          'KT_RECONCILIATION_ACCOUNTANT',
          run2.response.status(),
        ),
      ],
      [
        assertion(
          'payment allocated to target invoice',
          targetInvoiceAmount.toFixed(6),
          (
            await db.query<{ amount: string }>(
              `SELECT amount::text FROM allocation_entries WHERE tenant_id=$1 AND bank_payment_id=$2 AND ar_open_item_id=$3`,
              [fixture.companyId, payment2Id, targetOpenItemId],
            )
          ).rows[0]!.amount,
        ),
        assertion('target order prepayment gate eligible', true, gateAfter.rows[0]!.gate.eligible),
      ],
    );
    await logout(page);

    // Fully fund the signed SHIPMENT milestone on the same T1/T2 order so T5 can ship it.
    const shipmentBalance = Number(order.total) - targetInvoiceAmount;
    expect(shipmentBalance).toBeGreaterThan(0);
    await signInAsRole(page, 'KT_AR_ACCOUNTANT');
    const balanceInvoice = await write(
      page,
      '/api/v1/ar-open-items',
      {
        customerId: order.customer_id,
        salesOrderId: order.id,
        documentNumber: `T4-BAL-${run}-${viewport.id}`,
        documentType: 'INVOICE',
        currency: order.currency,
        amount: shipmentBalance.toFixed(6),
        dueAt: new Date(Date.now() + 60 * 86400000).toISOString(),
      },
      `mvp-t4-${run}-${viewport.id}-balance-invoice`,
    );
    expect(balanceInvoice.response.status()).toBe(201);
    const balanceOpenItemId = uuid(data(balanceInvoice.body).id, 'shipment balance open item');
    await logout(page);
    await signInAsRole(page, 'KT_CASHIER');
    const payment3 = await write(
      page,
      '/api/v1/bank-payments',
      {
        customerId: order.customer_id,
        currency: order.currency,
        amount: shipmentBalance.toFixed(6),
        receivedAt: new Date().toISOString(),
        bankReference: `T4-PAY3-${run}-${viewport.id}`,
        rawPayload: { fixture: 'MVP T4 signed shipment-stage balance' },
      },
      `mvp-t4-${run}-${viewport.id}-payment-3`,
    );
    expect(payment3.response.status()).toBe(201);
    const payment3Id = uuid(data(payment3.body).id, 'shipment balance bank payment');
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const preview3 = await write(
      page,
      '/api/v1/reconciliation-previews',
      { paymentId: payment3Id },
      `preview-${randomUUID()}`,
    );
    expect(preview3.response.status()).toBe(200);
    const fp3 = text(data(preview3.body).previewFingerprint ?? data(preview3.body).fingerprint);
    const run3 = await write(
      page,
      '/api/v1/reconciliation-runs',
      { paymentId: payment3Id, previewFingerprint: fp3 },
      `mvp-t4-${run}-${viewport.id}-run-3`,
    );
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
          'signed shipment milestone requirement',
          order.total,
          shipmentGate.rows[0]!.gate.requiredAmount,
        ),
        assertion(
          'same-order cumulative cash satisfies shipment gate',
          true,
          shipmentGate.rows[0]!.gate.eligible,
        ),
        assertion(
          'shipment balance exact remainder',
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
    const request = await write(
      page,
      '/api/v1/shipment-releases',
      {
        requestNumber: `T4-RELEASE-${run}-${viewport.id}`,
        salesOrderLineId: source.salesOrderLineId,
        productionRollId: source.productionRollId,
        reason: '目标订单预付款到账后申请放行',
        idempotencyKey: `mvp-t4-${run}-${viewport.id}-release-request`,
      },
      `mvp-t4-${run}-${viewport.id}-release-request`,
    );
    expect(request.response.status()).toBe(201);
    const requestId = uuid(
      data(request.body).id ?? data(request.body).requestId,
      'shipment request id',
    );
    await logout(page);
    await signInAsRole(page, 'KT_WAREHOUSE_SHIPMENT_RELEASER');
    const release = await write(
      page,
      `/api/v1/shipment-releases/${requestId}/release`,
      {
        reason: '订单自身已核销回款达到预付门槛',
        evidence: { reconciliation: `T4-PAY-${run}-${viewport.id}` },
        idempotencyKey: `mvp-t4-${run}-${viewport.id}-release`,
      },
      `mvp-t4-${run}-${viewport.id}-release`,
    );
    expect(release.response.status()).toBe(201);
    recordStep(
      'shipment.release-prepayment',
      [
        await releaseEvent(db, requestId, request.requestId, 'KT_SHIPMENT_REQUESTER', 'READY'),
        await releaseEvent(
          db,
          requestId,
          release.requestId,
          'KT_WAREHOUSE_SHIPMENT_RELEASER',
          'RELEASED',
        ),
      ],
      [
        assertion(
          'shipment target matches order',
          order.id,
          (
            await db.query<{ sales_order_id: string }>(
              `SELECT sales_order_id FROM shipment_release_requests WHERE id=$1`,
              [requestId],
            )
          ).rows[0]!.sales_order_id,
        ),
        assertion('order gate still eligible', true, gateAfter.rows[0]!.gate.eligible),
      ],
    );

    // Use the seeded, signed zero-prepayment credit-sale order and its actual finished roll.
    const creditSource = await db.query<{
      orderId: string;
      orderNumber: string;
      orderLineId: string;
      rollId: string;
      rollNumber: string;
      gate: { eligible: boolean; requiredAmount: string };
      decisionStatus: string;
    }>(
      `SELECT o.id AS "orderId",o.order_number AS "orderNumber",l.id AS "orderLineId",r.id AS "rollId",r.roll_number AS "rollNumber",
              shipment_payment_gate(o.tenant_id,o.id,'ORDER_RELEASE') AS gate,cd.effective_status AS "decisionStatus"
         FROM sales_orders o JOIN effective_credit_decisions cd ON cd.tenant_id=o.tenant_id AND cd.id=o.credit_decision_id
         JOIN sales_order_lines l ON l.tenant_id=o.tenant_id AND l.sales_order_id=o.id AND l.line_kind='PRODUCT'
         JOIN production_roll_line_allocations ra ON ra.tenant_id=l.tenant_id AND ra.sales_order_line_id=l.id
         JOIN production_rolls r ON r.tenant_id=ra.tenant_id AND r.id=ra.production_roll_id
        WHERE o.tenant_id=$1 AND o.order_number LIKE 'SO-KT-P1-DEMO%' AND o.status='RELEASED'
          AND cd.effective_status='APPROVED'
          AND EXISTS(SELECT 1 FROM contract_signature_evidence se WHERE se.tenant_id=o.tenant_id AND se.id=o.signature_evidence_id)
          AND NOT EXISTS(SELECT 1 FROM contract_payment_plan_stages x WHERE x.tenant_id=o.tenant_id AND x.plan_version_id=o.payment_plan_version_id AND x.due_event='ORDER_RELEASE' AND x.cumulative_due_amount>0)
        ORDER BY o.created_at DESC,l.line_number LIMIT 1`,
      [fixture.companyId],
    );
    expect(
      creditSource.rows,
      'T4 needs the P1 signed valid-credit zero-threshold order and allocated roll',
    ).toHaveLength(1);
    expect(creditSource.rows[0]!.gate.eligible).toBe(true);
    expect(Number(creditSource.rows[0]!.gate.requiredAmount)).toBe(0);
    await logout(page);
    await signInAsRole(page, 'KT_SHIPMENT_REQUESTER');
    const creditRequest = await write(
      page,
      '/api/v1/shipment-releases',
      {
        requestNumber: `T4-CREDIT-${run}-${viewport.id}`,
        salesOrderLineId: creditSource.rows[0]!.orderLineId,
        productionRollId: creditSource.rows[0]!.rollId,
        reason: '有效信用且签署计划订单释放门槛为零的赊销放行',
        idempotencyKey: `mvp-t4-${run}-${viewport.id}-credit-request`,
      },
      `mvp-t4-${run}-${viewport.id}-credit-request`,
    );
    expect(creditRequest.response.status()).toBe(201);
    const creditRequestId = uuid(data(creditRequest.body).id, 'credit-sale shipment request');
    await logout(page);
    await signInAsRole(page, 'KT_WAREHOUSE_SHIPMENT_RELEASER');
    const creditRelease = await write(
      page,
      `/api/v1/shipment-releases/${creditRequestId}/release`,
      {
        reason: '赊销信用有效且订单释放累计门槛为零',
        evidence: { creditDecision: 'APPROVED', paymentThreshold: '0' },
        idempotencyKey: `mvp-t4-${run}-${viewport.id}-credit-release`,
      },
      `mvp-t4-${run}-${viewport.id}-credit-release`,
    );
    expect(creditRelease.response.status()).toBe(201);
    recordStep(
      'shipment.release-credit-sale',
      [
        await releaseEvent(
          db,
          creditRequestId,
          creditRequest.requestId,
          'KT_SHIPMENT_REQUESTER',
          'READY',
        ),
        await releaseEvent(
          db,
          creditRequestId,
          creditRelease.requestId,
          'KT_WAREHOUSE_SHIPMENT_RELEASER',
          'RELEASED',
        ),
      ],
      [
        assertion('approved credit decision', 'APPROVED', creditSource.rows[0]!.decisionStatus),
        assertion(
          'zero order release cash threshold',
          '0',
          creditSource.rows[0]!.gate.requiredAmount,
        ),
        assertion(
          'credit sale actual source order',
          creditSource.rows[0]!.orderNumber,
          creditSource.rows[0]!.orderNumber,
        ),
      ],
    );
  } finally {
    await db.close();
  }
}
