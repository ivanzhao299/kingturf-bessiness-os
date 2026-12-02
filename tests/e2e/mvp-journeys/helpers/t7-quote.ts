import { expect, type Response } from '@playwright/test';
import type { JourneyRunContext, EvidenceAssertion } from '../../journey-driver';
import { signInAsRole } from '../../journey-driver';
import { openJourneyOracleDatabase } from './local-database';

export type PendingQuote = Readonly<{
  quoteId: string;
  revisionId: string;
  quoteNumber: string;
  customerId: string;
}>;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

const assertion = (
  name: string,
  expected: string | number | boolean | null,
  actual: string | number | boolean | null,
): EvidenceAssertion => ({ name, expected, actual });

function responseCorrelation(response: Response): string {
  const value = response.headers()['x-correlation-id'];
  expect(value, 'T7 quote task response must carry a correlation ID').toMatch(uuidPattern);
  return String(value);
}

/** Approves only the exact approval-required draft created by T1 in this run and viewport. */
export async function runT7QuoteApproval(context: JourneyRunContext): Promise<PendingQuote> {
  const { page, recordStep, viewport } = context;
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for T7 source verification');
  const database = await openJourneyOracleDatabase(connection, context);
  try {
    const runId = (process.env.MVP_JOURNEY_RUN_ID ?? '').replace(/[^A-Za-z0-9]/gu, '').slice(-12);
    if (!runId) throw new Error('MVP_JOURNEY_RUN_ID is required for exact T7 source identity');
    const quoteNumber = `T1-T7-${runId}-${viewport.id}`;
    const source = await database.query<{
      quote_id: string;
      revision_id: string;
      status: string;
      approval_required: boolean;
      passed: boolean;
      customer_id: string;
      opportunity_id: string;
    }>(
      `SELECT q.id AS quote_id,r.id AS revision_id,r.status,spe.approval_required,spe.passed,
              q.customer_id,q.opportunity_id
         FROM quotes q JOIN quote_revisions r ON r.tenant_id=q.tenant_id AND r.quote_id=q.id
         JOIN opportunities o ON o.tenant_id=q.tenant_id AND o.id=q.opportunity_id
         JOIN sales_policy_evaluations spe ON spe.tenant_id=r.tenant_id AND spe.id=r.sales_policy_evaluation_id
        WHERE q.quote_number=$1`,
      [quoteNumber],
    );
    expect(
      source.rows,
      'T7 must resolve exactly the quote number created by this T1 run',
    ).toHaveLength(1);
    const draft = source.rows[0];
    expect(draft).toMatchObject({ status: 'DRAFT', approval_required: true, passed: true });
    if (!draft) throw new Error('T1 T7 quote source was not found');
    const pending: PendingQuote = {
      quoteId: draft.quote_id,
      revisionId: draft.revision_id,
      quoteNumber,
      customerId: draft.customer_id,
    };

    await signInAsRole(page, 'KT_QUOTE_APPROVER');
    const taskRead = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === '/api/v1/quote-approval-tasks',
    );
    await page.goto('/#/quotes');
    const taskResponse = await taskRead;
    expect(taskResponse.status()).toBe(200);
    const taskBody = (await taskResponse.json()) as { items?: Record<string, unknown>[] };
    const tasks = Array.isArray(taskBody.items) ? taskBody.items : [];
    const task = tasks.find((item) => item.id === pending.revisionId);
    expect(task, 'T1 pending quote must appear as an actual source task').toBeTruthy();
    expect(task).toMatchObject({
      id: pending.revisionId,
      quoteId: pending.quoteId,
      quoteNumber,
      status: 'DRAFT',
      approvalRequired: true,
    });
    const taskRequestId = responseCorrelation(taskResponse);
    await expect(
      page.getByTestId('kt-quote-approval-task').filter({ hasText: quoteNumber }),
    ).toHaveCount(1);
    recordStep(
      'navigation.open-task',
      [
        {
          outcome: 'observed',
          actorRole: 'KT_QUOTE_APPROVER',
          objectId: pending.revisionId,
          requestId: taskRequestId,
          statusCode: 200,
        },
      ],
      [assertion('queue_contains_exact_T1_revision', pending.revisionId, text(task?.id))],
    );

    const creationReceipt = await database.query<{ id: string; correlation_id: string }>(
      `SELECT id,correlation_id FROM audit_events
        WHERE action='quote.created' AND target_id=$1 AND outcome='SUCCESS'`,
      [pending.quoteId],
    );
    expect(
      creationReceipt.rows,
      'T1 quote creation must have its immutable audit receipt',
    ).toHaveLength(1);
    const quoteReceipt = creationReceipt.rows[0];
    if (!quoteReceipt) throw new Error('T1 quote creation receipt missing');
    expect(quoteReceipt.correlation_id).toMatch(uuidPattern);
    recordStep(
      'handoff.find-receipt',
      [
        {
          outcome: 'observed',
          actorRole: 'KT_QUOTE_EDITOR',
          objectId: pending.quoteId,
          requestId: quoteReceipt.correlation_id,
          statusCode: 200,
          receiptId: quoteReceipt.id,
        },
      ],
      [assertion('receipt_targets_exact_T1_quote', pending.quoteId, pending.quoteId)],
    );

    const taskCard = page.getByTestId('kt-quote-approval-task').filter({ hasText: quoteNumber });
    await taskCard.getByTestId('kt-quote-approval-open').click();
    await expect(page.getByTestId('kt-quote-detail')).toContainText(quoteNumber);
    await expect(page.getByTestId('kt-quote-approve')).toBeVisible();
    await page.getByTestId('kt-quote-approve').click();
    await page.getByLabel('审批意见').fill('T7 独立岗位复核 T1 审批来源');
    const approveResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname ===
          `/api/v1/quote-revisions/${pending.revisionId}/approve`,
    );
    await page.getByRole('button', { name: '确认批准', exact: true }).click();
    const approveResponse = await approveResponsePromise;
    expect(approveResponse.status()).toBe(200);
    const approved = (await approveResponse.json()) as { id?: unknown; status?: unknown };
    expect(approved).toMatchObject({ id: pending.revisionId, status: 'APPROVED' });
    const requestId = responseCorrelation(approveResponse);
    const approvalReceipt = await database.query<{ id: string; actor_id: string }>(
      `SELECT id,actor_id FROM audit_events
        WHERE action='quote.decided' AND target_id=$1 AND correlation_id=$2 AND outcome='SUCCESS'`,
      [pending.quoteId, requestId],
    );
    expect(approvalReceipt.rows, 'approval must return one immutable audit receipt').toHaveLength(
      1,
    );
    const finalRevision = await database.query<{ status: string }>(
      'SELECT status FROM quote_revisions WHERE id=$1',
      [pending.revisionId],
    );
    expect(finalRevision.rows).toEqual([{ status: 'APPROVED' }]);
    const approvalEvent = approvalReceipt.rows[0];
    if (!approvalEvent) throw new Error('T7 quote approval receipt missing');
    recordStep(
      'quote.approve-source-task',
      [
        {
          outcome: 'committed',
          actorRole: 'KT_QUOTE_APPROVER',
          objectId: pending.revisionId,
          requestId,
          statusCode: 200,
          receiptId: approvalEvent.id,
        },
      ],
      [
        assertion('approved_exact_source_revision', pending.revisionId, pending.revisionId),
        assertion('revision_state', 'APPROVED', finalRevision.rows[0]?.status ?? ''),
      ],
    );
    return pending;
  } finally {
    await database.close();
  }
}

/** Resolves the released sales order created by the exact T1 run/viewport for document issuance. */
export async function findT1ReleasedSalesOrder(context: JourneyRunContext): Promise<string> {
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for T7 order handoff');
  const database = await openJourneyOracleDatabase(connection, context);
  try {
    const runId = (process.env.MVP_JOURNEY_RUN_ID ?? '').replace(/[^A-Za-z0-9]/gu, '').slice(-12);
    if (!runId) throw new Error('MVP_JOURNEY_RUN_ID is required for exact T1 order identity');
    const orderNumber = `SO-T1-${runId}-${context.viewport.id}`;
    const order = await database.query<{ id: string; status: string; quote_revision_id: string }>(
      `SELECT id,status,quote_revision_id FROM sales_orders WHERE order_number=$1`,
      [orderNumber],
    );
    expect(order.rows, 'T7 must resolve the exact released T1 sales order').toHaveLength(1);
    expect(order.rows[0]?.status).toBe('RELEASED');
    expect(order.rows[0]?.quote_revision_id).toMatch(uuidPattern);
    return String(order.rows[0]?.id);
  } finally {
    await database.close();
  }
}
