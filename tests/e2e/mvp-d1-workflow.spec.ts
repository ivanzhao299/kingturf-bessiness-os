import { expect } from '@playwright/test';
import {
  signInAsRole,
  signOutBeforeRoleHandoff,
  testJourneyAcrossViewports,
  type EvidenceAssertion,
  type EvidenceObservation,
} from './journey-driver';

type PageEnvelope<T> = Readonly<{ items: readonly T[]; nextCursor: string | null }>;
type EmployeeSource = Readonly<{
  id: string;
  employeeNumber: string;
  version: number;
}>;
type WorkflowTask = Readonly<{
  id: string;
  instance_id: string;
  step_key: string;
  subject_id: string;
  sourceVersion: number | null;
  taskVersion: number;
  instanceVersion: number;
}>;
type WorkflowHistory = Readonly<{
  sourceVersion: number | null;
  sourceCurrentVersion: number;
  sourceStale: boolean;
  sourceReboundAt: string | null;
  task: Readonly<{
    version: number;
    sourceReboundBy: string | null;
    sourceReboundAt: string | null;
  }>;
  decisions: readonly Readonly<{ decision: string; actorId: string }>[];
}>;

const pathOf = (value: string): string => new URL(value).pathname;

function correlation(response: { headers(): Record<string, string> }) {
  const value = response.headers()['x-correlation-id'];
  expect(value, 'API response should return its correlation ID').toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  if (!value) throw new Error('API response omitted its correlation ID');
  return value;
}

function observation(
  outcome: EvidenceObservation['outcome'],
  actorRole: string,
  objectId: string,
  requestId: string,
  statusCode: number,
  errorCode?: string,
): EvidenceObservation {
  return {
    outcome,
    actorRole,
    objectId,
    requestId,
    statusCode,
    ...(errorCode ? { errorCode } : {}),
  };
}

function assertion(
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
): EvidenceAssertion {
  return { name, expected, actual };
}

