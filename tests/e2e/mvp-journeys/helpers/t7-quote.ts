import { expect, type Response } from '@playwright/test';
import type { JourneyRunContext, EvidenceAssertion } from '../../journey-driver';
import { journeyFixtures, signInAsRole } from '../../journey-driver';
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

async function observeQuoteSource(
  context: JourneyRunContext,
  pending: PendingQuote,
  receiptId: string,
): Promise<void> {
  const { page, recordStep, trackActorPage, viewport } = context;
  const browser = page.context().browser();
  if (!browser) throw new Error('T7 quote receipt requires an independent editor session');
  const editor = await browser.newContext({
    baseURL: new URL(page.url()).origin,
    viewport: { width: viewport.width, height: viewport.height },
  });
  try {
    const editorPage = await editor.newPage();
    trackActorPage(editorPage);
    const session = await signInAsRole(editorPage, 'KT_QUOTE_EDITOR');
    await editorPage.goto('/#/quotes');
    const quoteRow = editorPage.getByRole('row').filter({ hasText: pending.quoteNumber });
    await quoteRow.getByTestId('kt-quote-open').click();
    await expect(
      editorPage.getByRole('dialog', { name: `报价详情 · ${pending.quoteNumber} · 第 1 版` }),
    ).toBeVisible();
    const path = `/api/v1/quotes/${pending.revisionId}`;
    const read = editorPage.waitForResponse(
      (response) =>
        response.request().method() === 'GET' && new URL(response.url()).pathname === path,
    );
    await editorPage.evaluate(
      async ({ path, generation }) => {
        await fetch(path, { headers: { 'x-kingturf-session-generation': generation } });
      },
      { path, generation: session.generation },
    );
    const response = await read;
    expect(response.status()).toBe(200);
    const revision = (await response.json()) as { id?: unknown; quoteId?: unknown };
    expect(revision).toMatchObject({ id: pending.revisionId, quoteId: pending.quoteId });
    recordStep(
      'handoff.find-receipt',
      [
        {
          outcome: 'observed',
          actorRole: 'KT_QUOTE_EDITOR',
          objectId: pending.quoteId,
          requestId: responseCorrelation(response),
          statusCode: response.status(),
        },
      ],
      [
        assertion('receipt_targets_exact_T1_quote', pending.quoteId, text(revision.quoteId)),
        assertion('original_creation_audit_receipt_exists', true, uuidPattern.test(receiptId)),
      ],
    );
  } finally {
    await editor.close();
  }
}

/** Approves only the exact approval-required draft created by T1 in this run and viewport. */
export async function runT7QuoteApproval(context: JourneyRunContext): Promise<PendingQuote> {
  const { page, recordStep, viewport } = context;
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for T7 source verification');
  const database = await openJourneyOracleDatabase(connection, context);
  try {
    const fixture =
      journeyFixtures<Record<string, { companyId: string; salesOrderNumber: string }>>('T7')[
        viewport.id
      ];
    if (!fixture) throw new Error(`T7 ${viewport.id} source fixture is missing`);
    const source = await database.query<{
      quote_id: string;
      quote_number: string;
      revision_id: string;
      status: string;
      approval_required: boolean;
      passed: boolean;
      customer_id: string;
    }>(
      `SELECT q.id AS quote_id,q.quote_number,r.id AS revision_id,r.status,
              spe.approval_required,spe.passed,o.customer_id
         FROM sales_orders so
         JOIN quote_revisions signed ON signed.tenant_id=so.tenant_id AND signed.id=so.quote_revision_id
         JOIN quotes issued ON issued.tenant_id=signed.tenant_id AND issued.id=signed.quote_id
         JOIN opportunities o ON o.tenant_id=issued.tenant_id AND o.id=issued.opportunity_id
           AND o.customer_id=so.customer_id
         JOIN quotes q ON q.tenant_id=o.tenant_id AND q.opportunity_id=o.id
         JOIN quote_revisions r ON r.tenant_id=q.tenant_id AND r.quote_id=q.id
         JOIN sales_policy_evaluations spe ON spe.tenant_id=r.tenant_id AND spe.id=r.sales_policy_evaluation_id
        WHERE so.tenant_id=$1 AND so.order_number=$2 AND q.quote_number LIKE 'T1-T7-%'`,
      [fixture.companyId, fixture.salesOrderNumber],
    );
    expect(
      source.rows,
      'T7 must resolve exactly one T1 draft for the opportunity behind this viewport order',
    ).toHaveLength(1);
    const draft = source.rows[0];
    expect(draft).toMatchObject({ status: 'DRAFT', approval_required: true, passed: true });
    if (!draft) throw new Error('T1 T7 quote source was not found');
    const quoteNumber = draft.quote_number;
    const pending: PendingQuote = {
      quoteId: draft.quote_id,
      revisionId: draft.revision_id,
      quoteNumber,
      customerId: draft.customer_id,
    };

    await signInAsRole(page, 'KT_QUOTE_APPROVER');
    await page.goto('/#/quotes');
    const taskRead = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === 'GET' &&
        url.pathname === '/api/v1/quote-approval-tasks' &&
        url.searchParams.get('q') === quoteNumber
      );
    });
    await page.getByRole('searchbox', { name: '搜索待审批报价' }).fill(quoteNumber);
    await page
      .getByTestId('kt-quote-approval-queue')
      .getByRole('button', { name: '查询', exact: true })
      .click();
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

    const creationReceipt = await database.query<{ id: string }>(
      `SELECT id FROM audit_events
        WHERE organization_id=$1 AND action='quote.created' AND target_id=$2 AND outcome='SUCCESS'`,
      [fixture.companyId, pending.quoteId],
    );
    expect(
      creationReceipt.rows,
      'T1 quote creation must have its immutable audit receipt',
    ).toHaveLength(1);
    const quoteReceipt = creationReceipt.rows[0];
    if (!quoteReceipt) throw new Error('T1 quote creation receipt missing');
    expect(quoteReceipt.id).toMatch(uuidPattern);
    await observeQuoteSource(context, pending, quoteReceipt.id);

    const taskCard = page.getByTestId('kt-quote-approval-task').filter({ hasText: quoteNumber });
    await taskCard.getByTestId('kt-quote-approval-open').click();
    const approval = page.getByRole('dialog', { name: `报价详情 · ${quoteNumber} · 第 1 版` });
    await expect(approval).toBeVisible();
    await approval.getByRole('textbox', { name: /^审批意见/u }).fill('T7 独立岗位复核 T1 审批来源');
    const approveResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname ===
          `/api/v1/quote-revisions/${pending.revisionId}/approve`,
    );
    await approval.getByRole('button', { name: '确认批准', exact: true }).click();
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
        assertion('approved_exact_source_revision', pending.revisionId, text(approved.id)),
        assertion('revision_state', 'APPROVED', finalRevision.rows[0]?.status ?? ''),
      ],
    );
    return pending;
  } finally {
    await database.close();
  }
}
