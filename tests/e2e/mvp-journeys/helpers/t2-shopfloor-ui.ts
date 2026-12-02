import { expect, type Page } from '@playwright/test';
import {
  signInAsRole,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from '../../journey-driver';
import type { Allocation, OrderLine, T2Database, T2Fixture } from './t2-procurement';

type Json = Record<string, unknown>;
type ApiResult = Readonly<{ status: number; requestId: string; body: Json }>;
type BomLine = Readonly<{
  component_item_version_id: string;
  quantity: string;
  scrap_basis_points: number;
}>;
type OutputRoll = Readonly<{
  rollId: string;
  lotId: string;
  salesOrderLineId: string;
  quantity: string;
  rollNumber: string;
}>;
type ShopfloorInput = Readonly<{
  fixture: T2Fixture;
  database: T2Database;
  productionProposalId: string;
  frozenBomVersionId: string;
  itemVersionId: string;
  routingVersionId: string;
  workOrderNumber: string;
  plannedQuantity: '10';
  plannedStartAt: string;
  plannedDueAt: string;
  materialItemVersionId: string;
  materialLotId: string;
  materialLocationId: string;
  finishedRollLocationId: string;
  materialIssueQuantity: string;
  orderLines: readonly OrderLine[];
}>;

const exact = (
  name: string,
  expected: string | number | boolean,
  actual: string | number | boolean,
): EvidenceAssertion => ({ name, expected, actual });
const required = <T>(value: T | null | undefined, label: string): T => {
  if (value === null || value === undefined) throw new Error(`${label} is missing`);
  return value;
};
const uuid = (value: unknown, label: string): string => {
  expect(value, `${label} must be a UUID`).toMatch(/^[0-9a-f-]{36}$/iu);
  return String(value);
};
const object = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const dateInput = (value: string): string => value.slice(0, 10);
const safeToken = (value: string): string =>
  value
    .replaceAll(/[^A-Za-z0-9-]/gu, '')
    .slice(-20)
    .toUpperCase();

async function signIn(page: Page, role: string) {
  await page.goto('/');
  const profile = page.locator('summary.profile-chip');
  const login = page.getByPlaceholder('账号');
  await expect(
    profile.or(login),
    'auth state should settle before switching T2 actors',
  ).toBeVisible();
  if (await profile.isVisible()) {
    await profile.click();
    await page.getByRole('button', { name: '退出登录', exact: true }).click();
    await expect(login).toBeVisible();
  }
  return signInAsRole(page, role);
}

async function submitAndObserve(
  page: Page,
  method: string,
  path: string,
  submit: () => Promise<void>,
): Promise<ApiResult> {
  const responsePromise = page.waitForResponse((response) => {
    const request = response.request();
    return request.method() === method && new URL(response.url()).pathname === path;
  });
  await submit();
  const response = await responsePromise;
  const requestId =
    response.headers()['x-correlation-id'] ?? response.request().headers()['x-correlation-id'];
  expect(requestId, `${method} ${path} must have a correlation id`).toMatch(/^[0-9a-f-]{36}$/iu);
  return {
    status: response.status(),
    requestId: required(requestId, `${method} ${path} correlation id`),
    body: object(await response.json().catch(() => ({}))),
  };
}

async function auditObservation(
  database: T2Database,
  action: string,
  targetId: string,
  result: ApiResult,
  actorRole: string,
): Promise<EvidenceObservation> {
  const receipt = await database.query<{ id: string }>(
    `SELECT id FROM audit_events
      WHERE action=$1 AND target_id=$2 AND correlation_id=$3 AND outcome='SUCCESS'`,
    [action, targetId, result.requestId],
  );
  expect(receipt.rows, `${action} must have one immutable audit receipt`).toHaveLength(1);
  return {
    outcome: 'committed',
    actorRole,
    objectId: targetId,
    requestId: result.requestId,
    statusCode: result.status,
    receiptId: uuid(receipt.rows[0]?.id, `${action} audit receipt`),
  };
}

async function openBomVersion(
  page: Page,
  bomVersionId: string,
  bomCode: string,
  versionNumber: number,
): Promise<void> {
  await page.goto('/#/manufacturing/boms');
  const search = page.getByTestId('kt-bom-search');
  await search.fill(bomCode);
  await page.getByTestId('kt-bom-search-submit').click();
  const row = page
    .locator('tr')
    .filter({ hasText: bomCode })
    .filter({ hasText: `第 ${String(versionNumber)} 版` });
  await expect(row, `BOM ${bomCode} must be visible in the console`).toBeVisible();
  await row.getByTestId('kt-bom-open').click();
  const drawer = page.locator('.detail-drawer');
  await expect(drawer).toBeVisible();
  const versionAction = drawer.getByRole('button', {
    name: `从第 ${String(versionNumber)} 版新建版本`,
    exact: true,
  });
  await expect(
    versionAction,
    `BOM version ${bomVersionId} must be available as source`,
  ).toBeVisible();
  await versionAction.click();
  await expect(page.getByTestId('kt-bom-create-options')).toBeVisible();
}

async function publishDraftBom(page: Page, publishPathVersionId: string): Promise<ApiResult> {
  const drawer = page.locator('.detail-drawer');
  const publish = drawer.getByTestId('kt-bom-publish-version');
  await expect(publish).toBeVisible();
  await publish.click();
  const confirm = page.getByRole('button', { name: '确认发布', exact: true });
  await expect(confirm).toBeVisible();
  const path = `/api/v1/manufacturing-boms/${publishPathVersionId}/publish`;
  const responsePromise = page.waitForResponse((response) => {
    const request = response.request();
    return request.method() === 'PUT' && new URL(response.url()).pathname === path;
  });
  await confirm.click();
  const response = await responsePromise;
  const requestId =
    response.headers()['x-correlation-id'] ?? response.request().headers()['x-correlation-id'];
  expect(requestId).toMatch(/^[0-9a-f-]{36}$/iu);
  return {
    status: response.status(),
    requestId: required(requestId, `PUT ${path} correlation id`),
    body: object(await response.json().catch(() => ({}))),
  };
}

/** Creates and publishes a test-only BOM version through the same console used by master-data staff. */
export async function prepareT2SampleBomUiSteps(
  journey: JourneyRunContext,
  input: Readonly<{
    fixture: T2Fixture;
    database: T2Database;
    effectiveAt: string;
    runToken: string;
  }>,
): Promise<{ scenarioBomVersionId: string }> {
  const { page, recordStep } = journey;
  const { fixture, database } = input;
  expect(input.runToken).not.toBe('');
  const source = await database.query<{
    id: string;
    code: string;
    version: number;
    lines: BomLine[];
  }>(
    `SELECT b.id,b.code,v.version,json_agg(json_build_object(
       'component_item_version_id',l.component_item_version_id,
       'quantity',l.quantity::text,'scrap_basis_points',l.scrap_basis_points
     ) ORDER BY l.line_number) AS lines
       FROM manufacturing_boms b
       JOIN manufacturing_bom_versions v ON v.tenant_id=b.tenant_id AND v.bom_id=b.id
       JOIN manufacturing_bom_lines l ON l.tenant_id=v.tenant_id AND l.bom_version_id=v.id
      WHERE b.tenant_id=$1 AND v.id=$2 AND v.status='PUBLISHED'
      GROUP BY b.id,b.code,v.version`,
    [fixture.companyId, fixture.bomV1Id],
  );
  expect(source.rows).toHaveLength(1);
  const bom = required(source.rows[0], 'published source BOM');
  expect(
    bom.lines.some((line) => line.component_item_version_id === fixture.purchaseItemVersionId),
    'source BOM must contain the purchased backing component',
  ).toBe(true);

  const actorRole = 'KT_MFG_MASTER_DATA_ENGINEER';
  await signIn(page, actorRole);
  await openBomVersion(page, fixture.bomV1Id, bom.code, bom.version);
  const componentSelects = page.locator(
    '.detail-drawer select[name="component"], .detail-drawer select[name$=":component"]',
  );
  const scrapInputs = page.locator(
    '.detail-drawer input[name="scrap"], .detail-drawer input[name$=":scrap"]',
  );
  const quantityInputs = page.locator(
    '.detail-drawer input[name="quantity"], .detail-drawer input[name$=":quantity"]',
  );
  let backingIndex = -1;
  for (let index = 0; index < (await componentSelects.count()); index += 1) {
    if ((await componentSelects.nth(index).inputValue()) === fixture.purchaseItemVersionId)
      backingIndex = index;
  }
  expect(
    backingIndex,
    'backing material component must remain selected from source BOM',
  ).toBeGreaterThanOrEqual(0);
  await quantityInputs.nth(backingIndex).fill('1');
  await scrapInputs.nth(backingIndex).fill('0');
  await page.locator('.detail-drawer input[name="effectiveAt"]').fill(dateInput(input.effectiveAt));

  const rootVersionPath = `/api/v1/manufacturing-boms/${bom.id}/versions`;
  const create = await submitAndObserve(page, 'POST', rootVersionPath, async () => {
    await page.getByRole('button', { name: '保存 BOM 草稿', exact: true }).click();
  });
  expect(create.status, `sample BOM draft creation failed: ${JSON.stringify(create.body)}`).toBe(
    201,
  );
  const scenarioBomVersionId = uuid(create.body.id, 'scenario BOM version id');
  const versionReceipt = await auditObservation(
    database,
    'bom.version-created',
    bom.id,
    create,
    actorRole,
  );

  const published = await publishDraftBom(page, scenarioBomVersionId);
  expect(published.status, `sample BOM publish failed: ${JSON.stringify(published.body)}`).toBe(
    201,
  );
  const publishReceipt = await auditObservation(
    database,
    'bom.published',
    scenarioBomVersionId,
    published,
    actorRole,
  );
  const effectiveLine = await database.query<{ quantity: string; scrap_basis_points: number }>(
    `SELECT quantity::text,scrap_basis_points FROM manufacturing_bom_lines
      WHERE tenant_id=$1 AND bom_version_id=$2 AND component_item_version_id=$3`,
    [fixture.companyId, scenarioBomVersionId, fixture.purchaseItemVersionId],
  );
  expect(effectiveLine.rows).toEqual([{ quantity: '1.000000', scrap_basis_points: 0 }]);
  recordStep(
    'demand.prepare-sample-bom',
    [versionReceipt, publishReceipt],
    [
      exact('sample_bom_backing_line_quantity', '1.000000', effectiveLine.rows[0]?.quantity ?? ''),
      exact(
        'sample_bom_backing_line_scrap_basis_points',
        0,
        effectiveLine.rows[0]?.scrap_basis_points ?? -1,
      ),
    ],
  );
  return { scenarioBomVersionId };
}

async function submitTransition(
  page: Page,
  orderNumber: string,
  actionLabel: string,
  method: string,
  path: string,
  reason: string,
  evidence: string,
): Promise<ApiResult> {
  await openWorkOrder(page, orderNumber);
  await page.getByTestId('kt-wo-transition').click();
  const transition = page.locator('.detail-drawer:visible').last();
  await transition.getByLabel('操作理由').fill(reason);
  await transition.getByLabel('证据编号').fill(evidence);
  return submitAndObserve(page, method, path, async () => {
    await transition.getByRole('button', { name: '确认执行', exact: true }).click();
  }).then((result) => {
    expect(result.status, `${actionLabel} transition should commit`).toBe(201);
    return result;
  });
}

/** Full production order and shop-floor path, with all writes performed by visible console forms. */
export async function runT2ShopfloorUiSteps(
  journey: JourneyRunContext,
  input: ShopfloorInput,
): Promise<{ workOrderId: string; rolls: OutputRoll[] }> {
  const { page, recordStep } = journey;
  const { fixture, database } = input;
  const token = safeToken(process.env.MVP_JOURNEY_RUN_ID ?? 'T2');
  const route = '/#/production-orders';

  const plannerRole = 'KT_PRODUCTION_PLANNER';
  await signIn(page, plannerRole);
  await page.goto(route);
  await page.getByTestId('kt-wo-create').click();
  const createForm = page.locator('.detail-drawer');
  await createForm.getByLabel('工单编号').fill(input.workOrderNumber);
  await createForm.getByLabel('成品版本').selectOption(input.itemVersionId);
  await createForm.getByLabel('已发布工艺版本').selectOption(input.routingVersionId);
  await createForm.getByLabel('物料需求建议编号（可选）').fill(input.productionProposalId);
  await createForm.getByLabel('计划数量').fill(input.plannedQuantity);
  await createForm.getByLabel('计划开始').fill(dateInput(input.plannedStartAt));
  await createForm.getByLabel('计划完成').fill(dateInput(input.plannedDueAt));
  await createForm.getByLabel('来源唯一编号').fill(input.workOrderNumber);
  const createPath = '/api/v1/production-orders';
  const created = await submitAndObserve(page, 'POST', createPath, async () => {
    await createForm.getByRole('button', { name: '保存工单', exact: true }).click();
  });
  expect(created.status, `production order creation failed: ${JSON.stringify(created.body)}`).toBe(
    201,
  );
  const workOrderId = uuid(created.body.id, 'created production order id');
  const createObservation = await auditObservation(
    database,
    'production-order.created',
    workOrderId,
    created,
    plannerRole,
  );
  const workOrderSnapshot = await database.query<{
    bom_version_id: string | null;
    planned_quantity: string;
  }>(
    'SELECT bom_version_id,planned_quantity::text FROM production_orders WHERE tenant_id=$1 AND id=$2',
    [fixture.companyId, workOrderId],
  );
  expect(workOrderSnapshot.rows).toHaveLength(1);
  expect(workOrderSnapshot.rows[0]?.bom_version_id).toBe(input.frozenBomVersionId);
  expect(workOrderSnapshot.rows[0]?.planned_quantity).toBe('10.000000');
  const allocations = await database.query<Allocation>(
    `SELECT sales_order_line_id,base_quantity::text FROM production_order_line_allocations
      WHERE tenant_id=$1 AND production_order_id=$2`,
    [fixture.companyId, workOrderId],
  );
  const orderedAllocations = input.orderLines
    .map((line) =>
      allocations.rows.find((allocation) => allocation.sales_order_line_id === line.id),
    )
    .filter((allocation): allocation is Allocation => allocation !== undefined);
  expect(orderedAllocations.map((allocation) => allocation.base_quantity)).toEqual([
    '4.000000',
    '6.000000',
  ]);
  expect(orderedAllocations).toHaveLength(input.orderLines.length);
  const operations = await database.query<{
    id: string;
    operation_code: string;
    sequence: number;
  }>(
    `SELECT id,operation_code,sequence FROM production_order_operations
      WHERE tenant_id=$1 AND production_order_id=$2 ORDER BY sequence`,
    [fixture.companyId, workOrderId],
  );
  expect(operations.rows).toHaveLength(3);
  expect(operations.rows.map((operation) => operation.operation_code)).toEqual([
    'TUFT',
    'COAT',
    'PACK',
  ]);
  recordStep(
    'work-order.create',
    [createObservation],
    [
      exact(
        'planned_output_quantity',
        '10.000000',
        workOrderSnapshot.rows[0]?.planned_quantity ?? '',
      ),
      exact(
        'work_order_frozen_to_sample_bom',
        input.frozenBomVersionId,
        workOrderSnapshot.rows[0]?.bom_version_id ?? '',
      ),
      exact(
        'explicit_order_line_allocations',
        '4.000000,6.000000',
        orderedAllocations.map((row) => row.base_quantity).join(','),
      ),
    ],
  );

  // Release through the planner's state-transition form before shop-floor execution.
  const release = await submitTransition(
    page,
    input.workOrderNumber,
    'release',
    'PUT',
    `/api/v1/production-orders/${workOrderId}/state`,
    'T2 MRP linked plan released for production',
    `T2-RELEASE-${token}`,
  );
  const releaseObservation = await auditObservation(
    database,
    'production-order.released',
    workOrderId,
    release,
    plannerRole,
  );
  recordStep(
    'work-order.release',
    [releaseObservation],
    [exact('work_order_release_committed', 201, release.status)],
  );

  // Create and publish the next BOM version using the detail drawer's version workflow.
  const masterRole = 'KT_MFG_MASTER_DATA_ENGINEER';
  await signIn(page, masterRole);
  const root = await database.query<{
    id: string;
    code: string;
    version: number;
    lines: BomLine[];
  }>(
    `SELECT b.id,b.code,v.version,json_agg(json_build_object('component_item_version_id',l.component_item_version_id,
      'quantity',l.quantity::text,'scrap_basis_points',l.scrap_basis_points) ORDER BY l.line_number) lines
       FROM manufacturing_boms b JOIN manufacturing_bom_versions v ON v.tenant_id=b.tenant_id AND v.bom_id=b.id
       JOIN manufacturing_bom_lines l ON l.tenant_id=v.tenant_id AND l.bom_version_id=v.id
      WHERE b.tenant_id=$1 AND v.id=$2 GROUP BY b.id,b.code,v.version`,
    [fixture.companyId, input.frozenBomVersionId],
  );
  expect(root.rows).toHaveLength(1);
  const bomRoot = required(root.rows[0], 'sample BOM root');
  await openBomVersion(page, input.frozenBomVersionId, bomRoot.code, bomRoot.version);
  const newMaterialResult = await database.query<{ id: string; sku: string }>(
    `SELECT v.id,i.sku
       FROM manufacturing_item_versions v
       JOIN manufacturing_items i ON i.tenant_id=v.tenant_id AND i.id=v.item_id
      WHERE v.tenant_id=$1 AND v.status='PUBLISHED'
        AND i.item_type IN ('RAW_MATERIAL','PACKAGING')
        AND NOT EXISTS (
          SELECT 1 FROM manufacturing_bom_lines l
           WHERE l.tenant_id=v.tenant_id AND l.bom_version_id=$2
             AND l.component_item_version_id=v.id
        )
      ORDER BY CASE WHEN i.sku='RM-KT-YARN-11000' THEN 0 ELSE 1 END,i.sku,v.version DESC
      LIMIT 1`,
    [fixture.companyId, input.frozenBomVersionId],
  );
  const addedMaterial = required(newMaterialResult.rows[0], 'new material for revised BOM');
  const newRowNumber = bomRoot.lines.length + 1;
  await page.getByTestId('kt-bom-row-add').click();
  const addedComponent = page.locator(
    `.detail-drawer select[name="r${String(newRowNumber)}:component"]`,
  );
  await expect(addedComponent, 'new BOM component row should be visible').toBeVisible();
  await addedComponent.selectOption(addedMaterial.id);
  await page.locator(`.detail-drawer input[name="r${String(newRowNumber)}:quantity"]`).fill('1');
  await page.locator(`.detail-drawer input[name="r${String(newRowNumber)}:scrap"]`).fill('0');
  const newBomPath = `/api/v1/manufacturing-boms/${bomRoot.id}/versions`;
  const draft = await submitAndObserve(page, 'POST', newBomPath, async () => {
    await page.getByRole('button', { name: '保存 BOM 草稿', exact: true }).click();
  });
  expect(draft.status, `next BOM version creation failed: ${JSON.stringify(draft.body)}`).toBe(201);
  const newBomVersionId = uuid(draft.body.id, 'next BOM version id');
  const draftReceipt = await auditObservation(
    database,
    'bom.version-created',
    bomRoot.id,
    draft,
    masterRole,
  );
  recordStep(
    'bom.create-v3',
    [draftReceipt],
    [exact('next_bom_draft_created', true, newBomVersionId !== input.frozenBomVersionId)],
  );
  const published = await publishDraftBom(page, newBomVersionId);
  expect(published.status, `next BOM publish failed: ${JSON.stringify(published.body)}`).toBe(201);
  const publishedReceipt = await auditObservation(
    database,
    'bom.published',
    newBomVersionId,
    published,
    masterRole,
  );
  const frozenAfterPublish = await database.query<{ bom_version_id: string | null }>(
    'SELECT bom_version_id FROM production_orders WHERE tenant_id=$1 AND id=$2',
    [fixture.companyId, workOrderId],
  );
  expect(frozenAfterPublish.rows[0]?.bom_version_id).toBe(input.frozenBomVersionId);
  const revisedMaterial = await database.query<{
    component_item_version_id: string;
    quantity: string;
    scrap_basis_points: number;
  }>(
    `SELECT component_item_version_id,quantity::text,scrap_basis_points FROM manufacturing_bom_lines
      WHERE tenant_id=$1 AND bom_version_id=$2 AND component_item_version_id=$3`,
    [fixture.companyId, newBomVersionId, addedMaterial.id],
  );
  expect(revisedMaterial.rows).toHaveLength(1);
  expect(revisedMaterial.rows[0]?.component_item_version_id).toBe(addedMaterial.id);
  expect(Number(revisedMaterial.rows[0]?.quantity)).toBe(1);
  expect(revisedMaterial.rows[0]?.scrap_basis_points).toBe(0);
  recordStep(
    'bom.publish-v3',
    [publishedReceipt],
    [
      exact(
        `later_bom_adds_material_${addedMaterial.sku}`,
        addedMaterial.id,
        revisedMaterial.rows[0]?.component_item_version_id ?? '',
      ),
      exact('later_bom_version_published', true, newBomVersionId !== input.frozenBomVersionId),
      exact(
        'existing_work_order_pinned_to_original_bom',
        input.frozenBomVersionId,
        frozenAfterPublish.rows[0]?.bom_version_id ?? '',
      ),
    ],
  );

  const shopRole = 'KT_SHOPFLOOR_OPERATOR';
  await signIn(page, shopRole);
  await page.goto(route);
  const start = await submitTransition(
    page,
    input.workOrderNumber,
    'start',
    'PUT',
    `/api/v1/production-orders/${workOrderId}/state`,
    'T2 shop-floor work started',
    `T2-START-${token}`,
  );
  const startObservation = await auditObservation(
    database,
    'production-order.in_progress',
    workOrderId,
    start,
    shopRole,
  );
  recordStep(
    'work-order.start',
    [startObservation],
    [exact('work_order_entered_production', 201, start.status)],
  );
  const reportObservations: EvidenceObservation[] = [];
  const reportIds: string[] = [];
  for (const operation of operations.rows) {
    await openWorkOrder(page, input.workOrderNumber);
    await page.getByTestId('kt-wo-report-open').click();
    const form = page.getByTestId('kt-wo-report-form');
    const reportPath = `/api/v1/production-orders/${workOrderId}/operation-reports`;
    const report = await submitAndObserve(page, 'POST', reportPath, async () => {
      await form.locator('select[name="operationId"]').selectOption(operation.id);
      await form.locator('input[name="goodQuantity"]').fill('10');
      await form.locator('input[name="scrapQuantity"]').fill('0');
      await form.locator('input[name="laborMinutes"]').fill('1');
      await form.locator('input[name="machineMinutes"]').fill('1');
      const now = new Date();
      const startValue = new Date(now.getTime() - 60_000).toISOString().slice(0, 16);
      const endValue = now.toISOString().slice(0, 16);
      await form.locator('input[name="startedAt"]').fill(startValue);
      await form.locator('input[name="completedAt"]').fill(endValue);
      await form.locator('textarea[name="notes"]').fill(`T2 UI report ${operation.operation_code}`);
      await form.getByRole('button', { name: '提交报工', exact: true }).click();
    });
    expect(report.status, `operation report ${operation.operation_code} failed`).toBe(201);
    const reportId = uuid(report.body.id, `operation ${operation.operation_code} report id`);
    reportIds.push(reportId);
    reportObservations.push(
      await auditObservation(
        database,
        'production-order.operation-reported',
        workOrderId,
        report,
        shopRole,
      ),
    );
  }
  const reportedQuantities = await database.query<{
    operation_code: string;
    good_quantity: string;
  }>(
    `SELECT op.operation_code,r.good_quantity::text
       FROM production_operation_reports r
       JOIN production_order_operations op
         ON op.tenant_id=r.tenant_id AND op.id=r.production_order_operation_id
      WHERE r.tenant_id=$1 AND r.production_order_id=$2 AND r.id=ANY($3::uuid[])
      ORDER BY op.sequence,r.created_at,r.id`,
    [fixture.companyId, workOrderId, reportIds],
  );
  expect(reportedQuantities.rows).toHaveLength(operations.rows.length);
  recordStep('work-order.report', reportObservations, [
    exact('all_configured_operations_reported', operations.rows.length, reportIds.length),
    exact(
      'reported_good_quantities',
      operations.rows.map(() => '10.000000').join(','),
      reportedQuantities.rows.map((row) => row.good_quantity).join(','),
    ),
  ]);

  const consume = await postMaterialIssue(page, input, workOrderId);
  const consumeObservation = await auditObservation(
    database,
    'production-order.material-posted',
    workOrderId,
    consume,
    shopRole,
  );
  const materialState = await database.query<{
    item_version_id: string;
    lot_id: string;
    location_id: string;
    quantity: string;
    bom_version_id: string | null;
  }>(
    `SELECT t.item_version_id,t.lot_id,t.location_id,t.quantity::text,o.bom_version_id
       FROM production_material_transactions t JOIN production_orders o
         ON o.tenant_id=t.tenant_id AND o.id=t.production_order_id
      WHERE t.tenant_id=$1 AND t.production_order_id=$2 AND t.transaction_type='ISSUE'
      ORDER BY t.occurred_at DESC,t.id DESC LIMIT 1`,
    [fixture.companyId, workOrderId],
  );
  expect(materialState.rows).toHaveLength(1);
  const issued = required(materialState.rows[0], 'material issue row');
  expect(issued.item_version_id).toBe(input.materialItemVersionId);
  expect(issued.lot_id).toBe(input.materialLotId);
  expect(issued.location_id).toBe(input.materialLocationId);
  expect(Number(issued.quantity)).toBe(Number(input.materialIssueQuantity));
  expect(issued.bom_version_id).toBe(input.frozenBomVersionId);
  recordStep(
    'work-order.consume-frozen-bom',
    [consumeObservation],
    [
      exact(
        'material_issue_references_frozen_bom',
        input.frozenBomVersionId,
        issued.bom_version_id ?? '',
      ),
      exact('material_issue_lot_is_approved_source', input.materialLotId, issued.lot_id),
      exact(
        'material_issue_quantity',
        Number(input.materialIssueQuantity),
        Number(issued.quantity),
      ),
    ],
  );

  const rollQuantities = ['4', '2', '4'] as const;
  const lineIds = [
    required(input.orderLines[0], 'first sales order line').id,
    required(input.orderLines[1], 'second sales order line').id,
    required(input.orderLines[1], 'second sales order line').id,
  ];
  const rollReceipts: EvidenceObservation[] = [];
  for (let index = 0; index < rollQuantities.length; index += 1) {
    await openWorkOrder(page, input.workOrderNumber);
    await page.getByTestId('kt-wo-output-open').click();
    const form = page.getByTestId('kt-wo-output-form');
    const rollNumber = `T2-${token}-${journey.viewport.id.toUpperCase()}-R${String(index + 1)}`;
    const lotNumber = `T2-${token}-${journey.viewport.id.toUpperCase()}-L${String(index + 1)}`;
    const outputPath = `/api/v1/production-orders/${workOrderId}/finished-rolls`;
    const output = await submitAndObserve(page, 'POST', outputPath, async () => {
      await form
        .locator('select[name="operationReportId"]')
        .selectOption(required(reportIds.at(-1), 'last operation report'));
      await form
        .locator('select[name="salesOrderLineId"]')
        .selectOption(required(lineIds[index], 'roll sales order line'));
      await form.locator('input[name="rollNumber"]').fill(rollNumber);
      await form.locator('input[name="lotNumber"]').fill(lotNumber);
      await form.locator('select[name="locationId"]').selectOption(input.finishedRollLocationId);
      await form
        .locator('input[name="quantity"]')
        .fill(required(rollQuantities[index], 'roll quantity'));
      await form
        .locator('input[name="manufacturedAt"]')
        .fill(new Date().toISOString().slice(0, 10));
      await form.getByRole('button', { name: '生成卷号并入库', exact: true }).click();
    });
    expect(output.status, `finished roll ${String(index + 1)} failed`).toBe(201);
    rollReceipts.push(
      await auditObservation(
        database,
        'production-order.output-received',
        workOrderId,
        output,
        shopRole,
      ),
    );
  }
  const rollRows = await database.query<{
    id: string;
    lot_id: string;
    location_id: string;
    roll_number: string;
    quantity: string;
    sales_order_line_id: string;
  }>(
    `SELECT r.id,r.lot_id,
            (SELECT m.location_id FROM inventory_movements m
              WHERE m.tenant_id=r.tenant_id AND m.source_type='PRODUCTION_ROLL' AND m.source_id=r.id
              ORDER BY m.occurred_at DESC,m.id DESC LIMIT 1) AS location_id,
            r.roll_number,r.quantity::text,a.sales_order_line_id
       FROM production_rolls r JOIN production_roll_line_allocations a
         ON a.tenant_id=r.tenant_id AND a.production_roll_id=r.id
      WHERE r.tenant_id=$1 AND r.production_order_id=$2 ORDER BY r.roll_number`,
    [fixture.companyId, workOrderId],
  );
  expect(rollRows.rows.map((row) => Number(row.quantity))).toEqual(
    rollQuantities.map((quantity) => Number(quantity)),
  );
  expect(rollRows.rows.map((row) => row.sales_order_line_id)).toEqual(lineIds);
  expect(rollRows.rows.map((row) => row.location_id)).toEqual(
    rollRows.rows.map(() => input.finishedRollLocationId),
  );
  expect(rollRows.rows.reduce((sum, row) => sum + Number(row.quantity), 0)).toBe(10);
  const rolls = rollRows.rows.map((row) => ({
    rollId: uuid(row.id, 'production roll id'),
    lotId: uuid(row.lot_id, 'finished lot id'),
    salesOrderLineId: uuid(row.sales_order_line_id, 'allocated sales order line id'),
    quantity: row.quantity,
    rollNumber: row.roll_number,
  }));
  recordStep('roll.create', rollReceipts, [
    exact(
      'physical_output_roll_quantities',
      '4,2,4',
      rolls.map((roll) => String(Number(roll.quantity))).join(','),
    ),
    exact(
      'physical_roll_sales_order_line_links',
      lineIds.join(','),
      rolls.map((roll) => roll.salesOrderLineId).join(','),
    ),
    exact(
      'physical_output_quantity_total',
      10,
      rolls.reduce((sum, roll) => sum + Number(roll.quantity), 0),
    ),
  ]);

  const supervisorRole = 'KT_PRODUCTION_SUPERVISOR';
  await signIn(page, supervisorRole);
  await page.goto(route);
  const completion = await submitTransition(
    page,
    input.workOrderNumber,
    'complete',
    'PUT',
    `/api/v1/production-orders/${workOrderId}/state`,
    'T2 completed the full planned output',
    `T2-COMPLETE-${token}`,
  );
  const completionReceipt = await auditObservation(
    database,
    'production-order.completed',
    workOrderId,
    completion,
    supervisorRole,
  );
  const finalState = await database.query<{ state: string }>(
    'SELECT state FROM production_order_effective_states WHERE tenant_id=$1 AND production_order_id=$2',
    [fixture.companyId, workOrderId],
  );
  expect(finalState.rows[0]?.state).toBe('COMPLETED');
  recordStep(
    'work-order.complete',
    [completionReceipt],
    [exact('work_order_effective_state', 'COMPLETED', finalState.rows[0]?.state ?? '')],
  );
  return { workOrderId, rolls };
}

async function openWorkOrder(page: Page, orderNumber: string): Promise<void> {
  await page.goto('/#/production-orders');
  const visibleDrawers = page.locator('.detail-drawer:visible');
  if (await visibleDrawers.count()) {
    const activeDrawer = visibleDrawers.last();
    const activeText = (await activeDrawer.textContent()) ?? '';
    if (activeText.includes(orderNumber)) return;
    const close = activeDrawer.getByRole('button', { name: '关闭详情', exact: true });
    await expect(
      close,
      'close the unrelated production-order drawer before opening another',
    ).toBeVisible();
    await close.click();
    await expect(visibleDrawers).toHaveCount(0);
  }
  const row = page.locator('tr').filter({ hasText: orderNumber });
  await expect(row, `work order ${orderNumber} should appear in list`).toBeVisible();
  await row.getByTestId('kt-wo-open').click();
  await expect(page.locator('.detail-drawer:visible').last()).toBeVisible();
  await expect(page.locator('.detail-drawer:visible').last()).toContainText(orderNumber);
}

async function postMaterialIssue(
  page: Page,
  input: ShopfloorInput,
  workOrderId: string,
): Promise<ApiResult> {
  await openWorkOrder(page, input.workOrderNumber);
  await page.getByTestId('kt-wo-material-open').click();
  const form = page.getByTestId('kt-wo-material-form');
  const path = `/api/v1/production-orders/${workOrderId}/materials`;
  const result = await submitAndObserve(page, 'POST', path, async () => {
    await form.locator('select[name="transactionType"]').selectOption('ISSUE');
    const candidates = form.locator('select[name="balance"] option');
    let selected = '';
    for (let index = 0; index < (await candidates.count()); index += 1) {
      const option = candidates.nth(index);
      const text = await option.textContent();
      if (text?.includes(input.fixture.lotNumber) && text.includes(input.fixture.locationCode)) {
        selected = (await option.getAttribute('value')) ?? '';
        break;
      }
    }
    expect(
      selected,
      'material batch chooser must expose the exact released source lot and location',
    ).not.toBe('');
    await form.locator('select[name="balance"]').selectOption(selected);
    await form.locator('input[name="quantity"]').fill(input.materialIssueQuantity);
    await form
      .locator('textarea[name="reason"]')
      .fill('T2 material issue through work-order execution form');
    const now = new Date().toISOString().slice(0, 16);
    await form.locator('input[name="occurredAt"]').fill(now);
    await form.getByRole('button', { name: '确认过账', exact: true }).click();
  });
  expect(result.status, `work-order material issue failed: ${JSON.stringify(result.body)}`).toBe(
    201,
  );
  return result;
}
