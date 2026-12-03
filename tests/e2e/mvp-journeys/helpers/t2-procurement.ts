import { randomUUID } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import {
  signInAsRole,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from '../../journey-driver';
import { openJourneyOracleDatabase } from './local-database';
import { prepareT2SampleBomUiSteps, runT2ShopfloorUiSteps } from './t2-shopfloor-ui';

type Json = Record<string, unknown>;
type QueryRow = Record<string, unknown>;
export type T2Database = Readonly<{
  query<T extends QueryRow>(
    text: string,
    values?: readonly unknown[],
    decode?: (row: QueryRow) => T,
  ): Promise<{ rows: T[]; rowCount: number | null }>;
  close(): Promise<void>;
}>;
export type T2Fixture = Readonly<{
  companyId: string;
  salesOrderNumber: string;
  workOrderNumber: string;
  productItemId: string;
  productItemVersionId: string;
  baseUnitCode: string;
  bomV1Id: string;
  routingVersionId: string;
  materialItemVersionId: string;
  materialQuantityPerOutput: string;
  materialScrapBasisPoints: number;
  supplierId: string;
  purchaseItemVersionId: string;
  purchaseItemSku: string;
  lotId: string;
  lotNumber: string;
  locationId: string;
  locationCode: string;
  finishedRollLocationId: string;
  finishedRollLocationCode: string;
}>;
type Mutation = Readonly<{ status: number; requestId: string; body: Json }>;
export type OrderLine = {
  id: string;
  line_number: number;
  item_version_id: string;
  base_quantity: string;
  base_unit_code: string;
  required_at: string;
};
export type Allocation = { sales_order_line_id: string; base_quantity: string };
type MrpProposal = { id: string; proposal_type: string; item_version_id: string; quantity: string };
type TimedMrpProposal = MrpProposal & { start_at: string; due_at: string; run_number: string };
const record = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const required = <T>(value: T | null | undefined, label: string): T => {
  if (value === null || value === undefined) throw new Error(`${label} is missing`);
  return value;
};
const uuid = (value: unknown, label: string): string => {
  expect(value, `${label} must be a UUID`).toMatch(/^[0-9a-f-]{36}$/iu);
  return String(value);
};
const exact = (
  name: string,
  expected: string | number | boolean,
  actual: string | number | boolean,
): EvidenceAssertion => ({ name, expected, actual });
const today = () => new Date().toISOString().slice(0, 10);
const safeRunId = (runId: string) => runId.replaceAll(/[^A-Za-z0-9-]/gu, '').slice(-24);

async function signIn(page: Page, role: string) {
  await page.goto('/');
  const profile = page.locator('summary.profile-chip');
  const login = page.getByPlaceholder('账号');
  await expect(
    profile.or(login),
    'current auth state must settle before switching T2 actors',
  ).toBeVisible();
  if (await profile.isVisible()) {
    await profile.click();
    const logout = page.getByRole('button', { name: '退出登录', exact: true });
    await logout.click();
    await expect(login).toBeVisible();
  }
  return signInAsRole(page, role);
}

async function mutate(
  page: Page,
  csrfToken: string,
  method: string,
  path: string,
  body: Json,
  idempotencyKey = `mvp-t2-${randomUUID()}`,
): Promise<Mutation> {
  const generation = await page.evaluate(async () => {
    const response = await fetch('/api/v1/auth/session', { credentials: 'same-origin' });
    const body = (await response.json()) as { generation?: unknown };
    return response.ok && typeof body.generation === 'string' ? body.generation : '';
  });
  expect(generation, 'T2 mutation must use the current authenticated session generation').toMatch(
    /^[A-Za-z0-9_-]{43}$/u,
  );
  const response = await page.evaluate(
    async ({ method, path, body, csrfToken, generation, idempotencyKey, requestId }) => {
      const result = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-kingturf-session-generation': generation,
          'x-kingturf-csrf': csrfToken,
          'x-correlation-id': requestId,
          'idempotency-key': idempotencyKey,
        },
        body: JSON.stringify(body),
      });
      return {
        status: result.status,
        requestId: result.headers.get('x-correlation-id') ?? requestId,
        body: (await result.json().catch(() => ({}))) as unknown,
      };
    },
    { method, path, body, csrfToken, generation, idempotencyKey, requestId: randomUUID() },
  );
  return { status: response.status, requestId: response.requestId, body: record(response.body) };
}

async function uiReceipt(
  database: T2Database,
  action: string,
  targetId: string,
  actorEmployeeId: string,
  actorRole: string,
  mutation: UiMutationObservation,
): Promise<EvidenceObservation> {
  const rows = await database.query<{ id: string; correlation_id: string }>(
    `SELECT id,correlation_id FROM audit_events
      WHERE action=$1 AND target_id=$2 AND actor_id=$3 AND outcome='SUCCESS' AND correlation_id=$4
      ORDER BY occurred_at DESC,id DESC LIMIT 2`,
    [action, targetId, actorEmployeeId, mutation.requestId],
  );
  expect(rows.rows, `${action} response must link to one UI-command audit receipt`).toHaveLength(1);
  expect(mutation.statusCode, `${action} UI command must commit`).toBe(201);
  return {
    outcome: 'committed',
    actorRole,
    objectId: targetId,
    requestId: mutation.requestId,
    statusCode: mutation.statusCode,
    receiptId: uuid(required(rows.rows[0], `${action} UI receipt`).id, `${action} receipt`),
  };
}

type UiMutationObservation = Readonly<{ statusCode: number; requestId: string }>;

async function clickUiMutation(
  page: Page,
  label: string,
  method: string,
  path: string,
): Promise<UiMutationObservation> {
  const responsePromise = page.waitForResponse((response) => {
    const request = response.request();
    return request.method() === method && new URL(response.url()).pathname === path;
  });
  await submitUiForm(page, label);
  const response = await responsePromise;
  const requestId =
    response.headers()['x-correlation-id'] ?? response.request().headers()['x-correlation-id'];
  expect(requestId, `${method} ${path} must expose its correlation id`).toMatch(
    /^[0-9a-f-]{36}$/iu,
  );
  return {
    statusCode: response.status(),
    requestId: required(requestId, `${method} ${path} request id`),
  };
}

async function confirmUiMutation(
  page: Page,
  label: string,
  method: string,
  path: string,
): Promise<UiMutationObservation> {
  const responsePromise = page.waitForResponse((response) => {
    const request = response.request();
    return request.method() === method && new URL(response.url()).pathname === path;
  });
  await confirmUiAction(page, label);
  const response = await responsePromise;
  const requestId =
    response.headers()['x-correlation-id'] ?? response.request().headers()['x-correlation-id'];
  expect(requestId, `${method} ${path} must expose its correlation id`).toMatch(
    /^[0-9a-f-]{36}$/iu,
  );
  return {
    statusCode: response.status(),
    requestId: required(requestId, `${method} ${path} request id`),
  };
}

