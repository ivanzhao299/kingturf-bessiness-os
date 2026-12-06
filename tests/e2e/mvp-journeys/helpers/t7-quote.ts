import { randomUUID } from 'node:crypto';
import { expect, type BrowserContext, type Page, type Response } from '@playwright/test';
import type { JourneyRunContext, EvidenceAssertion } from '../../journey-driver';
import {
  journeyFixtures,
  roleCredentials,
  signInAsRole,
  signOutBeforeRoleHandoff,
} from '../../journey-driver';
import { openJourneyOracleDatabase } from './local-database';

export type PendingQuote = Readonly<{
  quoteId: string;
  revisionId: string;
  ownerId: string;
  quoteNumber: string;
  customerId: string;
  opportunityId: string;
  opportunityName: string;
  customerNumber: string;
  quoteTotal: string;
  currency: string;
  issuedSnapshotId: string;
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

type BrowserSession = Awaited<ReturnType<typeof signInAsRole>>;
type ApiResult = Readonly<{ status: number; body: unknown; requestId: string }>;

async function browserApi(
  page: Page,
  session: BrowserSession,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  payload?: Readonly<Record<string, unknown>>,
): Promise<ApiResult> {
  const response = await page.evaluate(
    async ({ generation, csrfToken, method, path, payload }) => {
      const headers: Record<string, string> = {
        'x-kingturf-session-generation': generation,
      };
      if (method !== 'GET') {
        headers['content-type'] = 'application/json';
        headers['x-kingturf-csrf'] = csrfToken;
      }
      const result = await fetch(path, {
        method,
        headers,
        credentials: 'include',
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      });
      const text = await result.text();
      return {
        status: result.status,
        body: text ? (JSON.parse(text) as unknown) : null,
        requestId: result.headers.get('x-correlation-id') ?? '',
      };
    },
    { generation: session.generation, csrfToken: session.csrfToken, method, path, payload },
  );
  expect(response.requestId, `${method} ${path} must carry a correlation ID`).toMatch(uuidPattern);
  return response;
}

async function quotePermissionMatrix(
  context: JourneyRunContext,
  database: Awaited<ReturnType<typeof openJourneyOracleDatabase>>,
  revisionId: string,
): Promise<void> {
  const browser = context.page.context().browser();
  if (!browser) throw new Error('D2 permission matrix requires a browser');
  const viewport = { width: context.viewport.width, height: context.viewport.height };
  const adminContext = await browser.newContext({
    baseURL: new URL(context.page.url()).origin,
    viewport,
  });
  const assignments: Array<{ employeeId: string; roleId: string }> = [];
  const pages: Array<{ context: BrowserContext; page: Page }> = [];
  let adminSession: BrowserSession | null = null;
  try {
    const adminPage = await adminContext.newPage();
    context.trackActorPage(adminPage);
    adminSession = await signInAsRole(adminPage, 'KT_IAM_ADMIN');
    const permissions = await database.query<{ id: string; capability: string }>(
      'SELECT id,capability FROM permissions WHERE capability=ANY($1::text[])',
      [['quote:approve', 'quote:read', 'workflow:decide']],
    );
    const permissionIds = new Map(permissions.rows.map((row) => [row.capability, row.id]));
    for (const capability of ['quote:approve', 'quote:read', 'workflow:decide'])
      expect(permissionIds.has(capability), `permission ${capability} must exist`).toBe(true);

    const employeeId = async (roleKey: string): Promise<string> => {
      const account = roleCredentials(roleKey);
      const result = await database.query<{ employee_id: string }>(
        'SELECT employee_id FROM identities WHERE login_name=$1',
        [account.login],
      );
      expect(result.rows, `${roleKey} test actor must exist`).toHaveLength(1);
      return result.rows[0]?.employee_id ?? '';
    };
    const quoteOwner = await database.query<{ owner_id: string }>(
      `SELECT o.owner_id FROM quote_revisions r
        JOIN quotes q ON q.id=r.quote_id AND q.tenant_id=r.tenant_id
        JOIN opportunities o ON o.id=q.opportunity_id AND o.tenant_id=q.tenant_id
       WHERE r.id=$1`,
      [revisionId],
    );
    expect(quoteOwner.rows).toHaveLength(1);
    const ownerId = quoteOwner.rows[0]?.owner_id ?? '';
    let selectedNarrowRole = 'KT_COMPLAINT_REGISTRAR';
    for (const candidate of [
      'KT_COMPLAINT_REGISTRAR',
      'KT_COMPLAINT_COORDINATOR',
      'KT_QUALITY_INVESTIGATOR',
      'KT_LEGAL_CASE_MANAGER',
    ]) {
      if ((await employeeId(candidate)) !== ownerId) {
        selectedNarrowRole = candidate;
        break;
      }
    }
    expect(
      await employeeId(selectedNarrowRole),
      'narrow-scope test actor must not own the pending quote',
    ).not.toBe(ownerId);
    const fieldRoleKey = (
      await Promise.all(
        ['KT_LEAD_OPERATOR', 'KT_OPPORTUNITY_OWNER'].map(async (roleKey) => ({
          roleKey,
          employeeId: await employeeId(roleKey),
        })),
      )
    ).find((candidate) => candidate.employeeId === ownerId)?.roleKey;
    expect(fieldRoleKey, 'a seeded T1 owner role must own the approval quote').toBeTruthy();
    if (!fieldRoleKey) throw new Error('T1 quote owner is not bound to an expected seeded role');
    const role = async (
      suffix: string,
      actorRole: string,
      grants: readonly Readonly<{
        capability: 'quote:approve' | 'quote:read' | 'workflow:decide';
        scopes: readonly string[];
        fields?: readonly string[];
      }>[],
    ): Promise<void> => {
      const created = await browserApi(
        adminPage,
        adminSession as BrowserSession,
        'POST',
        '/api/v1/roles',
        {
          code: `E2E-LOCAL-D2-${randomUUID().slice(0, 8)}-${suffix}`,
          name: `D2浏览器权限验收 ${suffix}`,
        },
      );
      expect(created.status, 'test role must be created through normal role API').toBe(201);
      const roleId = String((created.body as { id?: unknown }).id ?? '');
      expect(roleId).toMatch(uuidPattern);
      for (const grant of grants) {
        const granted = await browserApi(
          adminPage,
          adminSession as BrowserSession,
          'POST',
          '/api/v1/grants',
          {
            roleId,
            permissionId: permissionIds.get(grant.capability),
            scopes: grant.scopes,
            ...(grant.fields === undefined ? {} : { fields: grant.fields }),
          },
        );
        expect(granted.status, `test ${grant.capability} grant must use the normal API`).toBe(204);
      }
      const targetEmployeeId = await employeeId(actorRole);
      const assigned = await browserApi(
        adminPage,
        adminSession as BrowserSession,
        'POST',
        '/api/v1/assignments',
        {
          employeeId: targetEmployeeId,
          roleId,
        },
      );
      expect(assigned.status, 'test capability must use the normal role assignment API').toBe(204);
      assignments.push({ employeeId: targetEmployeeId, roleId });
    };
    await role('QUOTE_ONLY', 'KT_SYSTEM_AUDITOR', [
      { capability: 'quote:approve', scopes: ['COMPANY'] },
    ]);
    await role('WORKFLOW_ONLY', 'KT_EXECUTIVE_VIEWER', [
      { capability: 'workflow:decide', scopes: ['COMPANY'] },
    ]);
    await role('BOTH_WORKFLOW', 'KT_QUOTE_APPROVER', [
      { capability: 'workflow:decide', scopes: ['COMPANY'] },
    ]);
    await role('NARROW_APPROVE', selectedNarrowRole, [
      { capability: 'quote:approve', scopes: ['COMPANY'] },
    ]);
    await role('NARROW_READ', selectedNarrowRole, [
      {
        capability: 'quote:read',
        scopes: ['SELF'],
        fields: ['quoteNumber', 'revision', 'status'],
      },
    ]);
    await role('FIELD_APPROVE', fieldRoleKey, [
      { capability: 'quote:approve', scopes: ['COMPANY'] },
    ]);
    await role('FIELD_READ', fieldRoleKey, [
      {
        capability: 'quote:read',
        scopes: ['SELF'],
        fields: ['quoteNumber', 'revision', 'status'],
      },
    ]);

    const getQuoteSource = async (
      roleKey: string,
      expectedDetail: boolean,
      expectWorkflow: boolean,
    ): Promise<Readonly<{
      response: Response;
      employeeId: string;
      quoteStatus: number | null;
      workflowStatus: number | null;
      quoteRendered: boolean;
      noDetailFeedback: boolean;
      workflowRendered: boolean;
      deniedQuoteStatus: number | null;
      deniedErrorCode: string | null;
      exactDetailStatus: number | null;
      projectionFieldCount: number | null;
      approvalCommandCount: number;
      approvalFormOpened: boolean;
    }>> => {
      const browserContext = await browser.newContext({
        baseURL: new URL(context.page.url()).origin,
        viewport,
      });
      const page = await browserContext.newPage();
      context.trackActorPage(page);
      pages.push({ context: browserContext, page });
      const seen = new Map<string, Response>();
      page.on('response', (response) => {
        const path = new URL(response.url()).pathname;
        if (
          [
            '/api/v1/quote-approval-tasks',
            '/api/v1/workflow-tasks',
            '/api/v1/auth/session',
          ].includes(path)
        )
          seen.set(path, response);
      });
      const session = await signInAsRole(page, roleKey);
      await page.goto('/#/governance/tasks');
      await page.waitForLoadState('networkidle');
      const quoteResponse = seen.get('/api/v1/quote-approval-tasks') ?? null;
      const workflowResponse = seen.get('/api/v1/workflow-tasks') ?? null;
      const quoteRendered = (await page.getByTestId('kt-my-work-quotes').count()) > 0;
      const workflowRendered =
        (await page.getByRole('searchbox', { name: '搜索本人或所属角色的审批任务' }).count()) > 0;
      let exactDetailStatus: number | null = null;
      let projectionFieldCount: number | null = null;
      let approvalCommandCount = 0;
      let approvalFormOpened = false;
      let noDetailFeedback = false;
      if (expectedDetail) {
        await expect(page.getByTestId('kt-my-work-quotes')).toBeVisible();
        const canReadQuote = ['KT_QUOTE_APPROVER', selectedNarrowRole, fieldRoleKey].includes(
          roleKey,
        );
        await expect(page.getByTestId('kt-my-work-open-quote')).toHaveCount(canReadQuote ? 1 : 0);
        if (roleKey === 'KT_SYSTEM_AUDITOR') {
          await expect(page.getByTestId('kt-my-work-quotes')).toContainText('没有报价详情读取权限');
          noDetailFeedback = true;
        }
      }
      if (expectWorkflow)
        await expect(
          page.getByRole('searchbox', { name: '搜索本人或所属角色的审批任务' }),
        ).toBeVisible();
      else
        await expect(
          page.getByRole('searchbox', { name: '搜索本人或所属角色的审批任务' }),
        ).toHaveCount(0);
      if (roleKey === selectedNarrowRole) {
        page.on('request', (request) => {
          if (
            request.method() === 'POST' &&
            new URL(request.url()).pathname === `/api/v1/quote-revisions/${revisionId}/approve`
          )
            approvalCommandCount += 1;
        });
        expect(quoteResponse?.status()).toBe(200);
        const body = (await quoteResponse?.json()) as { items?: Record<string, unknown>[] };
        const summary = body.items?.find((item) => item.id === revisionId);
        expect(summary).toMatchObject({ id: revisionId, status: 'DRAFT' });
        expect(summary).not.toHaveProperty('customerName');
        expect(summary).not.toHaveProperty('opportunityName');
        const detailResponsePromise = page.waitForResponse(
          (response) =>
            response.request().method() === 'GET' &&
            new URL(response.url()).pathname === `/api/v1/quotes/${revisionId}`,
        );
        await page.getByTestId('kt-my-work-open-quote').click();
        const detailResponse = await detailResponsePromise;
        exactDetailStatus = detailResponse.status();
        expect(exactDetailStatus).toBe(404);
        await expect(page.getByRole('alert')).toContainText('无法读取该报价');
        expect(await page.getByRole('dialog').count()).toBe(0);
        expect(approvalCommandCount).toBe(0);
        expect(
          seen.size,
          'narrow-read source should show an actionable summary but no rich quote object',
        ).toBeGreaterThan(0);
      }
      if (roleKey === fieldRoleKey) {
        const detailResponsePromise = page.waitForResponse(
          (response) =>
            response.request().method() === 'GET' &&
            new URL(response.url()).pathname === `/api/v1/quotes/${revisionId}`,
        );
        const approveCommands: string[] = [];
        page.on('request', (request) => {
          if (
            request.method() === 'POST' &&
            new URL(request.url()).pathname === `/api/v1/quote-revisions/${revisionId}/approve`
          )
            approveCommands.push(request.url());
        });
        await page.getByTestId('kt-my-work-open-quote').click();
        const detailResponse = await detailResponsePromise;
        exactDetailStatus = detailResponse.status();
        expect(exactDetailStatus).toBe(200);
        const detail = (await detailResponse.json()) as Record<string, unknown>;
        const keys = Object.keys(detail).sort();
        projectionFieldCount = keys.length;
        expect(keys).toEqual(['id', 'quoteNumber', 'revision', 'status']);
        expect(detail).toMatchObject({ id: revisionId, status: 'DRAFT' });
        await expect(page.getByRole('alert')).toContainText('字段不足');
        approvalFormOpened = (await page.getByRole('dialog').count()) > 0;
        expect(approvalFormOpened).toBe(false);
        expect(approveCommands).toEqual([]);
        approvalCommandCount = approveCommands.length;
      }
      let deniedQuoteStatus: number | null = null;
      let deniedErrorCode: string | null = null;
      let evidenceResponse = expectWorkflow ? workflowResponse : quoteResponse;
      if (roleKey === 'KT_CUSTOMER_STEWARD') {
        expect(quoteResponse, 'neither-role navigation must not request quote tasks').toBeNull();
        expect(workflowResponse, 'neither-role navigation must not request workflow tasks').toBeNull();
        // Probe the protected read explicitly after observing the no-capability page. This
        // provides real HTTP evidence without confusing auth/session traffic with a task source.
        const denied = await browserApi(
          page,
          session,
          'GET',
          '/api/v1/quote-approval-tasks?view=summary',
        );
        deniedQuoteStatus = denied.status;
        const deniedBody = denied.body as { error?: { code?: unknown } } | null;
        deniedErrorCode =
          typeof deniedBody?.error?.code === 'string' ? deniedBody.error.code.toUpperCase() : null;
        expect(deniedErrorCode, 'denied quote task source must expose its domain error code').toBe(
          'FORBIDDEN',
        );
        expect(denied.status, 'neither-role quote task endpoint must deny access').toBe(403);
        evidenceResponse = seen.get('/api/v1/quote-approval-tasks') ?? null;
        expect(evidenceResponse?.status()).toBe(denied.status);
      }
      if (roleKey === 'KT_EXECUTIVE_VIEWER') {
        expect(quoteResponse, 'workflow-only navigation must not request quote tasks').toBeNull();
        expect(workflowResponse, 'workflow-only role must load its workflow source').not.toBeNull();
      }
      if (roleKey === 'KT_SYSTEM_AUDITOR')
        expect(workflowResponse, 'quote-only navigation must not request workflow tasks').toBeNull();
      if (!evidenceResponse) throw new Error(`${roleKey} did not issue its authorized source request`);
      await page.goto('/#/governance');
      if (expectWorkflow) await expect(page.getByText('工作流待办', { exact: true })).toBeVisible();
      else await expect(page.getByText('工作流待办', { exact: true })).toHaveCount(0);
      if (expectedDetail)
        await expect(page.getByText('报价审批待办', { exact: true })).toBeVisible();
      else await expect(page.getByText('报价审批待办', { exact: true })).toHaveCount(0);
      return {
        response: evidenceResponse,
        employeeId: session.employeeId,
        quoteStatus: quoteResponse?.status() ?? null,
        workflowStatus: workflowResponse?.status() ?? null,
        quoteRendered,
        noDetailFeedback,
        workflowRendered,
        deniedQuoteStatus,
        deniedErrorCode,
        exactDetailStatus,
        projectionFieldCount,
        approvalCommandCount,
        approvalFormOpened,
      };
    };

    const quoteOnly = await getQuoteSource('KT_SYSTEM_AUDITOR', true, false);
    const workflowOnly = await getQuoteSource('KT_EXECUTIVE_VIEWER', false, true);
    const both = await getQuoteSource('KT_QUOTE_APPROVER', true, true);
    const neither = await getQuoteSource('KT_CUSTOMER_STEWARD', false, false);
    const narrowRead = await getQuoteSource(selectedNarrowRole, true, false);
    const fieldLimited = await getQuoteSource(fieldRoleKey, true, false);
    for (const [label, item] of [
      ['quote-only', quoteOnly],
      ['workflow-only', workflowOnly],
      ['both', both],
      ['neither', neither],
      ['narrow-read-scope', narrowRead],
      ['field-limited-read', fieldLimited],
    ] as const)
      expect(item.response, `${label} browser source result must be observed`).toBeTruthy();
    const outcomes = [
      ['KT_SYSTEM_AUDITOR', quoteOnly],
      ['KT_EXECUTIVE_VIEWER', workflowOnly],
      ['KT_QUOTE_APPROVER', both],
      ['KT_CUSTOMER_STEWARD', neither],
      [selectedNarrowRole, narrowRead],
      [fieldRoleKey, fieldLimited],
    ] as const;
    context.recordStep(
      'task-source.permission-matrix',
      outcomes.map(([actorRole, item]) =>
        actorRole === 'KT_CUSTOMER_STEWARD'
          ? {
              outcome: 'rejected' as const,
              actorRole,
              objectId: item.employeeId,
              requestId: responseCorrelation(item.response as Response),
              statusCode: item.response.status(),
              errorCode: item.deniedErrorCode ?? '',
            }
          : {
              outcome: 'observed' as const,
              actorRole,
              objectId: item.employeeId,
              requestId: responseCorrelation(item.response as Response),
              statusCode: item.response.status(),
            },
      ),
      [
        assertion('quote_only_quote_task_http_status', 200, quoteOnly.quoteStatus),
        assertion('quote_only_workflow_request_absent', null, quoteOnly.workflowStatus),
        assertion('quote_only_quote_task_rendered', true, quoteOnly.quoteRendered),
        assertion('quote_only_explicit_no_detail_feedback', true, quoteOnly.noDetailFeedback),
        assertion('workflow_only_workflow_http_status', 200, workflowOnly.workflowStatus),
        assertion('workflow_only_quote_request_absent', null, workflowOnly.quoteStatus),
        assertion('workflow_only_quote_task_rendered', false, workflowOnly.quoteRendered),
        assertion('both_quote_task_http_status', 200, both.quoteStatus),
        assertion('both_workflow_http_status', 200, both.workflowStatus),
        assertion('neither_quote_navigation_request_absent', null, neither.quoteStatus),
        assertion('neither_workflow_navigation_request_absent', null, neither.workflowStatus),
        assertion('neither_quote_task_explicit_denial', 403, neither.deniedQuoteStatus),
        assertion('neither_quote_task_rendered', false, neither.quoteRendered),
        assertion(
          'narrow_read_scope_denies_exact_quote_detail_without_command',
          404,
          narrowRead.exactDetailStatus,
        ),
        assertion('narrow_scope_no_decision_command', 0, narrowRead.approvalCommandCount),
        assertion(
          'narrow_field_projection_returns_only_granted_quote_fields',
          4,
          fieldLimited.projectionFieldCount,
        ),
        assertion('field_limited_exact_detail_http_status', 200, fieldLimited.exactDetailStatus),
        assertion(
          'field_limited_context_blocks_approval_form',
          false,
          fieldLimited.approvalFormOpened,
        ),
        assertion('field_limited_no_decision_command', 0, fieldLimited.approvalCommandCount),
      ],
    );
  } finally {
    const cleanupPage = adminContext.pages()[0];
    if (cleanupPage && adminSession) {
      try {
        for (const assignment of assignments.reverse()) {
          const result = await browserApi(
            cleanupPage,
            adminSession,
            'DELETE',
            '/api/v1/assignments',
            assignment,
          );
          expect(result.status, 'temporary matrix assignment must be removed').toBe(204);
        }
      } finally {
        await Promise.all(pages.map(({ context: pageContext }) => pageContext.close()));
        await adminContext.close();
      }
    } else {
      await Promise.all(pages.map(({ context: pageContext }) => pageContext.close()));
      await adminContext.close();
    }
  }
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
      owner_id: string;
      customer_id: string;
      opportunity_id: string;
      opportunity_name: string;
      customer_number: string;
      quote_total: string;
      currency: string;
    }>(
      `SELECT q.id AS quote_id,q.quote_number,r.id AS revision_id,r.status,
              spe.approval_required,spe.passed,o.owner_id,o.customer_id,o.id AS opportunity_id,
              o.name AS opportunity_name,c.customer_number,r.total::text AS quote_total,r.currency
         FROM sales_orders so
         JOIN quote_revisions signed ON signed.tenant_id=so.tenant_id AND signed.id=so.quote_revision_id
         JOIN quotes issued ON issued.tenant_id=signed.tenant_id AND issued.id=signed.quote_id
         JOIN opportunities o ON o.tenant_id=issued.tenant_id AND o.id=issued.opportunity_id
           AND o.customer_id=so.customer_id
         JOIN quotes q ON q.tenant_id=o.tenant_id AND q.opportunity_id=o.id
         JOIN quote_revisions r ON r.tenant_id=q.tenant_id AND r.quote_id=q.id
         JOIN sales_policy_evaluations spe ON spe.tenant_id=r.tenant_id AND spe.id=r.sales_policy_evaluation_id
         JOIN customers c ON c.tenant_id=o.tenant_id AND c.id=o.customer_id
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
      ownerId: draft.owner_id,
      quoteNumber,
      customerId: draft.customer_id,
      opportunityId: draft.opportunity_id,
      opportunityName: draft.opportunity_name,
      customerNumber: draft.customer_number,
      quoteTotal: draft.quote_total,
      currency: draft.currency.trim(),
      issuedSnapshotId: '',
    };

    await signInAsRole(page, 'KT_QUOTE_APPROVER');
    await page.goto('/#/governance/tasks');
    await expect(page.getByTestId('kt-my-work-quotes')).toBeVisible();
    const taskRead = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === 'GET' &&
        url.pathname === '/api/v1/quote-approval-tasks' &&
        url.searchParams.get('q') === quoteNumber
      );
    });
    await page.getByRole('searchbox', { name: '搜索报价审批' }).fill(quoteNumber);
    await page
      .getByTestId('kt-my-work-quotes')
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
      quoteNumber,
      revision: 1,
      status: 'DRAFT',
    });
    expect(task).not.toHaveProperty('quoteId');
    expect(task).not.toHaveProperty('customerName');
    expect(task).not.toHaveProperty('opportunityName');
    expect(task).not.toHaveProperty('total');
    const taskRequestId = responseCorrelation(taskResponse);
    await expect(
      page.getByTestId('kt-my-work-quote-task').filter({ hasText: quoteNumber }),
    ).toHaveCount(1);
    const taskCard = page.getByTestId('kt-my-work-quote-task').filter({ hasText: quoteNumber });
    const taskLink = taskCard.getByTestId('kt-my-work-open-quote');
    await expect(taskLink).toHaveAttribute(
      'href',
      `#/quotes?approval=${encodeURIComponent(pending.revisionId)}`,
    );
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
      [
        assertion('queue_contains_exact_T1_revision', pending.revisionId, text(task?.id)),
        assertion(
          'unified_task_deep_link_targets_exact_revision',
          `#/quotes?approval=${pending.revisionId}`,
          (await taskLink.getAttribute('href')) ?? '',
        ),
      ],
    );
    await quotePermissionMatrix(context, database, pending.revisionId);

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

    const exactRead = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === `/api/v1/quotes/${pending.revisionId}`,
    );
    await taskLink.click();
    await expect(page).toHaveURL(new RegExp(`#/quotes\\?approval=${pending.revisionId}`, 'u'));
    const approval = page.getByRole('dialog', { name: `报价详情 · ${quoteNumber} · 第 1 版` });
    await expect(approval).toBeVisible();
    const exactRevision = await exactRead;
    expect(exactRevision.status()).toBe(200);
    const exactRevisionBody = (await exactRevision.json()) as Record<string, unknown>;
    expect(exactRevisionBody).toMatchObject({
      id: pending.revisionId,
      quoteId: pending.quoteId,
      quoteNumber,
      revision: 1,
      status: 'DRAFT',
    });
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
    await page.goto('/#/governance/tasks');
    await expect(page.getByTestId('kt-my-work-quotes')).toBeVisible();
    const refreshedTasks = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === 'GET' &&
        url.pathname === '/api/v1/quote-approval-tasks' &&
        url.searchParams.get('q') === quoteNumber
      );
    });
    await page.getByRole('searchbox', { name: '搜索报价审批' }).fill(quoteNumber);
    await page
      .getByTestId('kt-my-work-quotes')
      .getByRole('button', { name: '查询', exact: true })
      .click();
    const refreshedResponse = await refreshedTasks;
    expect(refreshedResponse.status()).toBe(200);
    const refreshedBody = (await refreshedResponse.json()) as {
      items?: readonly Record<string, unknown>[];
      total?: number;
    };
    expect(refreshedBody.total).toBe(0);
    expect(refreshedBody.items ?? []).not.toContainEqual(
      expect.objectContaining({ id: pending.revisionId }),
    );
    await expect(
      page.getByTestId('kt-my-work-quote-task').filter({ hasText: quoteNumber }),
    ).toHaveCount(0);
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
        assertion(
          'task_refresh_removes_approved_revision',
          true,
          (refreshedBody.items ?? []).every((item) => item.id !== pending.revisionId),
        ),
      ],
    );

    await signOutBeforeRoleHandoff(page);
    await signInAsRole(page, 'KT_QUOTE_ISSUER');
    await page.goto('/#/quotes');
    const quoteRow = page.getByRole('row').filter({ hasText: quoteNumber });
    await quoteRow.getByTestId('kt-quote-open').click();
    await expect(
      page.getByRole('dialog', { name: `报价详情 · ${quoteNumber} · 第 1 版` }),
    ).toBeVisible();
    const issuePath = `/api/v1/quote-revisions/${pending.revisionId}/issue`;
    const issueResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === issuePath,
    );
    await page.getByTestId('kt-quote-issue').click();
    await page.getByRole('button', { name: '确认签发', exact: true }).click();
    const issueResponse = await issueResponsePromise;
    expect(issueResponse.status()).toBe(200);
    const issueRequestId = responseCorrelation(issueResponse);
    const snapshot = await database.query<{ id: string; quote_revision_id: string }>(
      'SELECT id,quote_revision_id FROM quote_issued_snapshots WHERE quote_revision_id=$1',
      [pending.revisionId],
    );
    expect(snapshot.rows).toHaveLength(1);
    const snapshotId = snapshot.rows[0]?.id;
    if (!snapshotId) throw new Error('issued quote snapshot missing');
    const issuedReceipt = await database.query<{ id: string }>(
      `SELECT id FROM audit_events
        WHERE action='quote.issued' AND target_id=$1 AND correlation_id=$2 AND outcome='SUCCESS'`,
      [pending.quoteId, issueRequestId],
    );
    expect(issuedReceipt.rows).toHaveLength(1);
    const issuedEvent = issuedReceipt.rows[0];
    if (!issuedEvent) throw new Error('issued quote audit receipt missing');
    recordStep(
      'quote.issue-approved-task',
      [
        {
          outcome: 'committed',
          actorRole: 'KT_QUOTE_ISSUER',
          objectId: pending.revisionId,
          requestId: issueRequestId,
          statusCode: issueResponse.status(),
          receiptId: issuedEvent.id,
        },
      ],
      [
        assertion(
          'issued_snapshot_is_pinned_to_approved_revision',
          pending.revisionId,
          snapshot.rows[0]?.quote_revision_id ?? '',
        ),
        assertion('issued_snapshot_is_persisted', true, snapshot.rows.length === 1),
      ],
    );
    await page.getByRole('dialog').getByRole('button', { name: '关闭详情' }).click();
    return { ...pending, issuedSnapshotId: snapshotId };
  } finally {
    await database.close();
  }
}
