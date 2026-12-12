import { randomUUID } from 'node:crypto';
import { expect, type Page, type Response } from '@playwright/test';
import type {
  EvidenceAssertion,
  EvidenceObservation,
  JourneyRunContext,
} from '../../journey-driver';
import { signInAsRole } from '../../journey-driver';
import { findLogisticsSourceByWorkOrder, type LogisticsSource } from './logistics-source';
import { openJourneyOracleDatabase, type JourneyOracleDatabase } from './local-database';
import { writeQualityIsolationHandoff } from './logistics-handoff';

export type T3QualityFixture = Readonly<{
  workOrderNumber: string;
  qualityPlanVersionId: string;
  qualityReinspectionPlanVersionId: string;
  qualityFailSample: string;
  qualityPassSample: string;
  inspectorRole?: string;
  managerRole?: string;
  isolationRollIndex?: number;
}>;

type JsonObject = Record<string, unknown>;
type Recorder = Pick<JourneyRunContext, 'recordStep' | 'viewport' | 'trackActorPage'> &
  Readonly<{ page: JourneyRunContext['page'] }>;

const asRecord = (value: unknown): JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};
const required = <T>(value: T | null | undefined, label: string): T => {
  if (value === null || value === undefined) throw new Error(`${label} is missing`);
  return value;
};
const stringField = (value: unknown, fallback: string): string =>
  typeof value === 'string' ? value : fallback;

const bodyData = (body: JsonObject): JsonObject => asRecord(body.data ?? body);

const receiptFor = async (
  database: JourneyOracleDatabase,
  response: Response,
  targetId: string,
): Promise<string> => {
  const requestId = response.headers()['x-correlation-id'];
  expect(requestId, '质量命令响应必须返回 correlation ID').toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
  );
  const body = asRecord(await response.json());
  const embedded = bodyData(body).receiptId;
  if (typeof embedded === 'string' && embedded) return embedded;
  const result = await database.query<{ id: string }>(
    `SELECT id FROM audit_events WHERE correlation_id=$1 AND target_id=$2 AND outcome='SUCCESS' ORDER BY occurred_at DESC,id DESC LIMIT 1`,
    [requestId, targetId],
  );
  expect(result.rows, '命令必须有对应的不可变审计回执').toHaveLength(1);
  return required(result.rows[0], 'audit receipt').id;
};

const committedObservation = async (
  database: JourneyOracleDatabase,
  response: Response,
  role: string,
  targetId: string,
): Promise<EvidenceObservation> => {
  expect(response.status(), '质量UI命令必须成功提交').toBe(201);
  return {
    outcome: 'committed',
    actorRole: role,
    objectId: targetId,
    receiptId: await receiptFor(database, response, targetId),
    requestId: response.headers()['x-correlation-id'] ?? '',
    statusCode: response.status(),
  };
};

const assertion = (
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
): EvidenceAssertion => ({ name, expected, actual });

const waitForPost = (page: Page, path: string) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === path,
    { timeout: 10_000 },
  );

const openQuality = async (page: Page) => {
  await page.goto('/#/quality-inspection');
  const tab = page.getByTestId('kt-qi-tab-inspections');
  await expect(tab).toBeVisible();
  await tab.click();
  await expect(page.getByTestId('kt-qi-inspections-ledger')).toBeVisible();
};

const findInspectionRow = async (page: Page, inspectionNumber: string) => {
  const row = page.getByRole('row').filter({ hasText: inspectionNumber });
  await expect(row).toHaveCount(1);
  await row.getByTestId('kt-qi-inspections-open').click();
  await expect(page.getByRole('dialog', { name: inspectionNumber })).toBeVisible();
};