async function fillUiField(
  page: Page,
  label: string,
  value: string,
  select = false,
): Promise<void> {
  // FormSection appends the required marker to the accessible label (for example,
  // "物料版本必填"), so match the requested field name as a substring.
  const field = page.getByRole('dialog').getByLabel(label);
  if (select) await field.selectOption(value);
  else await field.fill(value);
}

async function submitUiForm(page: Page, label: string): Promise<void> {
  await page.getByRole('button', { name: label, exact: true }).click();
}

async function confirmUiAction(page: Page, label: string): Promise<void> {
  await page.getByRole('button', { name: label, exact: true }).click();
}

function proposalRow(page: Page, sku: string, proposal: TimedMrpProposal) {
  const typeLabel = proposal.proposal_type === 'PRODUCTION' ? '生产建议' : '采购建议';
  return page
    .getByTestId('kt-mrp-proposal-sku')
    .filter({ hasText: sku })
    .locator('xpath=ancestor::tr')
    .filter({ hasText: `${typeLabel} ${String(Number(proposal.quantity))}` });
}

async function searchMrpProposal(
  page: Page,
  sku: string,
  proposal: TimedMrpProposal,
): Promise<void> {
  await page.getByTestId('kt-mrp-search').fill(sku);
  await page.getByTestId('kt-mrp-search-submit').click();
  await expect(
    proposalRow(page, sku, proposal),
    `MRP table must find ${sku} ${proposal.proposal_type} ${proposal.quantity}`,
  ).toHaveCount(1);
}

async function createPurchaseOrderFromProposalUi(
  page: Page,
  database: T2Database,
  actor: Awaited<ReturnType<typeof signInAsRole>>,
  fixture: T2Fixture,
  proposal: TimedMrpProposal,
  poNumber: string,
  quantity: string,
): Promise<{ id: string; observation: EvidenceObservation }> {
  // Procurement buyers are intentionally not granted MRP read access. Select a released
  // purchase proposal from the buyer-safe source picker in the procurement console.
  await page.goto('/#/procurement/purchase-orders');
  await expect(page.getByTestId('kt-po-create')).toBeVisible();
  await page.getByTestId('kt-po-create').click();
  await page.getByTestId('kt-po-source-search').fill(proposal.run_number);
  await page.getByTestId('kt-po-source-search-submit').click();
  const sourceOption = page.getByTestId(`kt-po-source-option-${proposal.id}`);
  await expect(
    sourceOption,
    'the released proposal must be selectable in procurement',
  ).toBeVisible();
  await expect(sourceOption).toContainText(fixture.purchaseItemSku);
  await expect(sourceOption).toContainText(`可转 ${String(Number(quantity))}`);
  await sourceOption.click();
  await expect(page.getByTestId('kt-po-source-selected')).toHaveAttribute(
    'data-proposal-id',
    proposal.id,
  );
  await fillUiField(page, '采购订单号', poNumber);
  await fillUiField(page, '供应商', fixture.supplierId, true);
  await fillUiField(page, '含税单价', '12.5');
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('[name="itemVersionId"]')).toHaveValue(proposal.item_version_id);
  expect(Number(await dialog.locator('[name="quantity"]').inputValue())).toBe(Number(quantity));
  await expect(dialog.locator('[name="requiredAt"]')).toHaveValue(proposal.due_at.slice(0, 10));
  const mutation = await clickUiMutation(page, '签发采购订单', 'POST', '/api/v1/purchase-orders');
  await expect(page.getByTestId('kt-po-page').getByTestId('console-notice')).toContainText(
    `已创建并签发采购订单 ${poNumber}`,
  );
  const order = await database.query<{ id: string }>(
    "SELECT id FROM purchase_orders WHERE tenant_id=$1 AND po_number=$2 AND status='ISSUED'",
    [fixture.companyId, poNumber],
  );
  expect(order.rows, 'PO created from the MRP proposal drawer').toHaveLength(1);
  const id = uuid(required(order.rows[0], 'created purchase order').id, 'purchase order id');
  return {
    id,
    observation: await uiReceipt(
      database,
      'purchase-order.created',
      id,
      actor.employeeId,
      'KT_PROCUREMENT_BUYER',
      mutation,
    ),
  };
}

async function receivePurchaseOrderLineUi(
  page: Page,
  database: T2Database,
  actor: Awaited<ReturnType<typeof signInAsRole>>,
  fixture: T2Fixture,
  orderId: string,
  orderLineId: string,
  receiptNumber: string,
  sourceReference: string,
  lotNumber: string,
  quantity: string,
): Promise<EvidenceObservation> {
  await page.goto('/#/procurement/goods-receipts');
  await expect(page.getByTestId('kt-gr-create')).toBeVisible();
  await page.getByTestId('kt-gr-create').click();
  await fillUiField(page, '采购订单行', `${orderId}|${orderLineId}`, true);
  await fillUiField(page, '收货单号', receiptNumber);
  await fillUiField(page, '送货单号', sourceReference);
  await fillUiField(page, '供应批次号', lotNumber);
  await fillUiField(page, '入库库位', fixture.locationCode, true);
  await fillUiField(page, '实收数量', quantity);
  await fillUiField(page, '生产日期', today());
  const mutation = await clickUiMutation(page, '过账收货', 'POST', '/api/v1/goods-receipts');
  await expect(page.getByTestId('kt-gr-page').getByTestId('console-notice')).toContainText(
    `已过账收货单 ${receiptNumber}`,
  );
  await page.getByTestId('kt-gr-search').fill(receiptNumber);
  await expect(
    page.getByRole('row').filter({ hasText: receiptNumber }),
    'posted receipt must be findable from the goods-receipts list',
  ).toHaveCount(1);
  const receiptRows = await database.query<{ id: string }>(
    'SELECT id FROM goods_receipts WHERE tenant_id=$1 AND receipt_number=$2',
    [fixture.companyId, receiptNumber],
  );
  expect(receiptRows.rows).toHaveLength(1);
  const id = uuid(required(receiptRows.rows[0], 'posted goods receipt').id, 'goods receipt id');
  return uiReceipt(
    database,
    'goods-receipt.posted',
    id,
    actor.employeeId,
    'KT_PROCUREMENT_BUYER',
    mutation,
  );
}

