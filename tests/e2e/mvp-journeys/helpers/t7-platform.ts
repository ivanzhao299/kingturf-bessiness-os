import { expect, type APIResponse, type Response } from '@playwright/test';
import type {
  EvidenceAssertion,
  EvidenceObservation,
  JourneyRunContext,
} from '../../journey-driver';
import { roleCredentials, signInAsRole } from '../../journey-driver';
import { openJourneyOracleDatabase } from './local-database';

type QueuedDocument = Readonly<{
  quoteId: string;
  quoteRevisionId: string;
  customerId: string;
  documentId: string;
  title: string;
  receiptId: string;
}>;
type T7Fixture = Readonly<{
  companyId: string;
  revokeeEmployeeId: string;
  unaffectedEmployeeId: string;
}>;
type OracleDatabase = Readonly<{
  query: (sql: string, values?: readonly unknown[]) => Promise<{ rows: Record<string, string>[] }>;
  close: () => Promise<void>;
}>;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const assertion = (
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
): EvidenceAssertion => ({ name, expected, actual });

function correlation(response: Response | APIResponse): string {
  const value = response.headers()['x-correlation-id'];
  expect(value, 'T7 platform requests must carry a correlation ID').toMatch(uuidPattern);
  return String(value);
}

function observed(
  outcome: EvidenceObservation['outcome'],
  actorRole: string,
  objectId: string,
  requestId: string,
  statusCode: number,
  receiptId?: string,
  errorCode?: string,
): EvidenceObservation {
  return {
    outcome,
    actorRole,
    objectId,
    requestId,
    statusCode,
    ...(receiptId === undefined ? {} : { receiptId }),
    ...(errorCode === undefined ? {} : { errorCode }),
  };
}

function fixtureFor(viewportId: string): T7Fixture {
  const parsed = JSON.parse(process.env.MVP_JOURNEY_FIXTURE_DATA ?? '{}') as Record<
    string,
    Record<string, unknown>
  >;
  const fixture = parsed.T7;
  const viewport = fixture?.[viewportId] as Record<string, unknown> | undefined;
  if (!viewport) throw new Error(`T7 platform fixture for ${viewportId} is missing`);
  const companyId = viewport.companyId;
  const revokeeEmployeeId = viewport.revokeeEmployeeId;
  const unaffectedEmployeeId = viewport.unaffectedEmployeeId;
  if (
    typeof companyId !== 'string' ||
    typeof revokeeEmployeeId !== 'string' ||
    typeof unaffectedEmployeeId !== 'string'
  )
    throw new Error('T7 authorization fixture employee IDs are missing');
  expect(companyId).toMatch(uuidPattern);
  return { companyId, revokeeEmployeeId, unaffectedEmployeeId };
}

async function auditReceipt(
  database: OracleDatabase,
  action: string,
  objectId: string,
  requestId: string,
): Promise<string> {
  const result = await database.query(
    `SELECT id FROM audit_events WHERE action=$1 AND target_id=$2
      AND correlation_id=$3 AND outcome='SUCCESS'`,
    [action, objectId, requestId],
  );
  expect(result.rows, `${action} must write one immutable audit receipt`).toHaveLength(1);
  const receiptId = result.rows[0]?.id;
  expect(receiptId).toMatch(uuidPattern);
  return receiptId ?? '';
}

async function switchRole(context: JourneyRunContext, role: string): Promise<void> {
  const { page } = context;
  if (await page.locator('summary.profile-chip').count()) {
    const detailClose = page.locator('button[aria-label="关闭详情"]:visible').first();
    if (await detailClose.count()) await detailClose.click();
    await page.locator('summary.profile-chip').click();
    await page.getByRole('button', { name: '退出登录', exact: true }).click();
    await expect(page.getByPlaceholder('账号')).toBeVisible();
  }
  await signInAsRole(page, role);
}

