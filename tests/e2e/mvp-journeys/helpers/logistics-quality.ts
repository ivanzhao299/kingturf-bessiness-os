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
type Recorder = Pick<JourneyRunContext, 'recordStep' | 'viewport'> &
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
    `SELECT id FROM audit_events WHERE correlation_id=$1 AND target_id=$2 AND outcome='SUCCESS' ORDER BY created_at DESC,id DESC LIMIT 1`,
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
  await expect(page.getByText(inspectionNumber, { exact: false }).last()).toBeVisible();
};

const openInspection = async (
  page: Page,
  source: LogisticsSource,
  planVersionId: string,
  inspectionNumber: string,
): Promise<{ id: string; response: Response }> => {
  await page.getByRole('button', { name: /开立检验/ }).click();
  const rollSelect = page.getByLabel('待检成品卷或退货批次', { exact: true });
  await expect(rollSelect.locator(`option[value="${source.productionRollId}"]`)).toHaveCount(1);
  await rollSelect.selectOption(source.productionRollId);
  const planSelect = page.getByLabel('检验计划', { exact: true });
  await expect(planSelect.locator(`option[value="${planVersionId}"]`)).toHaveCount(1);
  await planSelect.selectOption(planVersionId);
  await page.getByRole('button', { name: '继续填写检验单', exact: true }).click();
  await page.getByLabel('检验单号', { exact: true }).fill(inspectionNumber);
  await page.getByLabel('抽样数量', { exact: true }).fill('1');
  const responsePromise = waitForPost(page, '/api/v1/quality-inspections');
  await page.getByRole('button', { name: '开立检验', exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  const body = bodyData(asRecord(await response.json()));
  const id = body.id;
  expect(id, '开立检验命令必须返回检验单ID').toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{12}$/iu,
  );
  await expect(page.getByText(`${inspectionNumber}成功`)).toBeVisible();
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
  await page
    .getByLabel(action === 'release' ? '处置理由' : '操作理由', { exact: true })
    .fill(reason);
  await page
    .getByLabel('证据编号', { exact: true })
    .fill(`${inspectionId}-${action.toUpperCase()}`);
  const idempotencyKey = `${inspectionId}-${action.toUpperCase()}`;
  await page.getByLabel('幂等键', { exact: true }).fill(idempotencyKey);
  const path = `/api/v1/quality-inspections/${inspectionId}/${action}`;
  const responsePromise = waitForPost(page, path);
  await page.getByRole('button', { name: `确认${label}`, exact: true }).click();
  if (action === 'cancel' || action === 'release')
    await page
      .getByRole('dialog')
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
  await page.getByLabel('特性编号', { exact: true }).selectOption(characteristicId);
  await page.getByLabel('实测数值', { exact: true }).fill(measuredNumeric);
  await page.getByLabel('通过（true/false）', { exact: true }).fill(String(passed));
  await page
    .getByLabel('备注', { exact: true })
    .fill(passed ? '复检符合冻结标准' : '首检结果超出冻结标准，隔离待复检');
  const key = `${inspectionId}-RESULT-${passed ? 'PASS' : 'FAIL'}`;
  await page.getByLabel('幂等键', { exact: true }).fill(key);
  const responsePromise = waitForPost(page, `/api/v1/quality-inspections/${inspectionId}/results`);
  await page.getByRole('button', { name: '保存结果', exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  return committedObservation(database, response, role, inspectionId);
};

const reloadInspection = async (page: Page, inspectionNumber: string) => {
  await page.reload();
  await openQuality(page);
  await findInspectionRow(page, inspectionNumber);
};

const requireAuthenticatedHeaders = async (page: Page, idempotencyKey: string) => {
  const origin = new URL(page.url()).origin;
  const response = await page.context().request.get(`${origin}/api/v1/auth/session`);
  expect(response.status()).toBe(200);
  const session = asRecord(await response.json());
  const generation = stringField(session.generation, '');
  const csrf = stringField(session.csrfToken, '');
  expect(generation).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(csrf).toMatch(/^v1\.s\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/u);
  return {
    origin,
    headers: {
      'content-type': 'application/json',
      'x-kingturf-session-generation': generation,
      'x-kingturf-csrf': csrf,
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
  await page.getByLabel('处置理由', { exact: true }).fill('首检失败的批次必须继续隔离');
  await page.getByLabel('证据编号', { exact: true }).fill(`${inspectionId}-BLOCKED-RELEASE`);
  await page.getByLabel('幂等键', { exact: true }).fill(`${inspectionId}-BLOCKED-RELEASE`);
  const path = `/api/v1/quality-inspections/${inspectionId}/release`;
  const responsePromise = waitForPost(page, path);
  await page.getByRole('button', { name: '确认放行批次', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认放行批次', exact: true }).click();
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
  return {
    observation: {
      outcome: 'rejected',
      actorRole: role,
      objectId: inspectionId,
      requestId,
      statusCode: response.status(),
      errorCode: stringField(asRecord(body.error).code, 'conflict'),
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
): Promise<EvidenceObservation> => {
  const key = `T3-ISOLATED-${randomUUID()}`;
  const { origin, headers } = await requireAuthenticatedHeaders(page, key);
  const before =
    (
      await database.query<{ count: number }>(
        'SELECT count(*)::int count FROM shipment_release_requests WHERE tenant_id=$1 AND idempotency_key=$2',
        [source.tenantId, key],
      )
    ).rows[0]?.count ?? 0;
  const response = await page.context().request.post(`${origin}/api/v1/shipment-releases`, {
    headers,
    data: {
      requestNumber: key,
      salesOrderLineId: source.salesOrderLineId,
      productionRollId: source.productionRollId,
      reason: '验证隔离批次不能发货',
      idempotencyKey: key,
    },
  });
  expect([400, 404, 409]).toContain(response.status());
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
  const body = asRecord(await response.json());
  const requestId = response.headers()['x-correlation-id'] ?? '';
  return {
    outcome: 'rejected',
    actorRole: 'KT_SHIPMENT_REQUESTER',
    objectId: source.productionRollId,
    requestId,
    statusCode: response.status(),
    errorCode: stringField(asRecord(body.error).code, 'conflict'),
  };
};

async function submitWrongSourceProbe(
  page: Page,
  fixture: T3QualityFixture,
  source: LogisticsSource,
): Promise<EvidenceObservation> {
  const origin = new URL(page.url()).origin;
  const sessionResponse = await page.context().request.get(`${origin}/api/v1/auth/session`);
  expect(sessionResponse.status()).toBe(200);
  const session = asRecord(await sessionResponse.json());
  const generation = stringField(session.generation, '');
  const csrf = stringField(session.csrfToken, '');
  expect(generation).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(csrf).toMatch(/^v1\.s\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/u);
  const fakeSourceId = randomUUID();
  const response = await page.context().request.post(`${origin}/api/v1/quality-inspections`, {
    headers: {
      'content-type': 'application/json',
      'x-kingturf-session-generation': generation,
      'x-kingturf-csrf': csrf,
      'Idempotency-Key': `T3-WRONG-SOURCE-${fakeSourceId}`,
    },
    data: {
      inspectionNumber: `WRONG-${fakeSourceId.slice(0, 8)}`,
      planVersionId: fixture.qualityPlanVersionId,
      lotId: source.lotId,
      sourceType: 'PRODUCTION_ROLL',
      sourceId: fakeSourceId,
      sampleSize: '1',
    },
  });
  expect([400, 403, 404, 409]).toContain(response.status());
  const body = asRecord(await response.json());
  const errorCode = stringField(asRecord(body.error).code, 'rejected');
  const requestId = response.headers()['x-correlation-id'];
  expect(requestId).toBeTruthy();
  return {
    outcome: 'rejected',
    actorRole: fixture.inspectorRole ?? 'KT_QUALITY_INSPECTOR',
    objectId: fakeSourceId,
    requestId: requestId ?? '',
    statusCode: response.status(),
    errorCode,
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
  const { page, viewport, recordStep } = journey;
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
  const requesterContext = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
  });
  const requesterPage = await requesterContext.newPage();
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
    await signInAsRole(page, inspectorRole);
    await openQuality(page);
    const inspectionNumbers = sources.map(
      (_, index) => `QI-${randomUUID().slice(0, 12)}-${String(index + 1)}`,
    );
    const inspections: { id: string; response: Response }[] = [];
    for (let index = 0; index < sources.length; index++) {
      inspections.push(
        await openInspection(
          page,
          required(sources[index], `source ${String(index)}`),
          fixture.qualityPlanVersionId,
          required(inspectionNumbers[index], `inspection number ${String(index)}`),
        ),
      );
    }
    recordStep(
      'quality.inspection.open',
      await Promise.all(
        inspections.map(({ id, response }) =>
          committedObservation(database, response, inspectorRole, id),
        ),
      ),
      [assertion('三张实物卷已各自开立检验', 3, inspections.length)],
    );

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
      assertion('三卷均已开始抽样', 3, sampleObservations.length),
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
      assertion('受阻卷首检为规格外失败结果', false, firstResults[isolateIndex]?.passed ?? null),
      assertion(
        '受阻卷首检记录指定样本值',
        Number(fixture.qualityFailSample),
        Number(firstResults[isolateIndex]?.measured_numeric),
      ),
      ...firstResults.flatMap((result, index) =>
        index === isolateIndex
          ? []
          : [assertion(`第${String(index + 1)}卷首检通过`, true, result.passed)],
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
      assertion('三份首检均已完成', 3, firstCompletionObservations.length),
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
    await signInAsRole(requesterPage, 'KT_SHIPMENT_REQUESTER');
    const blockedShipmentRequest = await attemptShipmentRequestForIsolatedRoll(
      requesterPage,
      isolatedSource,
      database,
    );
    await writeQualityIsolationHandoff(journey, {
      orderId: isolatedSource.salesOrderId,
      rollId: isolatedSource.productionRollId,
      statusCode: blockedShipmentRequest.statusCode,
      errorCode: blockedShipmentRequest.errorCode ?? '',
      correlationId: blockedShipmentRequest.requestId,
      observedState: blockedQualityRelease.lotQualityStatus,
    });
    recordStep(
      'quality.isolate-roll',
      [blockedQualityRelease.observation, blockedShipmentRequest],
      [
        assertion('失败放行被拒后批次仍隔离', 'QUARANTINE', blockedQualityRelease.lotQualityStatus),
        assertion('失败检验未写入放行审计', 0, blockedQualityRelease.releaseReceipts),
        assertion('失败检验记录保留待复检态', 'COMPLETED', blockedQualityRelease.inspectionState),
        assertion('隔离卷不能成为可发货申请', 'rejected', blockedShipmentRequest.outcome),
      ],
    );

    const reinspectionNumber = `QI-RE-${randomUUID().slice(0, 12)}`;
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
          '复检绑定同一物理卷',
          isolatedSource.productionRollId,
          reinspectionFacts?.source_id ?? null,
        ),
        assertion(
          '复检使用新发布的计划版本',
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
      [assertion('隔离卷已重新抽样', 'SAMPLED', resampleState ?? null)],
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
        assertion('复检测量值通过冻结质量规格', true, reinspectionResultFacts?.passed ?? false),
        assertion(
          '复检记录了预期数值',
          Number(fixture.qualityPassSample),
          Number(reinspectionResultFacts?.measured_numeric),
        ),
        assertion(
          '复检使用v2冻结特性',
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
      [assertion('受阻卷复检已完成', 'COMPLETED', reinspectionState ?? null)],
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
        '每张检验放行均有审计UUID',
        3,
        releaseObservations.filter((observation) =>
          /^[0-9a-f-]{36}$/iu.test(observation.receiptId ?? ''),
        ).length,
      ),
      ...releaseStates.map((state, index) =>
        assertion(`实物卷${String(index + 1)}质量状态已放行`, 'RELEASED', state),
      ),
    ]);

    const wrongSource = await submitWrongSourceProbe(
      page,
      fixture,
      required(sources[0], 'first source'),
    );
    recordStep(
      'quality.reject-wrong-source',
      [wrongSource],
      [assertion('伪造卷来源未产生质量检验单', true, wrongSource.outcome === 'rejected')],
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