/** T2 uses the signed, released T1 order and keeps all procurement/manufacturing writes on API routes. */
export async function runT2ProcurementSteps(
  journey: JourneyRunContext,
  fixture: T2Fixture,
): Promise<void> {
  const { page, viewport, recordStep } = journey;
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for T2 database assertions');
  const database = (await openJourneyOracleDatabase(connection, journey)) as unknown as T2Database;
  const runId = process.env.MVP_JOURNEY_RUN_ID;
  if (!runId) throw new Error('MVP_JOURNEY_RUN_ID is required for stable T2 IDs');
  const token = safeRunId(runId).toUpperCase();
  const viewportCode = viewport.id.toUpperCase();
  const deadline = '2099-12-31';
  const orderResult = await database.query<{
    id: string;
    correlation_id: string;
    idempotency_key: string;
    lines: {
      id: string;
      line_number: number;
      item_version_id: string;
      base_quantity: string;
      required_at: string;
    }[];
  }>(
    `SELECT o.id,o.correlation_id,o.idempotency_key,
            json_agg(json_build_object('id',l.id,'line_number',l.line_number,
              'item_version_id',l.item_version_id,'base_quantity',l.base_quantity::text,
              'base_unit_code',l.base_unit_code,
              'required_at',l.required_at::text) ORDER BY l.line_number) AS lines
       FROM sales_orders o JOIN sales_order_lines l ON l.tenant_id=o.tenant_id AND l.sales_order_id=o.id
      WHERE o.tenant_id=$1 AND o.order_number=$2 AND o.status='RELEASED' AND l.line_kind='PRODUCT'
      GROUP BY o.id`,
    [fixture.companyId, fixture.salesOrderNumber],
  );
  expect(orderResult.rows, 'T2 must consume the exact T1 UI-created released order').toHaveLength(
    1,
  );
  const order = required(orderResult.rows[0], 'T1 released order');
  const lines = order.lines as OrderLine[];
  expect(lines, 'T1 order must contain exactly two product lines').toHaveLength(2);
  expect(lines.map((line) => Number(line.base_quantity))).toEqual([4, 6]);
  expect(lines.every((line) => line.item_version_id === fixture.productItemVersionId)).toBe(true);
  expect(lines.every((line) => line.base_unit_code === fixture.baseUnitCode)).toBe(true);
  expect(lines[0]?.required_at).toBe(lines[1]?.required_at);
  const releaseAudit = await database.query<{
    id: string;
    actor_id: string;
    correlation_id: string;
  }>(
    `SELECT id,actor_id FROM audit_events WHERE action='sales-order.released' AND target_id=$1
      AND correlation_id=$2 AND outcome='SUCCESS'`,
    [order.id, order.correlation_id],
  );
  expect(releaseAudit.rows).toHaveLength(1);
  // T1 and T2 are separate Playwright tests, so T2 must re-authenticate the actual source actor
  // and prove its employee identity equals the immutable release audit actor before recording
  // the cross-journey source observation. The original command remains T1's UI write.
  const orderOperator = await signIn(page, 'KT_ORDER_OPERATOR');
  expect(releaseAudit.rows[0]?.actor_id).toBe(orderOperator.employeeId);
  const sourceRead = await page.evaluate(async () => {
    const response = await fetch('/api/v1/sales-orders', { credentials: 'same-origin' });
    const body: unknown = await response.json();
    return {
      statusCode: response.status,
      correlationId: response.headers.get('x-correlation-id'),
      body,
    };
  });
  const sourceReadRequestId = required(
    sourceRead.correlationId,
    'authorized T1 sales-order read correlation id',
  );
  const sourceReadItems = record(sourceRead.body).items;
  const sourceReadOrders = Array.isArray(sourceReadItems) ? sourceReadItems.map(record) : [];
  const observedSourceOrder = sourceReadOrders.find((row) => row.id === order.id);
  expect(sourceRead.statusCode).toBe(200);
  expect(observedSourceOrder?.status).toBe('RELEASED');
  const observedSourceStatus =
    typeof observedSourceOrder?.status === 'string' ? observedSourceOrder.status : '';
  recordStep(
    'order-line.allocate',
    [
      {
        outcome: 'observed',
        actorRole: 'KT_ORDER_OPERATOR',
        objectId: order.id,
        requestId: sourceReadRequestId,
        statusCode: sourceRead.statusCode,
      },
    ],
    [
      exact('t1_source_order_release_audit_count', 1, releaseAudit.rows.length),
      exact(
        't1_source_order_release_actor_matches_current_operator',
        orderOperator.employeeId,
        releaseAudit.rows[0]?.actor_id ?? '',
      ),
      exact('t1_source_order_current_status', 'RELEASED', observedSourceStatus),
      exact(
        't1_order_product_line_base_quantities',
        '4,6',
        lines.map((line) => String(Number(line.base_quantity))).join(','),
      ),
      exact(
        't1_order_product_line_base_units',
        `${fixture.baseUnitCode},${fixture.baseUnitCode}`,
        lines.map((line) => line.base_unit_code).join(','),
      ),
      exact(
        'same_published_item_and_required_date',
        true,
        lines[0]?.item_version_id === lines[1]?.item_version_id &&
          lines[0]?.required_at === lines[1]?.required_at,
      ),
    ],
  );

  let scenarioBomVersionId = fixture.bomV1Id;
  try {
    const asOf = `${today()}T00:00:00.000Z`;
    const sampleBom = await prepareT2SampleBomUiSteps(journey, {
      database,
      fixture,
      effectiveAt: asOf.slice(0, 10),
      runToken: `${token}-${viewportCode}`,
    });
    scenarioBomVersionId = sampleBom.scenarioBomVersionId;

    const mrpLogin = await signIn(page, 'KT_DEMAND_PLANNER');
    const planningPolicies: EvidenceObservation[] = [];
    await page.goto('/#/material-planning');
    for (const [itemVersionId, makeOrBuy] of [
      [fixture.productItemVersionId, 'MAKE'],
      [fixture.purchaseItemVersionId, 'BUY'],
    ] as const) {
      await page.getByTestId('kt-mrp-create-policy').click();
      await fillUiField(page, '物料版本', itemVersionId, true);
      await fillUiField(page, '供应方式', makeOrBuy, true);
      await fillUiField(page, '安全库存', '0');
      await fillUiField(page, '最小批量', '0');
      await fillUiField(page, '批量倍数', '1');
      await fillUiField(page, '提前期（天）', '0');
      await fillUiField(page, '冻结窗口（天）', '0');
      await fillUiField(page, '生效日期', asOf.slice(0, 10));
      const mutation = await clickUiMutation(page, '保存政策', 'POST', '/api/v1/mrp-policies');
      await expect(page.getByTestId('kt-mrp-page').getByTestId('console-notice')).toContainText(
        '已新建计划政策',
      );
      const policyRow = await database.query<{ id: string }>(
        `SELECT id FROM mrp_planning_policies
          WHERE tenant_id=$1 AND item_version_id=$2 AND effective_at=$3::timestamptz
            AND make_or_buy=$4`,
        [fixture.companyId, itemVersionId, asOf, makeOrBuy],
      );
      expect(policyRow.rows).toHaveLength(1);
      planningPolicies.push(
        await uiReceipt(
          database,
          'mrp-policy.created',
          required(policyRow.rows[0], 'created MRP policy').id,
          mrpLogin.employeeId,
          'KT_DEMAND_PLANNER',
          mutation,
        ),
      );
    }
    recordStep('demand.configure-test-policy', planningPolicies, [
      exact('test_policy_count', 2, planningPolicies.length),
      exact(
        'finished_good_and_backing_material_policies',
        'BUY:0:1,MAKE:0:1',
        (
          await database.query<{
            make_or_buy: string;
            minimum_order_quantity: string;
            order_multiple: string;
          }>(
            `SELECT make_or_buy,minimum_order_quantity::text,order_multiple::text
                 FROM mrp_planning_policies
                WHERE tenant_id=$1 AND item_version_id=ANY($2::uuid[]) AND effective_at=$3::timestamptz
                ORDER BY make_or_buy`,
            [
              fixture.companyId,
              [fixture.productItemVersionId, fixture.purchaseItemVersionId],
              asOf,
            ],
          )
        ).rows
          .map((row) =>
            [
              row.make_or_buy,
              String(Number(row.minimum_order_quantity)),
              String(Number(row.order_multiple)),
            ].join(':'),
          )
          .join(','),
      ),
    ]);
    const runNumber = `MRP-T2-${token}-${viewportCode}`;
    await page.getByTestId('kt-mrp-run').click();
    await fillUiField(page, '运行编号', runNumber);
    await fillUiField(page, '计划基准日', asOf.slice(0, 10));
    await fillUiField(page, '计划截止日', deadline);
    await submitUiForm(page, '开始计算');
    const runMutation = await confirmUiMutation(page, '确认运行', 'POST', '/api/v1/mrp-runs');
    await expect(page.getByTestId('kt-mrp-run-heading')).toContainText(runNumber);
    const runRow = await database.query<{ id: string }>(
      "SELECT id FROM mrp_runs WHERE tenant_id=$1 AND run_number=$2 AND status='COMPUTED'",
      [fixture.companyId, runNumber],
    );
    expect(runRow.rows).toHaveLength(1);
    const runIdValue = uuid(required(runRow.rows[0], 'computed MRP run').id, 'MRP run ID');
    const runObservation = await uiReceipt(
      database,
      'mrp.computed',
      runIdValue,
      mrpLogin.employeeId,
      'KT_DEMAND_PLANNER',
      runMutation,
    );
    const demandSnapshots = await database.query<{
      signal_count: string;
      demand_id: string;
      demand_quantity: string;
      demand_required_at: string;
      source_line_quantities: string | null;
      source_line_units: string | null;
      snapshot_id: string | null;
      snapshot_quantity: string | null;
      snapshot_required_at: string | null;
      snapshot_line_quantities: string | null;
      snapshot_line_units: string | null;
    }>(
      `SELECT
         (SELECT count(*)::text FROM mrp_demand_signals x
           WHERE x.tenant_id=$1 AND x.source_type='SALES_ORDER' AND x.source_id=$2
             AND x.item_version_id=$3 AND x.required_at=$4::date) AS signal_count,
         d.id AS demand_id,d.quantity::text AS demand_quantity,d.required_at::text AS demand_required_at,
         (SELECT string_agg(a.base_quantity::text,',' ORDER BY l.line_number)
            FROM mrp_demand_line_allocations a JOIN sales_order_lines l
              ON l.tenant_id=a.tenant_id AND l.id=a.sales_order_line_id
           WHERE a.tenant_id=d.tenant_id AND a.demand_signal_id=d.id) AS source_line_quantities,
         (SELECT string_agg(a.base_unit_code,',' ORDER BY l.line_number)
            FROM mrp_demand_line_allocations a JOIN sales_order_lines l
              ON l.tenant_id=a.tenant_id AND l.id=a.sales_order_line_id
           WHERE a.tenant_id=d.tenant_id AND a.demand_signal_id=d.id) AS source_line_units,
         s.id AS snapshot_id,s.quantity::text AS snapshot_quantity,s.required_at::text AS snapshot_required_at,
         (SELECT string_agg(a.base_quantity::text,',' ORDER BY l.line_number)
            FROM mrp_demand_snapshot_line_allocations a JOIN sales_order_lines l
              ON l.tenant_id=a.tenant_id AND l.id=a.sales_order_line_id
           WHERE a.tenant_id=s.tenant_id AND a.demand_snapshot_id=s.id) AS snapshot_line_quantities,
         (SELECT string_agg(a.base_unit_code,',' ORDER BY l.line_number)
            FROM mrp_demand_snapshot_line_allocations a JOIN sales_order_lines l
              ON l.tenant_id=a.tenant_id AND l.id=a.sales_order_line_id
           WHERE a.tenant_id=s.tenant_id AND a.demand_snapshot_id=s.id) AS snapshot_line_units
       FROM mrp_demand_signals d
       LEFT JOIN mrp_demand_snapshots s
         ON s.tenant_id=d.tenant_id AND s.demand_signal_id=d.id AND s.mrp_run_id=$5
       WHERE d.tenant_id=$1 AND d.source_type='SALES_ORDER' AND d.source_id=$2
         AND d.item_version_id=$3 AND d.required_at=$4::date`,
      [
        fixture.companyId,
        order.id,
        fixture.productItemVersionId,
        lines[0]?.required_at,
        runIdValue,
      ],
    );
    expect(demandSnapshots.rows).toHaveLength(1);
    const demandSnapshot = required(demandSnapshots.rows[0], 'source-linked MRP demand snapshot');
    expect(demandSnapshot.signal_count).toBe('1');
    expect(demandSnapshot.snapshot_id).toMatch(/^[0-9a-f-]{36}$/iu);
    const proposalRows = await database.query<TimedMrpProposal>(
      `SELECT DISTINCT p.id,p.proposal_type,p.item_version_id,p.quantity::text,p.start_at::text,p.due_at::text,r.run_number
         FROM mrp_proposals p
         JOIN mrp_runs r ON r.tenant_id=p.tenant_id AND r.id=p.mrp_run_id
         JOIN mrp_proposal_line_allocations a ON a.tenant_id=p.tenant_id AND a.proposal_id=p.id
        WHERE p.tenant_id=$1 AND p.mrp_run_id=$2 AND a.sales_order_line_id=ANY($3::uuid[])
        ORDER BY p.proposal_type,p.item_version_id`,
      [fixture.companyId, runIdValue, lines.map((line) => line.id)],
    );
    const proposals = proposalRows.rows;
    const makeProposal = proposals.find(
      (row) =>
        row.proposal_type === 'PRODUCTION' && row.item_version_id === fixture.productItemVersionId,
    );
    const buyProposal = proposals.find(
      (row) =>
        row.proposal_type === 'PURCHASE' && row.item_version_id === fixture.purchaseItemVersionId,
    );
    expect(makeProposal, 'MRP must propose production for the T1 finished-good line').toBeTruthy();
    expect(
      buyProposal,
      'MRP BOM explosion must produce the qualified backing purchase proposal',
    ).toBeTruthy();
    const productionProposal = required(makeProposal, 'MRP production proposal');
    const purchaseProposal = required(buyProposal, 'MRP purchase proposal');
    expect(Number(productionProposal.quantity)).toBe(10);
    expect(Number(purchaseProposal.quantity)).toBe(10);
    const productionAllocations = await database.query<Allocation>(
      `SELECT sales_order_line_id,allocated_quantity::text AS base_quantity
         FROM mrp_proposal_line_allocations WHERE tenant_id=$1 AND proposal_id=$2
        ORDER BY allocated_quantity,sales_order_line_id`,
      [fixture.companyId, productionProposal.id],
    );
    expect(
      productionAllocations.rows.map((row) => Number(row.base_quantity)),
      'proposal allocation is limited to the released sales-order demand',
    ).toEqual([4, 6]);
    recordStep(
      'demand.generate',
      [runObservation],
      [
        exact('source_demand_signal_count', 1, Number(demandSnapshot.signal_count)),
        exact('source_demand_signal_quantity', '10.000000', demandSnapshot.demand_quantity),
        exact(
          'source_demand_line_allocations',
          '4.000000,6.000000',
          demandSnapshot.source_line_quantities ?? '',
        ),
        exact(
          'source_demand_line_units',
          `${fixture.baseUnitCode},${fixture.baseUnitCode}`,
          demandSnapshot.source_line_units ?? '',
        ),
        exact('run_demand_snapshot_quantity', '10.000000', demandSnapshot.snapshot_quantity ?? ''),
        exact(
          'run_demand_snapshot_date',
          lines[0]?.required_at ?? '',
          demandSnapshot.snapshot_required_at ?? '',
        ),
        exact(
          'run_demand_snapshot_line_allocations',
          '4.000000,6.000000',
          demandSnapshot.snapshot_line_quantities ?? '',
        ),
        exact(
          'run_demand_snapshot_line_units',
          `${fixture.baseUnitCode},${fixture.baseUnitCode}`,
          demandSnapshot.snapshot_line_units ?? '',
        ),
        exact(
          'mrp_proposal_includes_both_order_lines',
          2,
          Number(
            (
              await database.query<{ count: string }>(
                `SELECT count(*)::text count FROM mrp_proposal_line_allocations WHERE tenant_id=$1 AND proposal_id=$2`,
                [fixture.companyId, productionProposal.id],
              )
            ).rows[0]?.count,
          ),
        ),
      ],
    );

    // Approve and release both proposals as the independent MRP approver.
    const approver = await signIn(page, 'KT_MRP_APPROVER');
    await page.goto('/#/material-planning');
    await page.getByTestId('kt-mrp-run-select').selectOption(runIdValue);
    const proposalDecisions: EvidenceObservation[] = [];
    for (const [proposal, sku] of [
      [purchaseProposal, 'RM-KT-BACKING-PP'],
      [productionProposal, 'FG-KT-PRO-50'],
    ] as const) {
      await searchMrpProposal(page, sku, proposal);
      for (const action of ['approve', 'release']) {
        const row = proposalRow(page, sku, proposal);
        await row.getByTestId(`kt-mrp-${action}`).click();
        await fillUiField(
          page,
          action === 'approve' ? '决定理由' : '释放理由',
          `T2 ${action} source-linked MRP proposal`,
        );
        await fillUiField(
          page,
          action === 'approve' ? '审批证据编号' : '计划凭证编号',
          `T2-${action.toUpperCase()}-${token}-${viewportCode}-${sku.includes('FG') ? 'FG' : 'RM'}`,
        );
        await submitUiForm(page, '下一步');
        const decisionMutation = await confirmUiMutation(
          page,
          action === 'approve' ? '确认批准' : '确认下达',
          'POST',
          `/api/v1/mrp-proposals/${proposal.id}/${action}`,
        );
        await expect(row).toContainText(action === 'approve' ? '已审批' : '已下达');
        proposalDecisions.push(
          await uiReceipt(
            database,
            `mrp-proposal.${action === 'approve' ? 'approved' : 'released'}`,
            proposal.id,
            approver.employeeId,
            'KT_MRP_APPROVER',
            decisionMutation,
          ),
        );
      }
    }
    recordStep('demand.approve-release', proposalDecisions, [
      exact('proposal_decision_receipts', 4, proposalDecisions.length),
    ]);

    const buyer = await signIn(page, 'KT_PROCUREMENT_BUYER');
    const poA = await createPurchaseOrderFromProposalUi(
      page,
      database,
      buyer,
      fixture,
      purchaseProposal,
      `PO-T2-A-${token}-${viewportCode}`,
      '10',
    );
    const poAId = poA.id;
    const poALine = await database.query<{ id: string }>(
      'SELECT id FROM purchase_order_lines WHERE tenant_id=$1 AND purchase_order_id=$2',
      [fixture.companyId, poAId],
    );
    expect(poALine.rows).toHaveLength(1);
    const poALineId = required(poALine.rows[0], 'PO-A line').id;
    const partialObservation = await receivePurchaseOrderLineUi(
      page,
      database,
      buyer,
      fixture,
      poAId,
      poALineId,
      `GR-T2-A-4-${token}-${viewportCode}`,
      `DN-T2-A-4-${token}-${viewportCode}`,
      `LOT-T2-A-4-${token}-${viewportCode}`,
      '4',
    );
    const partialBalance = await database.query<{
      ordered: string;
      received: string;
      open: string;
    }>(
      `SELECT l.quantity::text ordered,coalesce(sum(r.quantity),0)::text received,
              (l.quantity-coalesce(sum(r.quantity),0))::text open
         FROM purchase_order_lines l LEFT JOIN goods_receipt_lines r
           ON r.tenant_id=l.tenant_id AND r.purchase_order_line_id=l.id
        WHERE l.tenant_id=$1 AND l.id=$2 GROUP BY l.id`,
      [fixture.companyId, poALineId],
    );
    expect(partialBalance.rows).toHaveLength(1);
    recordStep(
      'purchase.receive-partial',
      [poA.observation, partialObservation],
      [
        exact(
          'po_a_ordered_received_open',
          '10/4/6',
          [
            partialBalance.rows[0]?.ordered,
            partialBalance.rows[0]?.received,
            partialBalance.rows[0]?.open,
          ]
            .map((value) => String(Number(value)))
            .join('/'),
        ),
      ],
    );

    await page.goto('/#/procurement/purchase-orders');
    await page.getByTestId('kt-po-search').fill(`PO-T2-A-${token}-${viewportCode}`);
    const poARow = page.getByRole('row').filter({ hasText: `PO-T2-A-${token}-${viewportCode}` });
    await expect(poARow, 'PO-A must be searchable before short-close').toHaveCount(1);
    await poARow.getByTestId('kt-po-open').click();
    await expect(page.getByTestId('kt-po-detail')).toBeVisible();
    const poALineView = page
      .getByTestId('kt-po-lines')
      .getByRole('listitem')
      .filter({ hasText: 'RM-KT-BACKING-PP' });
    await poALineView.getByTestId('kt-po-short-close-open').click();
    await fillUiField(page, '短交原因', '供应商短交，关闭余量并另行补订');
    const destructiveConfirmation = page.getByRole('checkbox', {
      name: '我确认要确认关闭未收余量',
    });
    await expect(
      destructiveConfirmation,
      'short-close requires explicit destructive confirmation',
    ).toBeVisible();
    const closePath = `/api/v1/purchase-orders/${poAId}/lines/${poALineId}/short-close`;
    const unconfirmedWrite = page
      .waitForRequest(
        (request) => request.method() === 'POST' && new URL(request.url()).pathname === closePath,
        { timeout: 500 },
      )
      .then(
        () => true,
        (error: unknown) => {
          if (error instanceof Error && error.name === 'TimeoutError') return false;
          throw error;
        },
      );
    await submitUiForm(page, '确认关闭未收余量');
    await expect(page.locator('.detail-drawer').getByRole('alert')).toContainText('请先勾选确认');
    const unconfirmedWriteObserved = await unconfirmedWrite;
    expect(unconfirmedWriteObserved).toBe(false);
    await destructiveConfirmation.check();
    const closeMutation = await clickUiMutation(page, '确认关闭未收余量', 'POST', closePath);
    await expect(
      page.getByText(`已关闭采购订单 PO-T2-A-${token}-${viewportCode} 的未收余量`, {
        exact: true,
      }),
    ).toBeVisible();
    const closeObservation = await uiReceipt(
      database,
      'purchase-order-line.short-closed',
      poALineId,
      buyer.employeeId,
      'KT_PROCUREMENT_BUYER',
      closeMutation,
    );
    const poAState = await database.query<{ short_closed_quantity: string; open_quantity: string }>(
      `SELECT coalesce((SELECT sum(closed_quantity) FROM purchase_order_line_short_closures WHERE tenant_id=$1 AND purchase_order_line_id=$2),0)::text AS short_closed_quantity,
              (l.quantity-coalesce((SELECT sum(quantity) FROM goods_receipt_lines WHERE tenant_id=$1 AND purchase_order_line_id=$2),0)
                -coalesce((SELECT sum(closed_quantity) FROM purchase_order_line_short_closures WHERE tenant_id=$1 AND purchase_order_line_id=$2),0))::text AS open_quantity
         FROM purchase_order_lines l WHERE l.tenant_id=$1 AND l.id=$2`,
      [fixture.companyId, poALineId],
    );
    expect(Number(poAState.rows[0]?.short_closed_quantity)).toBe(6);
    expect(Number(poAState.rows[0]?.open_quantity)).toBe(0);
    const poAHistory = await database.query<{
      allocated: string;
      released: string;
      active: string;
      sources: string;
    }>(
      `SELECT sum(a.allocated_quantity)::text allocated,sum(a.released_quantity)::text released,
              sum(a.active_quantity)::text active,count(DISTINCT a.sales_order_line_id)::text sources
         FROM purchase_order_mrp_source_allocations a
        WHERE a.tenant_id=$1 AND a.purchase_order_line_id=$2`,
      [fixture.companyId, poALineId],
    );
    expect(poAHistory.rows).toEqual([
      { allocated: '10.000000', released: '6.000000', active: '4.000000', sources: '2' },
    ]);
    recordStep(
      'purchase.close-short',
      [closeObservation],
      [
        exact('unconfirmed_short_close_sends_request', false, unconfirmedWriteObserved),
        exact('short_closed_quantity', 6, Number(poAState.rows[0]?.short_closed_quantity)),
        exact('closed_line_open_quantity', 0, Number(poAState.rows[0]?.open_quantity)),
        exact(
          'po_a_suggestion_allocation_release_active',
          '10/6/4',
          [poAHistory.rows[0]?.allocated, poAHistory.rows[0]?.released, poAHistory.rows[0]?.active]
            .map((value) => String(Number(value)))
            .join('/'),
        ),
      ],
    );

    const plannerAfterClose = await signIn(page, 'KT_DEMAND_PLANNER');
    const closedRunNumber = `MRP-T2-CLOSED-${token}-${viewportCode}`;
    await page.goto('/#/material-planning');
    await page.getByTestId('kt-mrp-run').click();
    await fillUiField(page, '运行编号', closedRunNumber);
    await fillUiField(page, '计划基准日', asOf.slice(0, 10));
    await fillUiField(page, '计划截止日', deadline);
    await submitUiForm(page, '开始计算');
    const closedRunMutation = await confirmUiMutation(page, '确认运行', 'POST', '/api/v1/mrp-runs');
    await expect(page.getByTestId('kt-mrp-run-heading')).toContainText(closedRunNumber);
    const closedRunRow = await database.query<{ id: string }>(
      "SELECT id FROM mrp_runs WHERE tenant_id=$1 AND run_number=$2 AND status='COMPUTED'",
      [fixture.companyId, closedRunNumber],
    );
    expect(closedRunRow.rows).toHaveLength(1);
    const closedRunId = uuid(
      required(closedRunRow.rows[0], 'closed MRP run').id,
      'closed MRP run ID',
    );
    const closedRunObservation = await uiReceipt(
      database,
      'mrp.computed',
      closedRunId,
      plannerAfterClose.employeeId,
      'KT_DEMAND_PLANNER',
      closedRunMutation,
    );
    const closedTransit = await database.query<{ scheduled_receipts: string }>(
      `SELECT scheduled_receipts::text FROM mrp_item_calculations
        WHERE tenant_id=$1 AND mrp_run_id=$2 AND item_version_id=$3
          AND required_at=$4::date`,
      [fixture.companyId, closedRunId, fixture.purchaseItemVersionId, purchaseProposal.due_at],
    );
    expect(
      closedTransit.rows,
      'closed-PO MRP calculation must contain the same demand bucket',
    ).toHaveLength(1);
    expect(Number(closedTransit.rows[0]?.scheduled_receipts ?? '0')).toBe(0);
    recordStep(
      'demand.recompute-after-short-close',
      [closedRunObservation],
      [
        exact(
          'closed_po_excluded_from_mrp_transit',
          0,
          Number(closedTransit.rows[0]?.scheduled_receipts ?? '0'),
        ),
      ],
    );

    const buyerAfterClose = await signIn(page, 'KT_PROCUREMENT_BUYER');
    const rejectedReceipt = await mutate(
      page,
      buyerAfterClose.csrfToken,
      'POST',
      '/api/v1/goods-receipts',
      {
        receiptNumber: `GR-T2-CLOSED-${token}-${viewportCode}`,
        purchaseOrderId: poAId,
        receivedAt: new Date().toISOString(),
        sourceReference: `DN-T2-CLOSED-${token}-${viewportCode}`,
        lines: [
          {
            purchaseOrderLineId: poALineId,
            lotNumber: `LOT-T2-CLOSED-${token}-${viewportCode}`,
            locationCode: fixture.locationCode,
            quantity: '6',
            manufacturedAt: today(),
            expiresAt: null,
          },
        ],
      },
    );
    expect(rejectedReceipt.status, 'closed PO line must reject a late receipt').toBe(409);
    const rejectError = record(rejectedReceipt.body.error);
    expect(rejectError.code).toBe('conflict');
    const noLateReceipt = await database.query<{ count: string }>(
      'SELECT count(*)::text count FROM goods_receipts WHERE tenant_id=$1 AND receipt_number=$2',
      [fixture.companyId, `GR-T2-CLOSED-${token}-${viewportCode}`],
    );
    expect(noLateReceipt.rows[0]?.count).toBe('0');
    recordStep(
      'purchase.receive-closed-line',
      [
        {
          outcome: 'rejected',
          actorRole: 'KT_PROCUREMENT_BUYER',
          objectId: poALineId,
          requestId: rejectedReceipt.requestId,
          statusCode: rejectedReceipt.status,
          errorCode: String(rejectError.code).toUpperCase(),
        },
      ],
      [
        exact(
          'late_receipt_not_persisted',
          '0',
          required(noLateReceipt.rows[0], 'late receipt count').count,
        ),
      ],
    );

    const replenish = await createPurchaseOrderFromProposalUi(
      page,
      database,
      buyerAfterClose,
      fixture,
      purchaseProposal,
      `PO-T2-B-${token}-${viewportCode}`,
      '6',
    );
    const poBId = replenish.id;
    const poBLine = await database.query<{ id: string }>(
      'SELECT id FROM purchase_order_lines WHERE tenant_id=$1 AND purchase_order_id=$2',
      [fixture.companyId, poBId],
    );
    expect(poBLine.rows).toHaveLength(1);
    const poBLineId = required(poBLine.rows[0], 'PO-B line').id;
    const poBHistory = await database.query<{
      allocated: string;
      released: string;
      active: string;
      sources: string;
    }>(
      `SELECT sum(a.allocated_quantity)::text allocated,sum(a.released_quantity)::text released,
              sum(a.active_quantity)::text active,count(DISTINCT a.sales_order_line_id)::text sources
         FROM purchase_order_mrp_source_allocations a
        WHERE a.tenant_id=$1 AND a.purchase_order_line_id=$2`,
      [fixture.companyId, poBLineId],
    );
    expect(poBHistory.rows).toEqual([
      { allocated: '6.000000', released: '0.000000', active: '6.000000', sources: '1' },
    ]);
    const detail = await page.evaluate(async (id) => {
      const response = await fetch(`/api/v1/purchase-orders/${id}`, { credentials: 'same-origin' });
      return { status: response.status, body: (await response.json()) as unknown };
    }, poBId);
    expect(detail.status).toBe(200);
    const detailLines = record(detail.body).lines;
    expect(Array.isArray(detailLines)).toBe(true);
    const poLineForBuyer = record((detailLines as unknown[])[0]);
    expect(poLineForBuyer).not.toHaveProperty('mrpAllocations');
    const sourceLineage = await database.query<{
      source_order_number: string;
      source_line_number: number;
      source_sales_quantity: string;
      allocated_quantity: string;
      trace: Json;
    }>(
      `SELECT o.order_number source_order_number,sl.line_number source_line_number,
              sl.quantity::text source_sales_quantity,a.allocated_quantity::text allocated_quantity,
              source.trace
         FROM purchase_order_mrp_source_allocations a
         JOIN mrp_proposal_line_allocations source ON source.id=a.mrp_proposal_line_allocation_id AND source.tenant_id=a.tenant_id
         JOIN sales_order_lines sl ON sl.id=a.sales_order_line_id AND sl.tenant_id=a.tenant_id
         JOIN sales_orders o ON o.id=sl.sales_order_id AND o.tenant_id=sl.tenant_id
        WHERE a.tenant_id=$1 AND a.purchase_order_line_id=$2 ORDER BY sl.line_number`,
      [fixture.companyId, poBLineId],
    );
    expect(sourceLineage.rows.map((source) => source.source_line_number)).toEqual([2]);
    expect(
      sourceLineage.rows.every((source) => source.source_order_number === fixture.salesOrderNumber),
    ).toBe(true);
    expect(
      sourceLineage.rows.reduce(
        (sum, allocation) => sum + Number(allocation.allocated_quantity),
        0,
      ),
    ).toBe(6);
    expect(sourceLineage.rows.every((source) => Array.isArray(source.trace.bomPaths))).toBe(true);
    await signIn(page, 'KT_DEMAND_PLANNER');
    const plannerRunDetail = await page.evaluate(async (id) => {
      const response = await fetch(`/api/v1/mrp-runs/${id}`, { credentials: 'same-origin' });
      return { status: response.status, body: (await response.json()) as unknown };
    }, runIdValue);
    expect(plannerRunDetail.status).toBe(200);
    const plannerDetail = record(plannerRunDetail.body);
    const plannerProposals = Array.isArray(plannerDetail.proposals)
      ? (plannerDetail.proposals as Json[])
      : [];
    expect(
      plannerProposals.some(
        (proposal) => proposal.id === purchaseProposal.id && proposal.proposal_type === 'PURCHASE',
      ),
    ).toBe(true);
    const plannerOrders = Array.isArray(plannerDetail.purchaseOrders)
      ? (plannerDetail.purchaseOrders as Json[]).filter(
          (order) => order.proposalId === purchaseProposal.id,
        )
      : [];
    expect(plannerOrders.map((order) => order.poNumber)).toEqual([
      `PO-T2-A-${token}-${viewportCode}`,
      `PO-T2-B-${token}-${viewportCode}`,
    ]);
    const plannerPoA = record(plannerOrders[0]);
    const plannerPoB = record(plannerOrders[1]);
    const plannerPoALine = record((plannerPoA.lines as unknown[])[0]);
    const plannerPoBLine = record((plannerPoB.lines as unknown[])[0]);
    expect(
      [
        plannerPoALine.orderedQuantity,
        plannerPoALine.receivedQuantity,
        plannerPoALine.shortClosedQuantity,
        plannerPoALine.openQuantity,
      ].map(Number),
    ).toEqual([10, 4, 6, 0]);
    expect(
      [
        plannerPoBLine.orderedQuantity,
        plannerPoBLine.receivedQuantity,
        plannerPoBLine.shortClosedQuantity,
        plannerPoBLine.openQuantity,
      ].map(Number),
    ).toEqual([6, 0, 0, 6]);
    const plannerPoBAllocations = plannerPoBLine.sourceAllocations as Json[];
    expect(
      plannerPoBAllocations,
      'PO-B must allocate only the unfulfilled second source line',
    ).toHaveLength(1);
    expect(
      plannerPoBAllocations
        .map((allocation) => Number(allocation.sourceSalesOrderLineNumber))
        .sort(),
    ).toEqual([2]);
    expect(
      plannerPoBAllocations.reduce(
        (sum, allocation) => sum + Number(allocation.allocatedQuantity),
        0,
      ),
    ).toBe(6);
    expect(plannerPoBAllocations.every((allocation) => allocation.mrpTrace !== undefined)).toBe(
      true,
    );
    await page.goto(
      `/#/material-planning?run=${encodeURIComponent(runIdValue)}&proposal=${encodeURIComponent(purchaseProposal.id)}`,
    );
    const mrpPurchases = page.getByTestId('kt-mrp-purchases');
    await expect(mrpPurchases).toBeVisible();
    await expect(page.getByTestId('kt-mrp-purchase')).toHaveCount(2);
    await expect(mrpPurchases).toContainText('采购行 1');
    await expect(mrpPurchases).toContainText('建议 10 · 已收 4 · 短交关闭 6 · 未到 0');
    await expect(mrpPurchases).toContainText('建议 6 · 已收 0 · 短交关闭 0 · 未到 6');
    await expect(page.getByTestId('kt-mrp-purchase-source-allocation')).toHaveCount(3);
    recordStep(
      'purchase.create-replenishment',
      [replenish.observation],
      [
        exact('po_b_distinct_from_closed_po_a', true, poBId !== poAId),
        exact(
          'po_b_allocation_linked_to_original_suggestion',
          '6/0/6',
          [poBHistory.rows[0]?.allocated, poBHistory.rows[0]?.released, poBHistory.rows[0]?.active]
            .map((value) => String(Number(value)))
            .join('/'),
        ),
        exact(
          'po_b_source_sales_order_line_numbers',
          '2',
          sourceLineage.rows.map((source) => source.source_line_number).join(','),
        ),
        exact(
          'po_b_source_rows_include_mrp_bom_traces',
          1,
          sourceLineage.rows.filter((source) => Array.isArray(source.trace.bomPaths)).length,
        ),
        exact('mrp_run_detail_po_a_po_b_linkage', 2, plannerOrders.length),
        exact(
          'mrp_run_detail_receipt_closure_open_amounts',
          '10/4/6/0;6/0/0/6',
          [
            [
              plannerPoALine.orderedQuantity,
              plannerPoALine.receivedQuantity,
              plannerPoALine.shortClosedQuantity,
              plannerPoALine.openQuantity,
            ],
            [
              plannerPoBLine.orderedQuantity,
              plannerPoBLine.receivedQuantity,
              plannerPoBLine.shortClosedQuantity,
              plannerPoBLine.openQuantity,
            ],
          ]
            .map((values) => values.map(Number).join('/'))
            .join(';'),
        ),
      ],
    );
    const buyerAfterLineageRead = await signIn(page, 'KT_PROCUREMENT_BUYER');
    const remainder = await receivePurchaseOrderLineUi(
      page,
      database,
      buyerAfterLineageRead,
      fixture,
      poBId,
      poBLineId,
      `GR-T2-B-6-${token}-${viewportCode}`,
      `DN-T2-B-6-${token}-${viewportCode}`,
      `LOT-T2-B-6-${token}-${viewportCode}`,
      '6',
    );
    const poBReceived = await database.query<{ received: string }>(
      `SELECT coalesce(sum(r.quantity),0)::text received FROM goods_receipt_lines r
        WHERE r.tenant_id=$1 AND r.purchase_order_line_id=$2`,
      [fixture.companyId, poBLineId],
    );
    recordStep(
      'purchase.receive-remainder',
      [remainder],
      [
        exact(
          'second_po_received_quantity',
          '6',
          String(Number(poBReceived.rows[0]?.received ?? 0)),
        ),
      ],
    );

    const shopFloor = await runT2ShopfloorUiSteps(journey, {
      fixture,
      database,
      productionProposalId: productionProposal.id,
      frozenBomVersionId: scenarioBomVersionId,
      itemVersionId: fixture.productItemVersionId,
      routingVersionId: fixture.routingVersionId,
      workOrderNumber: fixture.workOrderNumber,
      plannedQuantity: '10',
      plannedStartAt: productionProposal.start_at,
      plannedDueAt: productionProposal.due_at,
      materialItemVersionId: fixture.materialItemVersionId,
      materialLotId: fixture.lotId,
      materialLocationId: fixture.locationId,
      finishedRollLocationId: fixture.finishedRollLocationId,
      materialIssueQuantity: String(Number(fixture.materialQuantityPerOutput) * 10),
      orderLines: lines,
    });
    const completedOrder = await database.query<{ state: string }>(
      `SELECT state FROM production_order_effective_states
        WHERE tenant_id=$1 AND production_order_id=$2`,
      [fixture.companyId, shopFloor.workOrderId],
    );
    expect(completedOrder.rows[0]?.state).toBe('COMPLETED');
    const finalRolls = await database.query<{ quantity: string; sales_order_line_id: string }>(
      `SELECT r.quantity::text,a.sales_order_line_id
         FROM production_roll_line_allocations a
         JOIN production_rolls r ON r.tenant_id=a.tenant_id AND r.id=a.production_roll_id
        WHERE a.tenant_id=$1 AND r.production_order_id=$2 ORDER BY r.roll_number`,
      [fixture.companyId, shopFloor.workOrderId],
    );
    expect(finalRolls.rows.map((roll) => Number(roll.quantity))).toEqual([4, 2, 4]);
    expect(finalRolls.rows.map((roll) => roll.sales_order_line_id)).toEqual([
      lines[0]?.id,
      lines[1]?.id,
      lines[1]?.id,
    ]);
  } finally {
    await database.close();
  }
}