/** Creates a quotation document from the T1 quote, obtains independent approval, and enters it into the local queue. */
export async function runT7QueueDocument(
  context: JourneyRunContext,
  source: Readonly<{ quoteId: string; revisionId: string; customerId: string }>,
): Promise<QueuedDocument> {
  expect(source.quoteId).toMatch(uuidPattern);
  expect(source.revisionId).toMatch(uuidPattern);
  expect(source.customerId).toMatch(uuidPattern);
  const { page, recordStep } = context;
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for T7 document receipts');
  const database = (await openJourneyOracleDatabase(
    connection,
    context,
  )) as unknown as OracleDatabase;
  try {
    const fixture = fixtureFor(context.viewport.id);
    const testConnector = await database.query(
      `SELECT provider,status,secret_reference FROM business_document_connectors
        WHERE tenant_id=$1 AND connector='EMAIL'`,
      [fixture.companyId],
    );
    expect(testConnector.rows).toEqual([
      {
        provider: 'E2E_QUEUE_ONLY',
        status: 'READY',
        secret_reference: 'KINGTURF_CONNECTOR_E2E_TEST',
      },
    ]);
    await switchRole(context, 'KT_ORDER_OPERATOR');
    await page.goto('/#/quotes');
    const subjectSelect = page.locator('select.business-document-subject-select:visible').first();
    await expect(subjectSelect).toBeVisible();
    await expect(subjectSelect.locator(`option[value="${source.revisionId}"]`)).toHaveCount(1);
    await subjectSelect.selectOption(source.revisionId);
    const customerSelect = page.locator('select[aria-label="客户"]:visible').first();
    await expect(customerSelect).toBeVisible();
    await expect(customerSelect.locator(`option[value="${source.customerId}"]`)).toHaveCount(1);
    await customerSelect.selectOption(source.customerId);
    const card = page.locator('.contextual-document-card').filter({
      hasText: '项目正式报价单',
    });
    const createResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v1/business-documents',
    );
    await card.getByRole('button', { name: '新建在线文档', exact: true }).click();
    const createResponse = await createResponsePromise;
    expect(createResponse.status()).toBe(201);
    const created = (await createResponse.json()) as {
      id?: unknown;
      title?: unknown;
      state?: unknown;
      customerId?: unknown;
      currentVersion?: unknown;
    };
    expect(created).toMatchObject({
      customerId: source.customerId,
      currentVersion: 1,
    });
    expect(created.id).toMatch(uuidPattern);
    const documentId = String(created.id);
    const persistedDocument = await database.query(
      `SELECT state,subject_id AS "subjectId",subject_type AS "subjectType",
              customer_id AS "customerId",current_version::text AS "currentVersion"
         FROM business_documents WHERE tenant_id=$1 AND id=$2`,
      [fixture.companyId, documentId],
    );
    expect(persistedDocument.rows).toEqual([
      {
        state: 'DRAFT',
        subjectId: source.revisionId,
        subjectType: 'quote',
        customerId: source.customerId,
        currentVersion: '1',
      },
    ]);
    const title = typeof created.title === 'string' ? created.title : '';
    expect(title.length).toBeGreaterThan(0);
    const createRequestId = correlation(createResponse);
    const createReceipt = await auditReceipt(
      database,
      'business-document.create',
      documentId,
      createRequestId,
    );
    recordStep(
      'documents.create',
      [
        observed(
          'committed',
          'KT_ORDER_OPERATOR',
          documentId,
          createRequestId,
          createResponse.status(),
          createReceipt,
        ),
      ],
      [
        assertion('document_uses_t1_quote_customer', source.customerId, String(created.customerId)),
        assertion(
          'document_uses_t1_quote_revision_subject',
          source.revisionId,
          persistedDocument.rows[0]?.subjectId ?? '',
        ),
      ],
    );

    await expect(page.getByRole('button', { name: '提交审核', exact: true })).toBeVisible();
    await page.getByLabel('文档审核意见').fill('T7 订单评审单进入独立复核');
    const submitResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === `/api/v1/business-documents/${documentId}/submit`,
    );
    await page.getByRole('button', { name: '提交审核', exact: true }).click();
    const submitResponse = await submitResponsePromise;
    expect(submitResponse.status()).toBe(201);
    const submitted = (await submitResponse.json()) as { id?: unknown; state?: unknown };
    expect(submitted).toMatchObject({ id: documentId, state: 'IN_REVIEW' });
    const submitRequestId = correlation(submitResponse);
    const submitReceipt = await auditReceipt(
      database,
      'business-document.submitted',
      documentId,
      submitRequestId,
    );
    recordStep(
      'documents.submit',
      [
        observed(
          'committed',
          'KT_ORDER_OPERATOR',
          documentId,
          submitRequestId,
          submitResponse.status(),
          submitReceipt,
        ),
      ],
      [assertion('review_state', 'IN_REVIEW', String(submitted.state))],
    );
    await page.getByLabel('关闭在线文档').click();

    await switchRole(context, 'KT_QUOTE_APPROVER');
    await page.goto('/#/quotes');
    const saved = page.locator('.business-document-open').filter({ hasText: title });
    // The create response title is the display title and unique to this generated template operation.
    await expect(saved).toHaveCount(1);
    await saved.click();
    await expect(page.getByRole('button', { name: '批准并锁版', exact: true })).toBeVisible();
    await page.getByLabel('文档审核意见').fill('T7 独立岗位批准 T1 订单评审单');
    const approveResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === `/api/v1/business-documents/${documentId}/approve`,
    );
    await page.getByRole('button', { name: '批准并锁版', exact: true }).click();
    const approveResponse = await approveResponsePromise;
    expect(approveResponse.status()).toBe(201);
    const approved = (await approveResponse.json()) as { id?: unknown; state?: unknown };
    expect(approved).toMatchObject({ id: documentId, state: 'APPROVED' });
    const approveRequestId = correlation(approveResponse);
    const approveReceipt = await auditReceipt(
      database,
      'business-document.approved',
      documentId,
      approveRequestId,
    );
    recordStep(
      'documents.approve',
      [
        observed(
          'committed',
          'KT_QUOTE_APPROVER',
          documentId,
          approveRequestId,
          approveResponse.status(),
          approveReceipt,
        ),
      ],
      [assertion('approved_document_state', 'APPROVED', String(approved.state))],
    );
    await page.getByLabel('关闭在线文档').click();

    await switchRole(context, 'KT_ORDER_OPERATOR');
    await page.goto('/#/quotes');
    const approvedDocument = page.locator('.business-document-open').filter({ hasText: title });
    await expect(approvedDocument).toHaveCount(1);
    await approvedDocument.click();
    const connectorResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === '/api/v1/document-connectors',
    );
    await page.getByRole('button', { name: '发送给客户', exact: true }).click();
    await connectorResponse;
    await page.getByLabel('发送渠道').selectOption('EMAIL');
    await page.getByLabel('收件人姓名').fill('T7 测试收件人');
    await page.getByLabel('邮箱或平台客户标识').fill('no-delivery@kingturf.invalid');
    await page.getByLabel('主题').fill(title);
    await page.getByLabel('给客户的说明').fill('仅进入隔离测试队列，不触发实际外发。');
    const sendResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === `/api/v1/business-documents/${documentId}/send`,
    );
    await page.getByRole('button', { name: '确认进入发送队列', exact: true }).click();
    const sendResponse = await sendResponsePromise;
    expect(sendResponse.status()).toBe(202);
    const queued = (await sendResponse.json()) as {
      id?: unknown;
      status?: unknown;
      channel?: unknown;
    };
    expect(queued.status).toBe('QUEUED');
    expect(queued.id).toMatch(uuidPattern);
    const sendRequestId = correlation(sendResponse);
    const sendReceipt = await auditReceipt(
      database,
      'business-document.send-requested',
      documentId,
      sendRequestId,
    );
    const delivery = await database.query(
      `SELECT x.status,count(a.attempt)::text AS "workerAttempts"
         FROM business_document_dispatches x
         LEFT JOIN business_document_dispatch_attempts a ON a.tenant_id=x.tenant_id AND a.dispatch_id=x.id
        WHERE x.id=$1 AND x.document_id=$2 GROUP BY x.id`,
      [queued.id, documentId],
    );
    expect(delivery.rows).toEqual([{ status: 'QUEUED', workerAttempts: '0' }]);
    recordStep(
      'documents.queue',
      [
        observed(
          'committed',
          'KT_ORDER_OPERATOR',
          documentId,
          sendRequestId,
          sendResponse.status(),
          String(queued.id),
        ),
      ],
      [
        assertion('queue_state', 'QUEUED', String(queued.status)),
        assertion(
          'connector_is_non_delivery_fixture',
          'E2E_QUEUE_ONLY',
          testConnector.rows[0]?.provider ?? '',
        ),
        assertion(
          'connector_secret_is_symbolic',
          'KINGTURF_CONNECTOR_E2E_TEST',
          testConnector.rows[0]?.secret_reference ?? '',
        ),
        assertion(
          'no_external_delivery_worker_attempt',
          0,
          Number(delivery.rows[0]?.workerAttempts ?? '-1'),
        ),
        assertion('audit_receipt_written', true, sendReceipt.length > 0),
      ],
    );
    await page.getByLabel('关闭在线文档').click();
    return {
      quoteId: source.quoteId,
      quoteRevisionId: source.revisionId,
      customerId: source.customerId,
      documentId,
      title,
      receiptId: String(queued.id),
    };
  } finally {
    await database.close();
  }
}