const openInspection = async (
  page: Page,
  source: LogisticsSource,
  planVersionId: string,
  inspectionNumber: string,
): Promise<{ id: string; response: Response }> => {
  await page.reload();
  await openQuality(page);
  await page.getByRole('button', { name: /开立检验/ }).click();
  const rollSelect = page.getByRole('combobox', { name: '待检成品卷或退货批次', exact: true });
  const rollSearch = page.getByLabel('搜索成品卷', { exact: true });
  const sourceSearchResponse = page.waitForResponse(
    (response) => {
      if (response.request().method() !== 'GET') return false;
      const url = new URL(response.url());
      return (
        url.pathname === '/api/v1/quality-inspection-sources' &&
        url.searchParams.get('kind') === 'rolls' &&
        url.searchParams.get('query') === source.rollNumber
      );
    },
    { timeout: 10_000 },
  );
  await rollSearch.fill(source.rollNumber);
  const filteredSources = await sourceSearchResponse;
  expect(filteredSources.status()).toBe(200);
  const filteredBody = asRecord(await filteredSources.json());
  const filteredItems = Array.isArray(bodyData(filteredBody).items)
    ? (bodyData(filteredBody).items as unknown[])
    : [];
  expect(
    filteredItems.some((item) => asRecord(item).id === source.productionRollId),
    `搜索结果必须包含真实隔离卷 ${source.rollNumber}`,
  ).toBe(true);
  await expect(rollSelect.locator(`option[value="${source.productionRollId}"]`)).toHaveCount(1);
  const planSourceResponse = page.waitForResponse(
    (response) => {
      if (response.request().method() !== 'GET') return false;
      const url = new URL(response.url());
      return (
        url.pathname === '/api/v1/quality-inspection-sources' &&
        url.searchParams.get('kind') === 'plans' &&
        url.searchParams.get('itemVersionId') === source.itemVersionId
      );
    },
    { timeout: 10_000 },
  );
  await rollSelect.selectOption(source.productionRollId);
  const matchingPlans = await planSourceResponse;
  expect(matchingPlans.status()).toBe(200);
  const planBody = asRecord(await matchingPlans.json());
  const planItems = Array.isArray(bodyData(planBody).items)
    ? (bodyData(planBody).items as unknown[])
    : [];
  expect(
    planItems.some((item) => asRecord(item).id === planVersionId),
    `匹配该物料版本的计划列表必须含计划 ${planVersionId}`,
  ).toBe(true);
  const planSelect = page.getByRole('combobox', { name: '检验计划', exact: true });
  await expect(planSelect.locator(`option[value="${planVersionId}"]`)).toHaveCount(1);
  await planSelect.selectOption(planVersionId);
  await page.getByRole('button', { name: '继续填写检验单', exact: true }).click();
  const inspectionDialog = page.getByRole('dialog');
  await expect(inspectionDialog.getByLabel('已发布计划')).toHaveValue(planVersionId);
  await expect(inspectionDialog.getByLabel('成品卷号 · 批次')).toHaveValue(source.productionRollId);
  await page.getByLabel('检验单号').fill(inspectionNumber);
  await page.getByLabel('抽样数量').fill('1');
  const responsePromise = waitForPost(page, '/api/v1/quality-inspections');
  await page.getByRole('button', { name: '开立检验', exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  const body = bodyData(asRecord(await response.json()));
  const id = body.id;
  expect(id, '开立检验命令必须返回检验单ID').toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
  );
  await expect(page.getByText('开立批次检验成功', { exact: true })).toBeVisible();
  return { id: id as string, response };
};

const submitInspectionCommand = async (
  page: Page,
  inspectionId: string,
  action: 'sample' | 'complete' | 'cancel' | 'release',
  role: string,
  database: JourneyOracleDatabase,
  reason: string,
): Promise<EvidenceObservation> => {
  const labels = {
    sample: '开始抽样',
    complete: '完成检验',
    cancel: '取消检验',
    release: '放行批次',
  } as const;
  const label = labels[action];
  await page.getByRole('button', { name: label, exact: true }).click();
  const actionDialog = page.getByRole('dialog').last();
  const idempotencyKey = `QI-${inspectionId.replaceAll('-', '').toUpperCase().slice(0, 24)}-${action.toUpperCase()}`;
  await actionDialog.getByLabel(action === 'release' ? '处置理由' : '操作理由').fill(reason);
  await actionDialog.getByLabel('证据编号').fill(idempotencyKey);
  await actionDialog.getByLabel('幂等键').fill(idempotencyKey);
  const path = `/api/v1/quality-inspections/${inspectionId}/${action}`;
  const responsePromise = waitForPost(page, path);
  await actionDialog.getByRole('button', { name: `确认${label}`, exact: true }).click();
  const irreversibleConfirmation = page
    .getByRole('alertdialog')
    .filter({ hasText: '确认后将追加不可撤回的质量状态记录。' });
  if ((await irreversibleConfirmation.count()) > 0)
    await irreversibleConfirmation
      .getByRole('button', { name: `确认${label}`, exact: true })
      .click();
  const response = await responsePromise;
  return committedObservation(database, response, role, inspectionId);
};

const recordResult = async (
  page: Page,
  inspectionId: string,
  characteristicId: string,
  measuredNumeric: string,
  passed: boolean,
  role: string,
  database: JourneyOracleDatabase,
): Promise<EvidenceObservation> => {
  await page.getByRole('button', { name: '记录检验结果', exact: true }).click();
  const resultDialog = page.getByRole('dialog').last();
  await resultDialog.getByLabel('特性编号').selectOption(characteristicId);
  await resultDialog.getByLabel('实测数值').fill(measuredNumeric);
  await resultDialog.getByLabel('通过（true/false）').fill(String(passed));
  await resultDialog
    .getByLabel('备注')
    .fill(passed ? '复检符合冻结标准' : '首检结果超出冻结标准，隔离待复检');
  const key = `QI-${inspectionId.replaceAll('-', '').toUpperCase().slice(0, 24)}-RESULT-${passed ? 'PASS' : 'FAIL'}`;
  await resultDialog.getByLabel('幂等键').fill(key);
  const responsePromise = waitForPost(page, `/api/v1/quality-inspections/${inspectionId}/results`);
  await resultDialog.getByRole('button', { name: '保存结果', exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  return committedObservation(database, response, role, inspectionId);
};

const reloadInspection = async (page: Page, inspectionNumber: string) => {
  await page.reload();
  await openQuality(page);
  await findInspectionRow(page, inspectionNumber);
};

type SessionWriteProof = Readonly<{ generation: string; csrfToken: string }>;
type SameOriginWrite = Readonly<{ statusCode: number; requestId: string; body: JsonObject }>;

const sameOriginPost = (
  page: Page,
  path: string,
  headers: Readonly<Record<string, string>>,
  body: JsonObject,
): Promise<SameOriginWrite> =>
  page.evaluate(
    async ({ requestPath, requestHeaders, requestBody }) => {
      const response = await fetch(requestPath, {
        method: 'POST',
        credentials: 'same-origin',
        headers: requestHeaders,
        body: JSON.stringify(requestBody),
      });
      return {
        statusCode: response.status,
        requestId: response.headers.get('x-correlation-id') ?? '',
        body: (await response.json()) as JsonObject,
      };
    },
    { requestPath: path, requestHeaders: headers, requestBody: body },
  );

const requireAuthenticatedHeaders = (proof: SessionWriteProof, idempotencyKey: string) => {
  expect(proof.generation).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(proof.csrfToken).toMatch(/^v1\.s\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/u);
  return {
    headers: {
      'content-type': 'application/json',
      'x-kingturf-session-generation': proof.generation,
      'x-kingturf-csrf': proof.csrfToken,
      'Idempotency-Key': idempotencyKey,
    },
  };
};

const attemptFailedInspectionRelease = async (
  page: Page,
  inspectionNumber: string,
  inspectionId: string,
  database: JourneyOracleDatabase,
  role: string,
): Promise<
  Readonly<{
    observation: EvidenceObservation;
    lotQualityStatus: string;
    inspectionState: string;
    releaseReceipts: number;
  }>
> => {
  await reloadInspection(page, inspectionNumber);
  await page.getByRole('button', { name: '放行批次', exact: true }).click();
  const releaseDialog = page.getByRole('dialog').last();
  const blockedKey = `QI-${inspectionId.replaceAll('-', '').toUpperCase().slice(0, 24)}-BLOCKED-RELEASE`;
  await releaseDialog.getByLabel('处置理由').fill('首检失败的批次必须继续隔离');
  await releaseDialog.getByLabel('证据编号').fill(blockedKey);
  await releaseDialog.getByLabel('幂等键').fill(blockedKey);
  const path = `/api/v1/quality-inspections/${inspectionId}/release`;
  const responsePromise = waitForPost(page, path);
  await releaseDialog.getByRole('button', { name: '确认放行批次', exact: true }).click();
  const irreversibleConfirmation = page
    .getByRole('alertdialog')
    .filter({ hasText: '确认后将追加不可撤回的质量状态记录。' });
  if ((await irreversibleConfirmation.count()) > 0)
    await irreversibleConfirmation
      .getByRole('button', { name: '确认放行批次', exact: true })
      .click();
  const response = await responsePromise;
  expect(response.status(), '失败检验结果不得放行').toBe(409);
  const requestId = response.headers()['x-correlation-id'] ?? '';
  const lotState = (
    await database.query<{ quality_status: string; state: string; release_receipts: number }>(
      `SELECT q.quality_status,s.state,
       (SELECT count(*)::int FROM audit_events a WHERE a.correlation_id=$3 AND a.action='quality-inspection.released' AND a.target_id=$2) AS release_receipts
     FROM quality_inspections qi
     JOIN quality_inspection_effective_states s ON s.tenant_id=qi.tenant_id AND s.inspection_id=qi.id
     JOIN inventory_lot_effective_quality q ON q.tenant_id=qi.tenant_id AND q.lot_id=qi.lot_id
     WHERE qi.id=$1`,
      [inspectionId, inspectionId, requestId],
    )
  ).rows[0];
  expect(lotState, '失败 release 事务后须读取真实批次质量状态').toBeTruthy();
  expect(lotState?.state).toBe('COMPLETED');
  expect(lotState?.release_receipts).toBe(0);
  expect(lotState?.quality_status).toBe('QUARANTINE');
  const body = asRecord(await response.json());
  const actualErrorCode = stringField(asRecord(body.error).code, '');
  expect(actualErrorCode).toBe('conflict');
  return {
    observation: {
      outcome: 'rejected',
      actorRole: role,
      objectId: inspectionId,
      requestId,
      statusCode: response.status(),
      errorCode: actualErrorCode.toUpperCase(),
    },
    lotQualityStatus: required(lotState, 'lot state').quality_status,
    inspectionState: required(lotState, 'lot state').state,
    releaseReceipts: required(lotState, 'lot state').release_receipts,
  };
};

const attemptShipmentRequestForIsolatedRoll = async (
  page: Page,
  source: LogisticsSource,
  database: JourneyOracleDatabase,
  proof: SessionWriteProof,
): Promise<EvidenceObservation> => {
  const key = `T3-ISOLATED-${randomUUID().replaceAll('-', '').toUpperCase()}`;
  const { headers } = requireAuthenticatedHeaders(proof, key);
  const before =
    (
      await database.query<{ count: number }>(
        'SELECT count(*)::int count FROM shipment_release_requests WHERE tenant_id=$1 AND idempotency_key=$2',
        [source.tenantId, key],
      )
    ).rows[0]?.count ?? 0;
  const response = await sameOriginPost(page, '/api/v1/shipment-releases', headers, {
    requestNumber: key,
    salesOrderLineId: source.salesOrderLineId,
    productionRollId: source.productionRollId,
    reason: '验证隔离批次不能发货',
    idempotencyKey: key,
  });
  expect(response.statusCode, '未放行检验的隔离成品卷发运资格应由质量门禁拒绝').toBe(404);
  const after = (
    await database.query<{ count: number; quality_ok: boolean }>(
      `SELECT (SELECT count(*)::int FROM shipment_release_requests WHERE tenant_id=$1 AND idempotency_key=$2) count,
       (shipment_line_gates($1,$3,$4,$5,$6,$7,$8)->>'qualityOk')::boolean quality_ok`,
      [
        source.tenantId,
        key,
        source.salesOrderId,
        source.salesOrderLineId,
        source.productionOrderId,
        source.productionRollId,
        source.lotId,
        source.quantity,
      ],
    )
  ).rows[0];
  expect(before).toBe(0);
  expect(after?.count).toBe(0);
  expect(after?.quality_ok).toBe(false);
  const requestId = response.requestId;
  const actualErrorCode = stringField(asRecord(response.body.error).code, '');
  expect(actualErrorCode).toBe('not_found');
  return {
    outcome: 'rejected',
    actorRole: 'KT_SHIPMENT_REQUESTER',
    objectId: source.productionRollId,
    requestId,
    statusCode: response.statusCode,
    errorCode: actualErrorCode.toUpperCase(),
  };
};

async function submitWrongSourceProbe(
  page: Page,
  fixture: T3QualityFixture,
  source: LogisticsSource,
  proof: SessionWriteProof,
): Promise<EvidenceObservation> {
  expect(proof.generation).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(proof.csrfToken).toMatch(/^v1\.s\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/u);
  const fakeSourceId = randomUUID();
  const response = await sameOriginPost(
    page,
    '/api/v1/quality-inspections',
    {
      'content-type': 'application/json',
      'x-kingturf-session-generation': proof.generation,
      'x-kingturf-csrf': proof.csrfToken,
      'Idempotency-Key': `T3-WRONG-SOURCE-${fakeSourceId.replaceAll('-', '').toUpperCase()}`,
    },
    {
      inspectionNumber: `WRONG-${fakeSourceId.slice(0, 8).toUpperCase()}`,
      planVersionId: fixture.qualityPlanVersionId,
      lotId: source.lotId,
      sourceType: 'PRODUCTION_ROLL',
      sourceId: fakeSourceId,
      sampleSize: '1',
    },
  );
  expect(response.statusCode).toBe(409);
  const errorCode = asRecord(response.body.error).code;
  expect(errorCode).toBe('conflict');
  const requestId = response.requestId;
  expect(requestId).toBeTruthy();
  return {
    outcome: 'rejected',
    actorRole: fixture.inspectorRole ?? 'KT_QUALITY_INSPECTOR',
    objectId: fakeSourceId,
    requestId,
    statusCode: response.statusCode,
    errorCode: String(errorCode).toUpperCase(),
  };
}

/** T3 quality lifecycle: inspect three real rolls, hold and retest one, then release all three. */
export async function runT3QualitySteps(
  journey: Recorder,
  fixture: T3QualityFixture,
): Promise<
  Readonly<{
    rollIds: readonly string[];
    inspectionIds: readonly string[];
    reinspectionId: string;
    releasedRollIds: readonly string[];
  }>
> {
  const { page, viewport, recordStep, trackActorPage } = journey;
  const inspectorRole = fixture.inspectorRole ?? 'KT_QUALITY_INSPECTOR';
  const managerRole = fixture.managerRole ?? 'KT_QUALITY_MANAGER';
  if (inspectorRole === managerRole) throw new Error('检验与质量处置必须使用不同岗位');
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection)
    throw new Error('E2E_LOCAL_DATABASE_URL is required for independent quality evidence');
  const database = await openJourneyOracleDatabase(connection, journey);
  const browser = page.context().browser();
  if (!browser) throw new Error('独立质量经理浏览器上下文不可用');
  const managerContext = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
  });
  const managerPage = await managerContext.newPage();
  managerPage.setDefaultTimeout(10_000);
  managerPage.setDefaultNavigationTimeout(10_000);
  trackActorPage(managerPage);
  const requesterContext = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
  });
  const requesterPage = await requesterContext.newPage();
  requesterPage.setDefaultTimeout(10_000);
  requesterPage.setDefaultNavigationTimeout(10_000);
  trackActorPage(requesterPage);
  try {
    const sources = await Promise.all(
      [0, 1, 2].map((index) =>
        findLogisticsSourceByWorkOrder(journey, fixture.workOrderNumber, index),
      ),
    );
    expect(sources.map((source) => Number(source.quantity))).toEqual([4, 2, 4]);
    for (const source of sources) {
      expect(source.initialQualityPlanVersionId).toBe(fixture.qualityPlanVersionId);
      expect(source.qualityPlanVersionId).toBe(fixture.qualityReinspectionPlanVersionId);
      expect(source.initialQualityCharacteristicId).toBeTruthy();
      expect(source.qualityCharacteristicId).toBeTruthy();
    }
    const inspectorProof = await signInAsRole(page, inspectorRole);
    await openQuality(page);
    const inspectionNumbers = sources.map(
      (_, index) => `QI-${randomUUID().slice(0, 12).toUpperCase()}-${String(index + 1)}`,
    );
    const inspections: { id: string; response: Response }[] = [];
    const inspectionObservations: EvidenceObservation[] = [];
    for (let index = 0; index < sources.length; index++) {
      const inspection = await openInspection(
        page,
        required(sources[index], `source ${String(index)}`),
        fixture.qualityPlanVersionId,
        required(inspectionNumbers[index], `inspection number ${String(index)}`),
      );
      inspections.push(inspection);
      // Capture the response body before the next iteration reloads the page and invalidates it.
      inspectionObservations.push(
        await committedObservation(database, inspection.response, inspectorRole, inspection.id),
      );
    }
    recordStep('quality.inspection.open', inspectionObservations, [
      assertion('three_rolls_inspected', 3, inspections.length),
    ]);

    const sampleObservations: EvidenceObservation[] = [];
    for (let index = 0; index < inspections.length; index++) {
      await reloadInspection(
        page,
        required(inspectionNumbers[index], `inspection number ${String(index)}`),
      );
      sampleObservations.push(
        await submitInspectionCommand(
          page,
          required(inspections[index], `inspection ${String(index)}`).id,
          'sample',
          inspectorRole,
          database,
          '按计划开始抽样',
        ),
      );
    }
    recordStep('quality.inspection.sample', sampleObservations, [
      assertion('three_rolls_sampled', 3, sampleObservations.length),
    ]);

    const isolateIndex = fixture.isolationRollIndex ?? 0;
    const isolatedSource = required(sources[isolateIndex], 'isolated source');
    const isolatedInspection = required(inspections[isolateIndex], 'isolated inspection');
    const firstResultObservations: EvidenceObservation[] = [];
    for (let index = 0; index < inspections.length; index++) {
      await reloadInspection(
        page,
        required(inspectionNumbers[index], `inspection number ${String(index)}`),
      );
      const passed = index !== isolateIndex;
      firstResultObservations.push(
        await recordResult(
          page,
          required(inspections[index], `inspection ${String(index)}`).id,
          required(
            required(sources[index], `source ${String(index)}`).initialQualityCharacteristicId,
            `initial characteristic ${String(index)}`,
          ),
          passed ? fixture.qualityPassSample : fixture.qualityFailSample,
          passed,
          inspectorRole,
          database,
        ),
      );
    }
    const firstResults: { measured_numeric: string; passed: boolean }[] = await Promise.all(
      inspections.map(async ({ id }) => {
        const result = (
          await database.query<{ measured_numeric: string; passed: boolean }>(
            `SELECT measured_numeric::text,passed FROM quality_inspection_results WHERE tenant_id=$1 AND inspection_id=$2 ORDER BY id DESC LIMIT 1`,
            [required(sources[0], 'first source').tenantId, id],
          )
        ).rows[0];
        expect(result, '首检测量结果必须从真实质量台账读取').toBeTruthy();
        return required(result, 'first inspection result');
      }),
    );
    recordStep('quality.inspection.result', firstResultObservations, [
      assertion(
        'isolated_first_inspection_failed',
        false,
        firstResults[isolateIndex]?.passed ?? null,
      ),
      assertion(
        'isolated_failure_sample_value',
        Number(fixture.qualityFailSample),
        Number(firstResults[isolateIndex]?.measured_numeric),
      ),
      ...firstResults.flatMap((result, index) =>
        index === isolateIndex
          ? []
          : [assertion(`roll_${String(index + 1)}_first_inspection_passed`, true, result.passed)],
      ),
    ]);

    const firstCompletionObservations: EvidenceObservation[] = [];
    for (let index = 0; index < inspections.length; index++) {
      await reloadInspection(
        page,
        required(inspectionNumbers[index], `inspection number ${String(index)}`),
      );
      firstCompletionObservations.push(
        await submitInspectionCommand(
          page,
          required(inspections[index], `inspection ${String(index)}`).id,
          'complete',
          inspectorRole,
          database,
          '按计划记录完所有检验结果',
        ),
      );
    }
    recordStep('quality.inspection.complete', firstCompletionObservations, [
      assertion('three_first_inspections_completed', 3, firstCompletionObservations.length),
    ]);

    await signInAsRole(managerPage, managerRole);
    await openQuality(managerPage);
    const blockedQualityRelease = await attemptFailedInspectionRelease(
      managerPage,
      required(inspectionNumbers[isolateIndex], 'isolated inspection number'),
      isolatedInspection.id,
      database,
      managerRole,
    );
    const requesterProof = await signInAsRole(requesterPage, 'KT_SHIPMENT_REQUESTER');
    const blockedShipmentRequest = await attemptShipmentRequestForIsolatedRoll(
      requesterPage,
      isolatedSource,
      database,
      requesterProof,
    );
    await writeQualityIsolationHandoff(journey, {
      orderId: isolatedSource.salesOrderId,
      rollId: isolatedSource.productionRollId,
      statusCode: blockedShipmentRequest.statusCode,
      errorCode: (blockedShipmentRequest.errorCode ?? '').toLowerCase(),
      correlationId: blockedShipmentRequest.requestId,
      observedState: blockedQualityRelease.lotQualityStatus,
    });
    recordStep(
      'quality.isolate-roll',
      [blockedQualityRelease.observation, blockedShipmentRequest],
      [
        assertion(
          'failed_release_keeps_lot_quarantined',
          'QUARANTINE',
          blockedQualityRelease.lotQualityStatus,
        ),
        assertion('failed_release_has_no_audit_receipt', 0, blockedQualityRelease.releaseReceipts),
        assertion(
          'failed_inspection_remains_completed',
          'COMPLETED',
          blockedQualityRelease.inspectionState,
        ),
        assertion(
          'isolated_roll_shipment_request_rejected',
          'rejected',
          blockedShipmentRequest.outcome,
        ),
      ],
    );

    const reinspectionNumber = `QI-RE-${randomUUID().slice(0, 12).toUpperCase()}`;
    const reinspection = await openInspection(
      page,
      isolatedSource,
      fixture.qualityReinspectionPlanVersionId,
      reinspectionNumber,
    );
    const reinspectionFacts = (
      await database.query<{ source_id: string; inspection_plan_version_id: string }>(
        'SELECT source_id,inspection_plan_version_id FROM quality_inspections WHERE tenant_id=$1 AND id=$2',
        [isolatedSource.tenantId, reinspection.id],
      )
    ).rows[0];
    recordStep(
      'quality.inspection.reinspect',
      [await committedObservation(database, reinspection.response, inspectorRole, reinspection.id)],
      [
        assertion(
          'reinspection_uses_same_roll',
          isolatedSource.productionRollId,
          reinspectionFacts?.source_id ?? null,
        ),
        assertion(
          'reinspection_uses_new_plan_version',
          fixture.qualityReinspectionPlanVersionId,
          reinspectionFacts?.inspection_plan_version_id ?? null,
        ),
      ],
    );
    await reloadInspection(page, reinspectionNumber);
    const resample = await submitInspectionCommand(
      page,
      reinspection.id,
      'sample',
      inspectorRole,
      database,
      '按复检计划重新抽样',
    );
    const resampleState = (
      await database.query<{ state: string }>(
        'SELECT state FROM quality_inspection_effective_states WHERE tenant_id=$1 AND inspection_id=$2',
        [isolatedSource.tenantId, reinspection.id],
      )
    ).rows[0]?.state;
    recordStep(
      'quality.inspection.sample-recheck',
      [resample],
      [assertion('isolated_roll_resampled', 'SAMPLED', resampleState ?? null)],
    );

    const reinspectionResult = await recordResult(
      page,
      reinspection.id,
      required(isolatedSource.qualityCharacteristicId, 'reinspection characteristic'),
      fixture.qualityPassSample,
      true,
      inspectorRole,
      database,
    );
    const reinspectionResultFacts = (
      await database.query<{
        measured_numeric: string;
        passed: boolean;
        characteristic_id: string;
      }>(
        `SELECT measured_numeric::text,passed,characteristic_id FROM quality_inspection_results WHERE tenant_id=$1 AND inspection_id=$2 ORDER BY id DESC LIMIT 1`,
        [isolatedSource.tenantId, reinspection.id],
      )
    ).rows[0];
    recordStep(
      'quality.inspection.result-recheck',
      [reinspectionResult],
      [
        assertion(
          'reinspection_value_passes_frozen_spec',
          true,
          reinspectionResultFacts?.passed ?? false,
        ),
        assertion(
          'reinspection_expected_measurement',
          Number(fixture.qualityPassSample),
          Number(reinspectionResultFacts?.measured_numeric),
        ),
        assertion(
          'reinspection_uses_v2_characteristic',
          isolatedSource.qualityCharacteristicId,
          reinspectionResultFacts?.characteristic_id ?? null,
        ),
      ],
    );
    await reloadInspection(page, reinspectionNumber);
    const reinspectionCompletion = await submitInspectionCommand(
      page,
      reinspection.id,
      'complete',
      inspectorRole,
      database,
      '复检计划必检项均已通过',
    );
    const reinspectionState = (
      await database.query<{ state: string }>(
        'SELECT state FROM quality_inspection_effective_states WHERE tenant_id=$1 AND inspection_id=$2',
        [isolatedSource.tenantId, reinspection.id],
      )
    ).rows[0]?.state;
    recordStep(
      'quality.inspection.complete-recheck',
      [reinspectionCompletion],
      [assertion('isolated_roll_reinspection_completed', 'COMPLETED', reinspectionState ?? null)],
    );

    const releaseObservations: EvidenceObservation[] = [];
    for (let index = 0; index < inspections.length; index++) {
      const useReinspection = index === isolateIndex;
      const id = useReinspection
        ? reinspection.id
        : required(inspections[index], `inspection ${String(index)}`).id;
      const number = useReinspection
        ? reinspectionNumber
        : required(inspectionNumbers[index], `inspection number ${String(index)}`);
      await reloadInspection(managerPage, number);
      releaseObservations.push(
        await submitInspectionCommand(
          managerPage,
          id,
          'release',
          managerRole,
          database,
          '复核结果符合放行标准',
        ),
      );
    }
    const releaseStates: (string | null)[] = await Promise.all(
      sources.map(
        async (source) =>
          (
            await database.query<{ quality_status: string }>(
              'SELECT quality_status FROM inventory_lot_effective_quality WHERE tenant_id=$1 AND lot_id=$2',
              [source.tenantId, source.lotId],
            )
          ).rows[0]?.quality_status ?? null,
      ),
    );
    recordStep('quality.release-rolls', releaseObservations, [
      assertion(
        'all_inspection_releases_have_audit_uuid',
        3,
        releaseObservations.filter((observation) =>
          /^[0-9a-f-]{36}$/iu.test(observation.receiptId ?? ''),
        ).length,
      ),
      ...releaseStates.map((state, index) =>
        assertion(`roll_${String(index + 1)}_quality_released`, 'RELEASED', state),
      ),
    ]);

    const wrongSource = await submitWrongSourceProbe(
      page,
      fixture,
      required(sources[0], 'first source'),
      inspectorProof,
    );
    const invalidSourceRows = await database.query<{ count: number }>(
      'SELECT count(*)::int count FROM quality_inspections WHERE tenant_id=$1 AND source_id=$2',
      [required(sources[0], 'first source').tenantId, wrongSource.objectId],
    );
    const invalidCount = invalidSourceRows.rows[0]?.count;
    expect(invalidCount).toBe(0);
    recordStep(
      'quality.reject-wrong-source',
      [wrongSource],
      [
        assertion('forged_roll_source_rejected', true, wrongSource.outcome === 'rejected'),
        assertion('forged_roll_source_inspections', 0, invalidCount ?? -1),
      ],
    );
    return {
      rollIds: sources.map((source) => source.productionRollId),
      inspectionIds: inspections.map((inspection) => inspection.id),
      reinspectionId: reinspection.id,
      releasedRollIds: sources.map((source) => source.productionRollId),
    };
  } finally {
    await requesterContext.close();
    await managerContext.close();
    await database.close();
  }
}