async function latestHistory(
  page: import('@playwright/test').Page,
  taskId: string,
): Promise<Readonly<{ statusCode: number; requestId: string; body: WorkflowHistory }>> {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      pathOf(response.url()) === `/api/v1/workflow-tasks/${taskId}/history`,
  );
  await page.getByRole('button', { name: '查看审批回执', exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  const receipt = page.getByTestId('kt-workflow-decision-receipt');
  await expect(receipt.getByTestId('kt-workflow-task-history')).toContainText('approve');
  return {
    statusCode: response.status(),
    requestId: correlation(response),
    body: (await response.json()) as WorkflowHistory,
  };
}

type Page = import('@playwright/test').Page;

async function fillOldDecision(page: Page, id: string) {
  const form = page.getByTestId('kt-cfg-form-decide');
  if (!(await form.count())) await page.getByTestId('kt-cfg-action-decide').click();
  await form.locator('[name="taskId"]').selectOption(id);
  await form.locator('[name="decision"]').selectOption('reject');
  await form.locator('[name="comment"]').fill('仅适用于旧版');
}

async function expectCleared(page: Page) {
  const form = page.getByTestId('kt-cfg-form-decide');
  await expect(form.locator('[name="decision"]')).toHaveValue('');
  await expect(form.locator('[name="comment"]')).toHaveValue('');
}

async function queryAndReview(
  page: Page,
  id: string,
  step: string,
  employeeId: string,
  version: number,
) {
  const list = page.waitForResponse((r) => pathOf(r.url()) === '/api/v1/workflow-tasks' && r.ok());
  await page
    .locator('form.console-filters')
    .getByRole('button', { name: '查询', exact: true })
    .click();
  const rows = (await (await list).json()) as PageEnvelope<WorkflowTask>;
  expect(rows.items.find((row) => row.id === id)?.taskVersion).toBe(version);
  const form = page.getByTestId('kt-cfg-form-decide');
  await expectCleared(page);
  await fillOldDecision(page, id);
  await form.getByRole('button', { name: '提交审批决定' }).click();
  await expect(form.getByRole('alert')).toContainText('核对最新任务历史');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  const history = page.waitForResponse(
    (r) => pathOf(r.url()) === `/api/v1/workflow-tasks/${id}/history` && r.ok(),
  );
  await page
    .getByRole('row')
    .filter({ hasText: step })
    .filter({ hasText: employeeId })
    .getByTestId('kt-cfg-open')
    .click();
  const data = (await (await history).json()) as WorkflowHistory;
  expect(data.task.version).toBe(version);
  expect(data.sourceStale).toBe(false);
  expect(data.decisions).toHaveLength(0);
  await expect(page.getByRole('dialog').getByTestId('kt-workflow-task-history')).toContainText(
    '重新绑定审计',
  );
  await expectCleared(page);
}

testJourneyAcrossViewports(
  'm0-governance-smoke',
  'D1-EMPLOYEE-WORKFLOW',
  async ({ page, viewport, recordStep, testInfo }) => {
    testInfo.setTimeout(6 * 60_000);
    page.setDefaultTimeout(15_000);
    const baseUrl = new URL(process.env.KINGTURF_BASE_URL ?? '');
    expect(['127.0.0.1', 'web']).toContain(baseUrl.hostname);
    const employeeNumber = viewport.id === 'desktop' ? 'GOV-101' : 'GOV-102';

    // Clerk: start a published employee approval through the actual responsive console.
    await signInAsRole(page, 'KT_WORKFLOW_CLERK');
    const definitionsResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        pathOf(response.url()) === '/api/v1/workflow-sources/definitions' &&
        response.ok(),
    );
    await page.goto('/#/governance/workflow');
    const definitionResponse = await definitionsResponsePromise;
    const definitions = (await definitionResponse.json()) as PageEnvelope<{
      id: string;
      code: string;
      version: number;
    }>;
    const definition = definitions.items.find((item) => item.code === 'D1-EMPLOYEE-REVIEW');
    expect(definition, 'isolated D1 fixture should publish the workflow').toBeTruthy();
    if (!definition) throw new Error('D1 workflow definition fixture is unavailable');

    const startPanel = page.getByTestId('kt-workflow-start-panel');
    await expect(startPanel).toBeVisible();
    // Start-only behavior is intentionally a minimal console, without workflow spec reads.
    await expect(page.locator('[data-testid="kt-cfg-workflow"] .data-table')).toHaveCount(0);
    const definitionSelect = page.getByLabel('已发布工作流版本');
    await definitionSelect.focus();
    await definitionSelect.press('ArrowDown');
    await definitionSelect.press('Enter');
    await expect(definitionSelect).toHaveValue(`${definition.id}:${String(definition.version)}`);

    const sourceQuery = startPanel.getByLabel('搜索员工');
    await sourceQuery.fill(employeeNumber);
    const sourceResponsePromise = page.waitForResponse((response) => {
      const requestUrl = new URL(response.url());
      return (
        response.request().method() === 'GET' &&
        requestUrl.pathname === '/api/v1/workflow-sources/employees' &&
        requestUrl.searchParams.get('q') === employeeNumber &&
        response.ok()
      );
    });
    await startPanel.getByRole('button', { name: '搜索', exact: true }).click();
    const sourceResponse = await sourceResponsePromise;
    const sourcePage = (await sourceResponse.json()) as PageEnvelope<EmployeeSource>;
    const employee = sourcePage.items.find((item) => item.employeeNumber === employeeNumber);
    expect(
      employee,
      `current employee ${employeeNumber} should be in the authorized source list`,
    ).toBeTruthy();
    expect(sourcePage.items).toHaveLength(1);
    if (!employee) throw new Error('D1 employee source fixture is unavailable');
    const employeeSelect = startPanel.getByRole('combobox', { name: '员工', exact: true });
    await expect(employeeSelect).toBeEnabled();
    await employeeSelect.focus();
    await employeeSelect.press('ArrowDown');
    await employeeSelect.press('Enter');
    await expect(employeeSelect).toHaveValue(employee.id);

    const startResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        pathOf(response.url()) === `/api/v1/workflows/${definition.id}/instances`,
    );
    await startPanel.getByTestId('kt-workflow-start-submit').click();
    const startResponse = await startResponsePromise;
    expect(startResponse.status()).toBe(201);
    const started = (await startResponse.json()) as {
      id: string;
      sourceVersion?: number;
      source_version?: number;
    };
    const instanceId = started.id;
    const startingSourceVersion = started.sourceVersion ?? started.source_version;
    expect(instanceId).toMatch(/^[0-9a-f-]{36}$/iu);
    expect(startingSourceVersion).toBe(employee.version);
    recordStep(
      'workflow.start',
      [
        observation(
          'committed',
          'KT_WORKFLOW_CLERK',
          instanceId,
          correlation(startResponse),
          startResponse.status(),
        ),
      ],
      [
        assertion('employee_source_id_selected', employee.id, employee.id),
        assertion(
          'stored_source_version_matches_selection',
          employee.version,
          startingSourceVersion ?? null,
        ),
      ],
    );

    // Change the same employee after start. The active workflow now references a stale version.
    await signOutBeforeRoleHandoff(page);
    await signInAsRole(page, 'KT_TEST_ADMIN');
    await page.goto('/#/governance/organization');
    const organization = page.getByTestId('kt-org-page');
    const employeeSearch = organization.getByRole('searchbox', { name: '员工查询' });
    await employeeSearch.fill(employeeNumber);
    const directoryResponsePromise = page.waitForResponse((response) => {
      const requestUrl = new URL(response.url());
      return (
        response.request().method() === 'GET' &&
        requestUrl.pathname === '/api/v1/employees' &&
        requestUrl.searchParams.get('q') === employeeNumber &&
        response.ok()
      );
    });
    await organization.getByRole('button', { name: '查询', exact: true }).click();
    const directoryResponse = await directoryResponsePromise;
    const directory = (await directoryResponse.json()) as PageEnvelope<{
      id: string;
      employeeNumber: string;
      displayName: string;
      version: number;
    }>;
    const currentEmployee = directory.items.find((item) => item.id === employee.id);
    expect(currentEmployee).toBeTruthy();
    if (!currentEmployee) throw new Error('D1 source employee disappeared from directory');
    await organization
      .getByRole('row')
      .filter({ hasText: employeeNumber })
      .getByRole('button', { name: '编辑员工' })
      .click();
    const editor = page.getByRole('dialog');
    await editor.getByLabel('显示名称').fill(`D1-${viewport.id}-changed`);
    const updateResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' &&
        pathOf(response.url()) === `/api/v1/employees/${employee.id}`,
    );
    await editor.getByRole('button', { name: '保存员工变更' }).click();
    const updateResponse = await updateResponsePromise;
    expect(updateResponse.status()).toBe(200);
    const updatedEmployee = (await updateResponse.json()) as { id: string; version: number };
    expect(updatedEmployee.id).toBe(employee.id);
    expect(updatedEmployee.version).toBeGreaterThan(employee.version);
    recordStep(
      'workflow.source-update',
      [
        observation(
          'committed',
          'KT_TEST_ADMIN',
          employee.id,
          correlation(updateResponse),
          updateResponse.status(),
        ),
      ],
      [
        assertion('employee_identity_unchanged', employee.id, updatedEmployee.id),
        assertion('employee_version_advanced', true, updatedEmployee.version > employee.version),
      ],
    );

    // Reviewer is a separate synthetic actor with workflow:decide and COMPANY source scope.
    await signOutBeforeRoleHandoff(page);
    const reviewer = await signInAsRole(page, 'KT_EMPLOYEE_READER');
    const taskListResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        pathOf(response.url()) === '/api/v1/workflow-tasks' &&
        response.ok(),
    );
    await page.goto('/#/governance/tasks');
    const taskListResponse = await taskListResponsePromise;
    const tasks = (await taskListResponse.json()) as PageEnvelope<WorkflowTask>;
    const staleTask = tasks.items.find((task) => task.instance_id === instanceId);
    const legacyTask = tasks.items.find(
      (task) =>
        task.subject_id === employee.id &&
        task.sourceVersion === null &&
        task.step_key === 'D1-LEGACY',
    );
    expect(staleTask, 'reviewer should see the new employee workflow task').toBeTruthy();
    expect(legacyTask, 'reviewer should see the legacy task for this employee').toBeTruthy();
    if (!staleTask || !legacyTask)
      throw new Error('D1 tasks are not visible to the authorized reviewer');
    expect(staleTask.sourceVersion).toBe(employee.version);
    expect(staleTask.taskVersion).toBeGreaterThan(0);
    expect(staleTask.instanceVersion).toBeGreaterThan(0);

    // The history view must report the original source version and the current changed version.
    const staleHistoryResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        pathOf(response.url()) === `/api/v1/workflow-tasks/${staleTask.id}/history` &&
        response.ok(),
    );
    const staleRow = page
      .getByRole('row')
      .filter({ hasText: 'D1-REVIEW' })
      .filter({ hasText: employee.id });
    await staleRow.getByTestId('kt-cfg-open').click();
    const staleHistoryResponse = await staleHistoryResponsePromise;
    const staleHistory = (await staleHistoryResponse.json()) as WorkflowHistory;
    expect(staleHistory.sourceVersion).toBe(employee.version);
    expect(staleHistory.sourceCurrentVersion).toBe(updatedEmployee.version);
    expect(staleHistory.sourceStale).toBe(true);
    await expect(page.getByTestId('kt-workflow-task-rebind')).toContainText(
      '重新确认已变化的业务对象',
    );
    recordStep(
      'workflow.stale-history',
      [
        observation(
          'observed',
          'KT_EMPLOYEE_READER',
          staleTask.id,
          correlation(staleHistoryResponse),
          staleHistoryResponse.status(),
        ),
      ],
      [
        assertion('history_keeps_started_version', employee.version, staleHistory.sourceVersion),
        assertion(
          'history_exposes_current_source_version',
          updatedEmployee.version,
          staleHistory.sourceCurrentVersion,
        ),
        assertion('source_is_marked_stale', true, staleHistory.sourceStale),
      ],
    );

    // A stale task cannot be decided until the reviewer explicitly reconfirms that same employee.
    await page.getByRole('button', { name: '关闭详情' }).click();
    const staleDecisionForm = page.getByTestId('kt-cfg-action-decide');
    await staleDecisionForm.click();
    const decisionForm = page.getByTestId('kt-cfg-form-decide');
    await decisionForm.locator('[name="taskId"]').selectOption(staleTask.id);
    await decisionForm.locator('[name="decision"]').selectOption('approve');
    await decisionForm.getByRole('button', { name: '提交审批决定' }).click();
    const confirmation = page.getByRole('alertdialog');
    const rejectedDecisionPromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        pathOf(response.url()) === `/api/v1/workflow-tasks/${staleTask.id}/decisions`,
    );
    await confirmation.getByRole('button', { name: '提交审批决定' }).click();
    const rejectedDecision = await rejectedDecisionPromise;
    expect(rejectedDecision.status()).toBe(409);
    const rejectedBody = (await rejectedDecision.json()) as { error?: { code?: string } };
    expect(rejectedBody.error?.code).toBe('conflict');
    recordStep(
      'workflow.stale-decision',
      [
        observation(
          'rejected',
          'KT_EMPLOYEE_READER',
          staleTask.id,
          correlation(rejectedDecision),
          rejectedDecision.status(),
          'CONFLICT',
        ),
      ],
      [assertion('stale_decision_rejected', true, rejectedDecision.status() === 409)],
    );

    await expectCleared(page);
    await fillOldDecision(page, staleTask.id);
    // A separate tab has no in-memory rebind state. Its draft must also expire.
    const otherTab = await page.context().newPage();
    await otherTab.setViewportSize({ width: viewport.width, height: viewport.height });
    await otherTab.goto(new URL('/#/governance/tasks', baseUrl).href);
    await fillOldDecision(otherTab, staleTask.id);
    await page.bringToFront();
    const writes: string[] = [];
    page.context().on('request', (request) => {
      const path = pathOf(request.url());
      if (
        request.method() === 'POST' &&
        /^\/api\/v1\/workflow-tasks\/[^/]+\/(?:decisions|source-rebind)$/u.test(path)
      )
        writes.push(path);
    });
    const staleHistoryAgainPromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        pathOf(response.url()) === `/api/v1/workflow-tasks/${staleTask.id}/history` &&
        response.ok(),
    );
    await staleRow.getByTestId('kt-cfg-open').click();
    await staleHistoryAgainPromise;
    const staleRebind = page.getByTestId('kt-workflow-task-rebind');
    await expect(staleRebind).toContainText(employee.id);
    // Hold the actual refresh until the already-open form tries to use the retired version.
    const taskList = (url: URL) => url.pathname === '/api/v1/workflow-tasks';
    let resumeList!: () => void;
    const held = new Promise<void>((resolve) => {
      resumeList = resolve;
    });
    await page.route(
      taskList,
      async (route) => {
        await held;
        await route.continue();
      },
      { times: 1 },
    );
    const listRequested = page.waitForRequest((request) => taskList(new URL(request.url())));
    const versions: unknown[] = [];
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        pathOf(request.url()) === `/api/v1/workflow-tasks/${staleTask.id}/decisions`
      ) {
        versions.push((request.postDataJSON() as { version: unknown }).version);
      }
    });
    const staleRebindResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        pathOf(response.url()) === `/api/v1/workflow-tasks/${staleTask.id}/source-rebind`,
    );
    await staleRebind.getByRole('button', { name: '确认原员工的新版本并记录审计' }).click();
    const staleRebindResponse = await staleRebindResponsePromise;
    expect(staleRebindResponse.status()).toBe(200);
    const rebound = (await staleRebindResponse.json()) as {
      sourceVersion: number;
      taskVersion: number;
      instanceVersion: number;
    };
    expect(rebound.sourceVersion).toBe(updatedEmployee.version);
    recordStep(
      'workflow.source-reconfirm',
      [
        observation(
          'committed',
          'KT_EMPLOYEE_READER',
          staleTask.id,
          correlation(staleRebindResponse),
          staleRebindResponse.status(),
        ),
      ],
      [
        assertion(
          'rebound_same_employee_current_version',
          updatedEmployee.version,
          rebound.sourceVersion,
        ),
        assertion('task_version_advanced', true, rebound.taskVersion > staleTask.taskVersion),
        assertion(
          'instance_version_advanced',
          true,
          rebound.instanceVersion > staleTask.instanceVersion,
        ),
      ],
    );

    async function decide(taskId: string, stepName: string) {
      const detailClose = page.getByRole('button', { name: '关闭详情' });
      if (await detailClose.count()) await detailClose.click();
      const actionButton = page.getByTestId('kt-cfg-action-decide');
      if (!(await page.getByTestId('kt-cfg-form-decide').count())) await actionButton.click();
      const form = page.getByTestId('kt-cfg-form-decide');
      await form.locator('[name="taskId"]').selectOption(taskId);
      await form.locator('[name="decision"]').selectOption('approve');
      const responsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          pathOf(response.url()) === `/api/v1/workflow-tasks/${taskId}/decisions`,
      );
      await form.getByRole('button', { name: '提交审批决定' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: '提交审批决定' }).click();
      const response = await responsePromise;
      expect(response.status()).toBe(200);
      recordStep(
        stepName,
        [
          observation(
            'committed',
            'KT_EMPLOYEE_READER',
            taskId,
            correlation(response),
            response.status(),
          ),
        ],
        [assertion('decision_committed', true, response.ok())],
      );
      return response;
    }

    try {
      await listRequested;
      await page.getByRole('button', { name: '关闭详情' }).click();
      await decisionForm.getByRole('button', { name: '提交审批决定' }).click();
      await expect(decisionForm.getByRole('alert')).toContainText('请等待待办刷新');
      await expect(page.getByRole('alertdialog')).toHaveCount(0);
      expect(versions).toEqual([]);
    } finally {
      resumeList();
    }
    await expect(
      staleRow.getByRole('cell', { name: `v${String(updatedEmployee.version)}`, exact: true }),
    ).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await otherTab.bringToFront();
    await queryAndReview(otherTab, staleTask.id, 'D1-REVIEW', employee.id, rebound.taskVersion);
    await otherTab.close();
    await page.bringToFront();
    await expectCleared(page);
    await fillOldDecision(page, staleTask.id);
    await decisionForm.getByRole('button', { name: '提交审批决定' }).click();
    await expect(decisionForm.getByRole('alert')).toContainText('核对最新任务历史');
    await staleRow.getByTestId('kt-cfg-open').click();
    await expect(page.getByTestId('kt-workflow-task-history')).toContainText('重新绑定审计');
    await expect(decisionForm.locator('[name="decision"]')).toHaveValue('');
    expect(versions).toEqual([]);
    await expectCleared(page);
    const confirmed = await decide(staleTask.id, 'workflow.decision');
    expect(confirmed.request().postDataJSON()).toMatchObject({
      decision: 'approve',
      comment: null,
      version: rebound.taskVersion,
    });
    expect(versions).toEqual([rebound.taskVersion]);
    const confirmedHistory = await latestHistory(page, staleTask.id);
    expect(confirmedHistory.statusCode).toBe(200);
    expect(confirmedHistory.body.sourceVersion).toBe(updatedEmployee.version);
    expect(confirmedHistory.body.task.sourceReboundBy).toBe(reviewer.employeeId);
    expect(confirmedHistory.body.decisions).toHaveLength(1);
    recordStep(
      'workflow.decision-history',
      [
        observation(
          'observed',
          'KT_EMPLOYEE_READER',
          staleTask.id,
          confirmedHistory.requestId,
          confirmedHistory.statusCode,
        ),
      ],
      [
        assertion(
          'history_source_version_is_current',
          updatedEmployee.version,
          confirmedHistory.body.sourceVersion,
        ),
        assertion(
          'rebind_actor_is_reviewer',
          reviewer.employeeId,
          confirmedHistory.body.task.sourceReboundBy,
        ),
        assertion('decision_is_persisted', 1, confirmedHistory.body.decisions.length),
      ],
    );

    // A historical null-version task can only reconfirm its original authorized employee too.
    await fillOldDecision(page, legacyTask.id);
    const legacyHistoryResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        pathOf(response.url()) === `/api/v1/workflow-tasks/${legacyTask.id}/history` &&
        response.ok(),
    );
    const legacyRow = page
      .getByRole('row')
      .filter({ hasText: 'D1-LEGACY' })
      .filter({ hasText: employee.id });
    await legacyRow.getByTestId('kt-cfg-open').click();
    const legacyHistoryResponse = await legacyHistoryResponsePromise;
    const legacyHistory = (await legacyHistoryResponse.json()) as WorkflowHistory;
    expect(legacyHistory.sourceVersion).toBeNull();
    expect(legacyHistory.sourceCurrentVersion).toBe(updatedEmployee.version);
    await expect(page.getByTestId('kt-workflow-task-rebind')).toContainText('为旧待办绑定业务对象');
    recordStep(
      'workflow.legacy-history',
      [
        observation(
          'observed',
          'KT_EMPLOYEE_READER',
          legacyTask.id,
          correlation(legacyHistoryResponse),
          legacyHistoryResponse.status(),
        ),
      ],
      [
        assertion('legacy_source_version_is_null', null, legacyHistory.sourceVersion),
        assertion(
          'legacy_source_is_still_authorized',
          updatedEmployee.version,
          legacyHistory.sourceCurrentVersion,
        ),
      ],
    );
    // Drop only the receipt. The real server must have committed before the connection is lost.
    const legacyPath = `/api/v1/workflow-tasks/${legacyTask.id}/source-rebind`;
    let committed!: (response: import('@playwright/test').APIResponse) => void;
    const serverResponse = new Promise<import('@playwright/test').APIResponse>((resolve) => {
      committed = resolve;
    });
    await page.route(
      (url) => url.pathname === legacyPath,
      async (route) => {
        committed(await route.fetch({ maxRetries: 0 }));
        await route.abort('connectionreset');
      },
      { times: 1 },
    );
    const panel = page.getByTestId('kt-workflow-task-rebind');
    const lost = page.waitForEvent(
      'requestfailed',
      (r) => pathOf(r.url()) === legacyPath && r.method() === 'POST',
    );
    await panel.getByRole('button', { name: '确认原员工并记录审计' }).click();
    await lost;
    const legacyRebindResponse = await serverResponse;
    expect(legacyRebindResponse.status()).toBe(200);
    const legacyRebound = (await legacyRebindResponse.json()) as {
      sourceVersion: number;
      taskVersion: number;
    };
    expect(legacyRebound.sourceVersion).toBe(updatedEmployee.version);
    expect(legacyRebound.taskVersion).toBeGreaterThan(legacyTask.taskVersion);
    await expect(panel.getByRole('alert')).toBeVisible();
    // A failed read must not replay the rebind or enable the draft.
    const retry = panel.getByRole('button', { name: '重试读取待办' });
    await expect(retry).toBeVisible();
    await page.route(taskList, (route) => route.abort('connectionreset'), { times: 1 });
    const readFailed = page.waitForEvent(
      'requestfailed',
      (r) => taskList(new URL(r.url())) && r.method() === 'GET',
    );
    await retry.click();
    await readFailed;
    await expect(retry).toBeEnabled();
    expect(writes).toHaveLength(3);
    await page.getByRole('button', { name: '关闭详情' }).click();
    await expectCleared(page);
    await fillOldDecision(page, legacyTask.id);
    await decisionForm.getByRole('button', { name: '提交审批决定' }).click();
    await expect(decisionForm.getByRole('alert')).toContainText('请等待待办刷新');
    await expect(confirmation).toHaveCount(0);
    await queryAndReview(page, legacyTask.id, 'D1-LEGACY', employee.id, legacyRebound.taskVersion);
    const legacyDetail = page.getByRole('dialog');
    await expect(legacyDetail.getByTestId('kt-workflow-task-history')).toContainText(
      '重新绑定审计',
    );
    recordStep(
      'workflow.legacy-rebind',
      [
        observation(
          'committed',
          'KT_EMPLOYEE_READER',
          legacyTask.id,
          correlation(legacyRebindResponse),
          legacyRebindResponse.status(),
        ),
      ],
      [
        assertion(
          'legacy_bound_to_original_current_source',
          updatedEmployee.version,
          legacyRebound.sourceVersion,
        ),
      ],
    );

    const legacyDecision = await decide(legacyTask.id, 'workflow.legacy-decision');
    expect(legacyDecision.request().postDataJSON()).toMatchObject({
      decision: 'approve',
      comment: null,
      version: legacyRebound.taskVersion,
    });
    expect(writes).toEqual([
      `/api/v1/workflow-tasks/${staleTask.id}/source-rebind`,
      `/api/v1/workflow-tasks/${staleTask.id}/decisions`,
      legacyPath,
      `/api/v1/workflow-tasks/${legacyTask.id}/decisions`,
    ]);
    const legacyFinalHistory = await latestHistory(page, legacyTask.id);
    expect(legacyFinalHistory.statusCode).toBe(200);
    expect(legacyFinalHistory.body.sourceVersion).toBe(updatedEmployee.version);
    expect(legacyFinalHistory.body.task.sourceReboundBy).toBe(reviewer.employeeId);
    expect(legacyFinalHistory.body.decisions).toHaveLength(1);
    recordStep(
      'workflow.legacy-decision-history',
      [
        observation(
          'observed',
          'KT_EMPLOYEE_READER',
          legacyTask.id,
          legacyFinalHistory.requestId,
          legacyFinalHistory.statusCode,
        ),
      ],
      [
        assertion(
          'legacy_source_version_bound',
          updatedEmployee.version,
          legacyFinalHistory.body.sourceVersion,
        ),
        assertion('legacy_decision_is_persisted', 1, legacyFinalHistory.body.decisions.length),
      ],
    );
  },
);