/** Reads the T1 quote document through its normal workspace and checks the safe receipt projection. */
export async function runT7ReadQueuedReceipt(
  context: JourneyRunContext,
  source: QueuedDocument,
): Promise<QueuedDocument> {
  expect(source.quoteId).toMatch(uuidPattern);
  expect(source.quoteRevisionId).toMatch(uuidPattern);
  expect(source.customerId).toMatch(uuidPattern);
  expect(source.documentId).toMatch(uuidPattern);
  const { page, recordStep } = context;
  await page.goto('/#/quotes');
  const openButton = page.locator('.business-document-open').filter({ hasText: source.title });
  await expect(openButton).toHaveCount(1);
  const detailRead = page.waitForResponse(
    (candidate) =>
      candidate.request().method() === 'GET' &&
      new URL(candidate.url()).pathname === `/api/v1/business-documents/${source.documentId}`,
  );
  await openButton.click();
  const response = await detailRead;
  expect(response.status()).toBe(200);
  const detail = (await response.json()) as {
    id?: unknown;
    state?: unknown;
    subjectId?: unknown;
    subjectType?: unknown;
    deliveryReceipts?: readonly Readonly<{
      receiptId: string;
      documentVersion: number;
      status: string;
      channel: string;
      requestedAt: string;
      deliveredAt: string | null;
    }>[];
    dispatches?: readonly unknown[];
  };
  expect(detail).toMatchObject({
    id: source.documentId,
    subjectId: source.quoteRevisionId,
    subjectType: 'quote',
    state: 'APPROVED',
  });
  expect(detail.deliveryReceipts).toHaveLength(1);
  const receipt = detail.deliveryReceipts?.[0];
  expect(receipt?.receiptId).toMatch(uuidPattern);
  expect(receipt?.receiptId).toBe(source.receiptId);
  expect(receipt?.documentVersion).toBe(1);
  expect(receipt?.status).toBe('QUEUED');
  expect(Object.keys(receipt ?? {}).sort()).toEqual(
    ['channel', 'deliveredAt', 'documentVersion', 'receiptId', 'requestedAt', 'status'].sort(),
  );
  expect(detail.dispatches ?? []).toHaveLength(0);
  await expect(page.getByTestId('kt-document-delivery-receipt')).toContainText(
    String(receipt?.receiptId),
  );
  recordStep(
    'documents.read-queued-receipt',
    [
      observed(
        'observed',
        'KT_ORDER_OPERATOR',
        source.documentId,
        correlation(response),
        response.status(),
      ),
    ],
    [
      assertion(
        'receipt_belongs_to_t1_quote_revision',
        source.quoteRevisionId,
        String(detail.subjectId),
      ),
      assertion('receipt_status', 'QUEUED', receipt?.status ?? ''),
      assertion('readback_matches_saved_queue_receipt', source.receiptId, receipt?.receiptId ?? ''),
      assertion('audit_only_dispatch_projection_absent', 0, detail.dispatches?.length ?? 0),
    ],
  );
  return source;
}

