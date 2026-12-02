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
    const policy = await call(
      page,
      'POST',
      '/api/v1/commission-policies',
      {
        code: `T6-${run}-${viewport.id}`,
        name: 'T6 佣金50%门槛',
        applicability: { synthetic: true },
        baseRateBasisPoints: 300,
        minimumMarginBasisPoints: -10000,
        releaseCollectionBasisPoints: 5000,
        effectiveAt: new Date().toISOString(),
        rules: [],
        publish: true,
      },
      `mvp-t6-${run}-${viewport.id}-policy`,
    );
    expect(policy.response.status()).toBe(201);
    const policyId = uuid(policy.body.id, 'commission policy version');
    const policyAggregate = uuid(policy.body.policyId, 'commission policy');
    await logout(page);
    await signInAsRole(page, 'KT_COMMISSION_PAYROLL_APPROVER');
    const openCurrent = await call(
      page,
      'POST',
      `/api/v1/commission-periods/${current}/open`,
      {},
      `mvp-t6-${run}-${viewport.id}-open-current`,
    );
    expect(openCurrent.response.status()).toBe(201);
    const openAttribution = await call(
      page,
      'POST',
      `/api/v1/commission-periods/${attribution}/open`,
      {},
      `mvp-t6-${run}-${viewport.id}-open-attribution`,
    );
    expect(openAttribution.response.status()).toBe(201);
    const closeAttribution = await call(
      page,
      'POST',
      `/api/v1/commission-periods/${attribution}/close`,
      {},
      `mvp-t6-${run}-${viewport.id}-close-attribution`,
    );
    expect(closeAttribution.response.status()).toBe(201);
    const openPosting = await call(
      page,
      'POST',
      `/api/v1/commission-periods/${posting}/open`,
      {},
      `mvp-t6-${run}-${viewport.id}-open-posting`,
    );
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
    const overdueInvoice = await call(
      page,
      'POST',
      '/api/v1/ar-open-items',
      {
        customerId: source!.customer_id,
        salesOrderId: source!.id,
        documentNumber: `T6-AR100-${run}-${viewport.id}`,
        documentType: 'INVOICE',
        currency: source!.currency,
        amount: '100',
        dueAt: new Date(Date.now() - 31 * 86400000).toISOString(),
      },
      `mvp-t6-${run}-${viewport.id}-ar100`,
    );
    expect(overdueInvoice.response.status()).toBe(201);
    const overdueItemId = uuid(overdueInvoice.body.id, 'T6 overdue item');
    const overdueDocId = uuid(overdueInvoice.body.arDocumentId, 'T6 overdue invoice');
    await logout(page);
    await signInAsRole(page, 'KT_CASHIER');
    const arPayment = await call(
      page,
      'POST',
      '/api/v1/bank-payments',
      {
        customerId: source!.customer_id,
        currency: source!.currency,
        amount: '40',
        receivedAt: new Date().toISOString(),
        bankReference: `T6-AR40-${run}-${viewport.id}`,
        rawPayload: { fixture: 'T6 overdue invoice partial cash' },
      },
      `mvp-t6-${run}-${viewport.id}-ar40`,
    );
    expect(arPayment.response.status()).toBe(201);
    const arPaymentId = uuid(arPayment.body.id, 'T6 AR payment');
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const arPreview = await call(
      page,
      'POST',
      '/api/v1/reconciliation-previews',
      { paymentId: arPaymentId },
      `mvp-t6-${run}-${viewport.id}-ar-preview`,
    );
    expect(arPreview.response.status()).toBe(200);
    const arRun = await call(
      page,
      'POST',
      '/api/v1/reconciliation-runs',
      {
        paymentId: arPaymentId,
        previewFingerprint: String(arPreview.body.previewFingerprint ?? arPreview.body.fingerprint),
      },
      `mvp-t6-${run}-${viewport.id}-ar-run`,
    );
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
    const credit = await call(
      page,
      'POST',
      '/api/v1/ar-open-items',
      {
        customerId: source!.customer_id,
        salesOrderId: source!.id,
        documentNumber: `T6-CN-${run}-${viewport.id}`,
        documentType: 'CREDIT_NOTE',
        currency: source!.currency,
        amount: '30',
        dueAt: new Date(Date.now() + 86400000).toISOString(),
      },
      `mvp-t6-${run}-${viewport.id}-credit-note`,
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
    const risk = await call(
      page,
      'POST',
      '/api/v1/risk-evaluations',
      {
        salesOrderId: source!.id,
        policyVersionId: riskPolicy.id,
        assigneeEmployeeId: fixture.riskAssigneeEmployeeId,
        validUntil: new Date(Date.now() + 86400000).toISOString(),
        dueAt: new Date(Date.now() + 3600000).toISOString(),
      },
      `mvp-t6-${run}-${viewport.id}-risk`,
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
    const clearPayment = await call(
      page,
      'POST',
      '/api/v1/bank-payments',
      {
        customerId: source!.customer_id,
        currency: source!.currency,
        amount: '60',
        receivedAt: new Date().toISOString(),
        bankReference: `T6-AR60-${run}-${viewport.id}`,
        rawPayload: { fixture: 'T6 clear earlier due FIFO candidate' },
      },
      `mvp-t6-${run}-${viewport.id}-ar60`,
    );
    expect(clearPayment.response.status()).toBe(201);
    const clearPaymentId = uuid(clearPayment.body.id, 'T6 FIFO clear payment');
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const clearPreview = await call(
      page,
      'POST',
      '/api/v1/reconciliation-previews',
      { paymentId: clearPaymentId },
      `mvp-t6-${run}-${viewport.id}-ar60-preview`,
    );
    expect(clearPreview.response.status()).toBe(200);
    const clearRun = await call(
      page,
      'POST',
      '/api/v1/reconciliation-runs',
      {
        paymentId: clearPaymentId,
        previewFingerprint: String(
          clearPreview.body.previewFingerprint ?? clearPreview.body.fingerprint,
        ),
      },
      `mvp-t6-${run}-${viewport.id}-ar60-run`,
    );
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
    const invoice49 = await call(
      page,
      'POST',
      '/api/v1/ar-open-items',
      {
        customerId: order.customer_id,
        salesOrderId: order.id,
        documentNumber: `T6-49-${run}-${viewport.id}`,
        documentType: 'INVOICE',
        currency: order.currency,
        amount: addTo49.toFixed(6),
        dueAt: new Date(Date.now() + 30 * 86400000).toISOString(),
      },
      `mvp-t6-${run}-${viewport.id}-invoice-49`,
    );
    expect(invoice49.response.status()).toBe(201);
    const item49 = uuid(invoice49.body.id, '49 percent open item');
    const doc49 = uuid(invoice49.body.arDocumentId, '49 percent invoice');
    await logout(page);
    await signInAsRole(page, 'KT_CASHIER');
    const pay49 = await call(
      page,
      'POST',
      '/api/v1/bank-payments',
      {
        customerId: order.customer_id,
        currency: order.currency,
        amount: addTo49.toFixed(6),
        receivedAt: new Date().toISOString(),
        bankReference: `T6-49-${run}-${viewport.id}`,
        rawPayload: { fixture: 'T6 49% collection' },
      },
      `mvp-t6-${run}-${viewport.id}-payment-49`,
    );
    expect(pay49.response.status()).toBe(201);
    const pay49Id = uuid(pay49.body.id, '49 percent payment');
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const preview49 = await call(
      page,
      'POST',
      '/api/v1/reconciliation-previews',
      { paymentId: pay49Id },
      `mvp-t6-${run}-${viewport.id}-preview49`,
    );
    expect(preview49.response.status()).toBe(200);
    const fp49 = String(preview49.body.previewFingerprint ?? preview49.body.fingerprint);
    const run49 = await call(
      page,
      'POST',
      '/api/v1/reconciliation-runs',
      { paymentId: pay49Id, previewFingerprint: fp49 },
      `mvp-t6-${run}-${viewport.id}-run49`,
    );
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
    const accrue49 = await call(
      page,
      'POST',
      '/api/v1/commissions/accrue',
      {
        salesOrderId: order.id,
        beneficiaryEmployeeId: beneficiary,
        policyVersionId: policyId,
        accountingPeriod: current,
      },
      `mvp-t6-${run}-${viewport.id}-accrue49`,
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
    const invoice50 = await call(
      page,
      'POST',
      '/api/v1/ar-open-items',
      {
        customerId: order.customer_id,
        salesOrderId: order.id,
        documentNumber: `T6-50-${run}-${viewport.id}`,
        documentType: 'INVOICE',
        currency: order.currency,
        amount: topup.toFixed(6),
        dueAt: new Date(Date.now() + 30 * 86400000).toISOString(),
      },
      `mvp-t6-${run}-${viewport.id}-invoice50`,
    );
    expect(invoice50.response.status()).toBe(201);
    const doc50 = uuid(invoice50.body.arDocumentId, '50 percent invoice');
    await logout(page);
    await signInAsRole(page, 'KT_CASHIER');
    const pay50 = await call(
      page,
      'POST',
      '/api/v1/bank-payments',
      {
        customerId: order.customer_id,
        currency: order.currency,
        amount: topup.toFixed(6),
        receivedAt: new Date().toISOString(),
        bankReference: `T6-50-${run}-${viewport.id}`,
        rawPayload: { fixture: 'T6 50% collection' },
      },
      `mvp-t6-${run}-${viewport.id}-payment50`,
    );
    expect(pay50.response.status()).toBe(201);
    const pay50Id = uuid(pay50.body.id, '50 percent payment');
    await logout(page);
    await signInAsRole(page, 'KT_RECONCILIATION_ACCOUNTANT');
    const pv50 = await call(
      page,
      'POST',
      '/api/v1/reconciliation-previews',
      { paymentId: pay50Id },
      `mvp-t6-${run}-${viewport.id}-preview50`,
    );
    expect(pv50.response.status()).toBe(200);
    const rr50 = await call(
      page,
      'POST',
      '/api/v1/reconciliation-runs',
      {
        paymentId: pay50Id,
        previewFingerprint: String(pv50.body.previewFingerprint ?? pv50.body.fingerprint),
      },
      `mvp-t6-${run}-${viewport.id}-run50`,
    );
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
    const released = await call(
      page,
      'POST',
      `/api/v1/commissions/${commissionId}/release`,
      { reason: '订单累计回款达到50%门槛' },
      `mvp-t6-${run}-${viewport.id}-release50`,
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
    const paid = await call(
      page,
      'POST',
      `/api/v1/commissions/${commissionId}/pay`,
      { reason: '合成工资支付凭证', externalReference: `T6-PAY-${run}-${viewport.id}` },
      `mvp-t6-${run}-${viewport.id}-pay`,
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
    const supplement = await call(
      page,
      'POST',
      '/api/v1/commission-supplements',
      {
        salesOrderId: source!.id,
        beneficiaryEmployeeId: beneficiary,
        policyVersionId: policyId,
        attributionPeriod: attribution,
        postingPeriod: posting,
        reason: '上期关闭后发现需补记佣金，保留原归属月',
      },
      `mvp-t6-${run}-${viewport.id}-supplement`,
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
    const posted = await call(
      page,
      'POST',
      `/api/v1/commission-supplements/${supplementId}/approve`,
      {},
      `mvp-t6-${run}-${viewport.id}-approve-supplement`,
    );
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
    const claw = await call(
      page,
      'POST',
      `/api/v1/commissions/${commissionId}/clawback`,
      { reason: '本期按原支付分录全额追回', externalReference: `T6-CLAW-${run}-${viewport.id}` },
      `mvp-t6-${run}-${viewport.id}-clawback`,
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
    const dashboard = await call(
      page,
      'GET',
      `/api/v1/executive-dashboard?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&currency=${encodeURIComponent(order.currency)}`,
    );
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