/** Archives the just-opened source document with the workspace form, then verifies its audit receipt and history entry. */
export async function runT7ArchiveDocument(
  context: JourneyRunContext,
  documentId: string,
): Promise<Readonly<{ documentId: string; receiptId: string }>> {
  expect(documentId).toMatch(uuidPattern);
  const { page, recordStep } = context;
  const archive = page.getByTestId('kt-document-archive');
  await expect(archive).toBeVisible();
  await archive.click();
  const reason = page.getByTestId('kt-document-archive-reason');
  await reason.fill('T7 归档已完成的出库单据并保留回执追溯');
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === `/api/v1/business-documents/${documentId}/archive`,
  );
  await page.getByTestId('kt-document-archive-confirm').click();
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  const result = (await response.json()) as {
    id?: unknown;
    state?: unknown;
    currentVersion?: unknown;
  };
  expect(result).toMatchObject({ id: documentId, state: 'ARCHIVED' });
  const requestId = correlation(response);

  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection)
    throw new Error('E2E_LOCAL_DATABASE_URL is required for T7 archive receipt verification');
  const database = (await openJourneyOracleDatabase(
    connection,
    context,
  )) as unknown as OracleDatabase;
  try {
    const events = await database.query(
      `SELECT id FROM audit_events WHERE action='business-document.archive'
        AND target_id=$1 AND correlation_id=$2 AND outcome='SUCCESS'`,
      [documentId, requestId],
    );
    expect(events.rows, 'archive must commit one immutable audit receipt').toHaveLength(1);
    const receiptId = events.rows[0]?.id;
    expect(receiptId).toMatch(uuidPattern);
    const closeDocument = page.getByRole('button', { name: '关闭在线文档' });
    if (await closeDocument.isVisible()) await closeDocument.click();
    const quoteDocuments = page.locator('[data-route-view="quotes"]');
    const archivedToggle = quoteDocuments.getByTestId('kt-business-document-archived-toggle');
    await expect(archivedToggle).toBeVisible();
    const archivedPage = page.waitForResponse(
      (candidate) =>
        candidate.request().method() === 'GET' &&
        new URL(candidate.url()).pathname === '/api/v1/business-documents/archived' &&
        new URL(candidate.url()).searchParams.get('route') === 'quotes',
    );
    await archivedToggle.click();
    const archivedResponse = await archivedPage;
    expect(archivedResponse.status()).toBe(200);
    const history = (await archivedResponse.json()) as {
      items?: readonly Readonly<{ id: string; title: string }>[];
      total?: number;
    };
    expect(history.items?.some((item) => item.id === documentId)).toBe(true);
    const historyTitle = history.items?.find((item) => item.id === documentId)?.title;
    expect(historyTitle).toBeTruthy();
    await expect(archivedToggle).toContainText(`已归档文档（${String(history.total)}）`);
    await expect(
      quoteDocuments.locator('.business-document-open').filter({ hasText: String(historyTitle) }),
    ).toHaveCount(1);
    const archiveTarget = await database.query(
      'SELECT target_id AS "targetId" FROM audit_events WHERE id=$1',
      [receiptId],
    );
    expect(archiveTarget.rows).toHaveLength(1);
    recordStep(
      'documents.archive',
      [
        observed(
          'committed',
          'KT_ORDER_OPERATOR',
          documentId,
          requestId,
          response.status(),
          receiptId,
        ),
      ],
      [
        assertion('archive_state', 'ARCHIVED', String(result.state)),
        assertion(
          'audit_receipt_targets_document',
          documentId,
          archiveTarget.rows[0]?.targetId ?? '',
        ),
      ],
    );
    return { documentId, receiptId: receiptId ?? '' };
  } finally {
    await database.close();
  }
}

/** Revokes one isolated synthetic auditor role through the IAM matrix and proves denial plus unaffected access. */
export async function runT7DirectorySearchPage(context: JourneyRunContext): Promise<string> {
  const { page, recordStep, viewport } = context;
  const fixture = fixtureFor(viewport.id);
  const { revokeeEmployeeId } = fixture;
  const revokeeLogin = roleCredentials('KT_SYSTEM_AUDITOR').login;
  await switchRole(context, 'KT_IAM_ADMIN');
  const roleCatalogResponsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/v1/roles',
  );
  await page.goto('/#/governance/identity');
  const roleCatalogResponse = await roleCatalogResponsePromise;
  expect(roleCatalogResponse.status(), 'IAM administrator must read the role catalog').toBe(200);
  const nextRead = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === 'GET' &&
      url.pathname === '/api/v1/user-access-profiles' &&
      Boolean(url.searchParams.get('cursor'))
    );
  });
  await page.getByTestId('kt-directory-next').click();
  const nextPage = await nextRead;
  expect(nextPage.status()).toBe(200);
  await expect(page.getByRole('status').filter({ hasText: '第 2 页' })).toBeVisible();
  const directorySearch = page.getByRole('searchbox', { name: '账号查询' });
  await directorySearch.fill(revokeeLogin);
  const pageResponsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/v1/user-access-profiles' &&
      new URL(response.url()).searchParams.get('q') === revokeeLogin,
  );
  await page.getByRole('button', { name: '查询', exact: true }).click();
  const pageResponse = await pageResponsePromise;
  expect(pageResponse.status()).toBe(200);
  const searchCursor = new URL(pageResponse.url()).searchParams.get('cursor');
  expect(searchCursor).toBeNull();
  await expect(page.getByRole('status').filter({ hasText: '第 1 页' })).toBeVisible();
  const targetRow = page.locator('tr').filter({ hasText: revokeeLogin });
  await expect(targetRow).toHaveCount(1);
  const visibleLogin = page.getByText(revokeeLogin, { exact: true });
  await expect(visibleLogin).toHaveCount(1);
  const searchedLogin = await visibleLogin.innerText();
  await targetRow.getByTestId('kt-identity-open').click();
  await expect(page.getByTestId('kt-identity-matrix')).toBeVisible();
  recordStep(
    'directory.search-page',
    [
      observed(
        'observed',
        'KT_IAM_ADMIN',
        revokeeEmployeeId,
        correlation(pageResponse),
        pageResponse.status(),
      ),
    ],
    [
      assertion(
        'directory_next_page_uses_server_cursor',
        true,
        new URL(nextPage.url()).searchParams.has('cursor'),
      ),
      assertion('directory_search_resets_previous_cursor', null, searchCursor),
      assertion('searched_login_is_exact_synthetic_auditor', revokeeLogin, searchedLogin),
    ],
  );
  return revokeeEmployeeId;
}

export async function runT7AuthorizationRevoke(
  context: JourneyRunContext,
  documentId: string,
): Promise<void> {
  const { page, recordStep, viewport } = context;
  expect(documentId).toMatch(uuidPattern);
  const fixture = fixtureFor(viewport.id);
  const revokeeEmployeeId = fixture.revokeeEmployeeId;
  const unaffectedEmployeeId = fixture.unaffectedEmployeeId;
  const revokeeLogin = roleCredentials('KT_SYSTEM_AUDITOR').login;
  const unaffectedLogin = roleCredentials('KT_EXECUTIVE_VIEWER').login;
  expect(revokeeEmployeeId).toMatch(uuidPattern);
  expect(unaffectedEmployeeId).toMatch(uuidPattern);

  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection)
    throw new Error('E2E_LOCAL_DATABASE_URL is required for T7 authorization verification');
  const database = (await openJourneyOracleDatabase(
    connection,
    context,
  )) as unknown as OracleDatabase;
  try {
    const identities = await database.query(
      'SELECT employee_id,login_name FROM identities WHERE login_name=ANY($1::text[])',
      [[revokeeLogin, unaffectedLogin]],
    );
    expect(
      identities.rows.some(
        (row) => row.employee_id === revokeeEmployeeId && row.login_name === revokeeLogin,
      ),
    ).toBe(true);
    expect(
      identities.rows.some(
        (row) => row.employee_id === unaffectedEmployeeId && row.login_name === unaffectedLogin,
      ),
    ).toBe(true);
    const grant = await database.query(
      `SELECT DISTINCT a.role_id
         FROM employee_role_assignments a
         JOIN roles r ON r.id=a.role_id AND r.organization_id=$2 AND r.code LIKE 'E2E-LOCAL-%'
         JOIN role_permission_grants g ON g.role_id=a.role_id
         JOIN permissions p ON p.id=g.permission_id
        WHERE a.employee_id=$1 AND p.capability='business-document:read'`,
      [revokeeEmployeeId, fixture.companyId],
    );
    expect(grant.rows, 'auditor must have one seeded document-reading role').toHaveLength(1);
    const roleId = grant.rows[0]?.role_id;
    if (!roleId) throw new Error('T7 auditor role assignment has no role ID');
    const roleAssignments = () =>
      database.query(
        'SELECT employee_id FROM employee_role_assignments WHERE role_id=$1 ORDER BY employee_id',
        [roleId],
      );
    const beforeAssignments = await roleAssignments();
    expect(beforeAssignments.rows).toContainEqual({ employee_id: revokeeEmployeeId });

    await expect(page.getByTestId('kt-identity-matrix')).toBeVisible();
    const roleCell = page.locator(
      `[data-testid="kt-matrix-cell"][data-employee="${revokeeEmployeeId}"][data-role="${roleId}"]`,
    );
    await expect(roleCell).toBeChecked();
    const revokeResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'DELETE' &&
        new URL(response.url()).pathname === '/api/v1/assignments',
    );
    await roleCell.click();
    const confirmRevoke = page.getByRole('button', { name: '确认撤销', exact: true });
    await expect(confirmRevoke).toBeVisible();
    await confirmRevoke.click();
    const revokeResponse = await revokeResponsePromise;
    expect(revokeResponse.status()).toBe(204);
    const requestId = correlation(revokeResponse);
    const revokedGrant = await database.query(
      'SELECT count(*)::text AS count FROM employee_role_assignments WHERE employee_id=$1 AND role_id=$2',
      [revokeeEmployeeId, roleId],
    );
    expect(revokedGrant.rows[0]?.count).toBe('0');
    const expectedAssignments = beforeAssignments.rows.filter(
      (row) => row.employee_id !== revokeeEmployeeId,
    );
    const afterAssignments = await roleAssignments();
    expect(afterAssignments.rows).toEqual(expectedAssignments);

    const readDocumentOnPage = async () =>
      page.evaluate(async (id) => {
        const response = await fetch(`/api/v1/business-documents/${encodeURIComponent(id)}`, {
          credentials: 'include',
        });
        const payload = (await response.json()) as { error?: { code?: unknown } };
        return {
          status: response.status,
          errorCode: typeof payload.error?.code === 'string' ? payload.error.code : '',
          requestId: response.headers.get('x-correlation-id') ?? '',
        };
      }, documentId);
    await page.getByRole('button', { name: '关闭详情', exact: true }).click();
    await switchRole(context, 'KT_SYSTEM_AUDITOR');
    const denied = await readDocumentOnPage();
    expect(denied.status).toBe(403);
    expect(denied.requestId).toMatch(uuidPattern);
    const deniedErrorCode = denied.errorCode;
    expect(deniedErrorCode).toBe('forbidden');
    await switchRole(context, 'KT_EXECUTIVE_VIEWER');
    const unaffected = await readDocumentOnPage();
    expect(unaffected.status).toBe(200);
    const audit = await database.query(
      `SELECT id FROM audit_events WHERE action='authorization.unassign' AND target_id=$1
        AND correlation_id=$2 AND outcome='SUCCESS'`,
      [revokeeEmployeeId, requestId],
    );
    expect(audit.rows).toHaveLength(1);
    const receiptId = audit.rows[0]?.id;
    expect(receiptId).toMatch(uuidPattern);
    recordStep(
      'authorization.revoke',
      [
        observed(
          'committed',
          'KT_IAM_ADMIN',
          revokeeEmployeeId,
          requestId,
          revokeResponse.status(),
          receiptId,
        ),
        observed(
          'rejected',
          'KT_SYSTEM_AUDITOR',
          revokeeEmployeeId,
          denied.requestId,
          denied.status,
          undefined,
          deniedErrorCode.toUpperCase(),
        ),
      ],
      [
        assertion('revoked_role_assignment_count', 0, Number(revokedGrant.rows[0]?.count ?? '-1')),
        assertion(
          'peer_assignments_for_same_role_are_unchanged',
          true,
          JSON.stringify(afterAssignments.rows) === JSON.stringify(expectedAssignments),
        ),
        assertion('unaffected_employee_still_reads', 200, unaffected.status),
        assertion('revoked_reader_error_code', 'forbidden', deniedErrorCode),
        assertion('revoked_subject_is_distinct', true, revokeeEmployeeId !== unaffectedEmployeeId),
      ],
    );
  } finally {
    await database.close();
  }
}

/** Ends the final business session in the visible shell and proves the server session is gone. */
export async function runT7Logout(context: JourneyRunContext): Promise<void> {
  const { page, recordStep, viewport } = context;
  const fixture = fixtureFor(viewport.id);
  const employeeId = fixture.unaffectedEmployeeId;
  expect(employeeId).toMatch(uuidPattern);
  const profileChip = page.locator('summary.profile-chip');
  await expect(profileChip).toContainText('KT_EXECUTIVE_VIEWER');
  const origin = new URL(page.url()).origin;
  await profileChip.click();
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/auth/logout',
  );
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(204);
  await expect(page.getByPlaceholder('账号')).toBeVisible();
  const requestId = correlation(response);
  const session = await page.context().request.get(`${origin}/api/v1/auth/session`);
  expect(session.status()).toBe(401);
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for the logout receipt');
  const database = await openJourneyOracleDatabase(connection, context);
  let auditId: string;
  try {
    const audit = await database.query<{ id: string }>(
      `SELECT id FROM audit_events WHERE organization_id=$1 AND actor_id=$2 AND correlation_id=$3
        AND action='auth.logout' AND outcome='SUCCESS' AND target_type='session'`,
      [fixture.companyId, employeeId, requestId],
    );
    expect(audit.rows, 'logout must record the authenticated employee audit receipt').toHaveLength(
      1,
    );
    auditId = audit.rows[0]?.id ?? '';
    expect(auditId).toMatch(uuidPattern);
  } finally {
    await database.close();
  }
  recordStep(
    'session.logout',
    [
      observed(
        'committed',
        'KT_EXECUTIVE_VIEWER',
        employeeId,
        requestId,
        response.status(),
        auditId,
      ),
    ],
    [
      assertion('login_form_restored', true, await page.getByPlaceholder('账号').isVisible()),
      assertion('server_session_revoked', 401, session.status()),
    ],
  );
}
