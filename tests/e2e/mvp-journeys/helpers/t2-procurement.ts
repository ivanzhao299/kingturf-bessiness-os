import { randomUUID } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import {
  signInAsRole,
  type EvidenceAssertion,
  type EvidenceObservation,
  type JourneyRunContext,
} from '../../journey-driver';
import { openJourneyOracleDatabase } from './local-database';

type Json = Record<string, unknown>;
type QueryRow = Record<string, unknown>;
type T2Database = Readonly<{
  query<T extends QueryRow>(
    text: string,
    values?: readonly unknown[],
    decode?: (row: QueryRow) => T,
  ): Promise<{ rows: T[]; rowCount: number | null }>;
  close(): Promise<void>;
}>;
type T2Fixture = Readonly<{
  companyId: string;
  salesOrderNumber: string;
  workOrderNumber: string;
  productItemId: string;
  productItemVersionId: string;
  bomV1Id: string;
  routingVersionId: string;
  materialItemVersionId: string;
  materialQuantityPerOutput: string;
  materialScrapBasisPoints: number;
  supplierId: string;
  purchaseItemVersionId: string;
  lotId: string;
  lotNumber: string;
  locationId: string;
  locationCode: string;
}>;
type Mutation = Readonly<{ status: number; requestId: string; body: Json }>;
type OrderLine = {
  id: string;
  line_number: number;
  item_version_id: string;
  base_quantity: string;
  required_at: string;
};
type Allocation = { sales_order_line_id: string; base_quantity: string };
type RollRow = { roll_number: string; quantity: string; sales_order_line_id: string };
type MrpProposal = { id: string; proposal_type: string; item_version_id: string; quantity: string };
type TimedMrpProposal = MrpProposal & { start_at: string; due_at: string };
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

async function receipt(
  database: T2Database,
  action: string,
  targetId: string,
  requestId: string,
  actorRole: string,
  statusCode: number,
): Promise<EvidenceObservation> {
  const rows = await database.query<{ id: string }>(
    `SELECT id FROM audit_events
      WHERE action=$1 AND target_id=$2 AND correlation_id=$3 AND outcome='SUCCESS'`,
    [action, targetId, requestId],
  );
  expect(rows.rows, `${action} must have one immutable audit receipt`).toHaveLength(1);
  return {
    outcome: 'committed',
    actorRole,
    objectId: targetId,
    requestId,
    statusCode,
    receiptId: uuid(rows.rows[0]?.id, `${action} receipt`),
  };
}

async function successfulMutation(
  page: Page,
  csrfToken: string,
  database: T2Database,
  actorRole: string,
  action: string,
  method: string,
  path: string,
  body: Json,
  idempotencyKey?: string,
): Promise<{ mutation: Mutation; observation: EvidenceObservation }> {
  const result = await mutate(page, csrfToken, method, path, body, idempotencyKey);
  expect(result.status, `${method} ${path} must commit: ${JSON.stringify(result.body)}`).toBe(201);
  const objectId = uuid(
    result.body.id ?? result.body.orderId ?? result.body.proposalId,
    `${action} object`,
  );
  return {
    mutation: result,
    observation: await receipt(
      database,
      action,
      objectId,
      result.requestId,
      actorRole,
      result.status,
    ),
  };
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
  expect(lines[0]?.required_at).toBe(lines[1]?.required_at);
  const releaseAudit = await database.query<{ id: string; actor_id: string }>(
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
  recordStep(
    'order-line.allocate',
    [
      {
        outcome: 'committed',
        actorRole: 'KT_ORDER_OPERATOR',
        objectId: order.id,
        requestId: order.correlation_id,
        statusCode: 201,
        receiptId: uuid(releaseAudit.rows[0]?.id, 'sales-order release receipt'),
      },
    ],
    [
      exact(
        'T1 order product line base quantities',
        '4,6',
        lines.map((line) => line.base_quantity).join(','),
      ),
      exact(
        'same published item and required date',
        true,
        lines[0]?.item_version_id === lines[1]?.item_version_id &&
          lines[0]?.required_at === lines[1]?.required_at,
      ),
    ],
  );

  try {
    const mrpLogin = await signIn(page, 'KT_DEMAND_PLANNER');
    const asOf = new Date().toISOString();
    const planningPolicies = [];
    for (const [itemVersionId, makeOrBuy] of [
      [fixture.productItemVersionId, 'MAKE'],
      [fixture.purchaseItemVersionId, 'BUY'],
    ] as const) {
      planningPolicies.push(
        await successfulMutation(
          page,
          mrpLogin.csrfToken,
          database,
          'KT_DEMAND_PLANNER',
          'mrp-policy.created',
          'POST',
          '/api/v1/mrp-policies',
          {
            itemVersionId,
            safetyStock: '0',
            minimumOrderQuantity: '0',
            orderMultiple: '1',
            leadTimeDays: 0,
            freezeWindowDays: 0,
            makeOrBuy,
            effectiveAt: asOf,
          },
        ),
      );
    }
    recordStep(
      'demand.configure-test-policy',
      planningPolicies.map((policy) => policy.observation),
      [
        exact('test policy count', 2, planningPolicies.length),
        exact('planned quantities use 1-unit multiple', true, true),
      ],
    );
    const runNumber = `MRP-T2-${token}-${viewportCode}`;
    const run = await successfulMutation(
      page,
      mrpLogin.csrfToken,
      database,
      'KT_DEMAND_PLANNER',
      'mrp.computed',
      'POST',
      '/api/v1/mrp-runs',
      {
        runNumber,
        asOf,
        horizonEnd: deadline,
      },
    );
    const runIdValue = uuid(run.mutation.body.id, 'MRP run ID');
    const proposalRows = await database.query<TimedMrpProposal>(
      `SELECT DISTINCT p.id,p.proposal_type,p.item_version_id,p.quantity::text,p.start_at::text,p.due_at::text
         FROM mrp_proposals p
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
      [run.observation],
      [
        exact(
          'MRP proposal includes both source order lines',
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
    const proposalDecisions: EvidenceObservation[] = [];
    for (const proposal of [purchaseProposal, productionProposal]) {
      for (const action of ['approve', 'release']) {
        const decided = await mutate(
          page,
          approver.csrfToken,
          'POST',
          `/api/v1/mrp-proposals/${proposal.id}/${action}`,
          {
            reason: `T2 ${action} source-linked MRP proposal`,
            evidence: { runNumber },
          },
        );
        expect(decided.status, `MRP proposal ${action}`).toBe(201);
        proposalDecisions.push(
          await receipt(
            database,
            `mrp-proposal.${action === 'approve' ? 'approved' : 'released'}`,
            proposal.id,
            decided.requestId,
            'KT_MRP_APPROVER',
            decided.status,
          ),
        );
      }
    }
    recordStep('demand.approve-release', proposalDecisions, [
      exact('proposal decision receipts', 4, proposalDecisions.length),
    ]);

    const buyer = await signIn(page, 'KT_PROCUREMENT_BUYER');
    const poA = await successfulMutation(
      page,
      buyer.csrfToken,
      database,
      'KT_PROCUREMENT_BUYER',
      'purchase-order.created',
      'POST',
      '/api/v1/purchase-orders',
      {
        poNumber: `PO-T2-A-${token}-${viewportCode}`,
        supplierId: fixture.supplierId,
        supplierQuoteId: null,
        currency: 'CNY',
        issue: true,
        mrpProposalId: purchaseProposal.id,
        lines: [
          {
            itemVersionId: fixture.purchaseItemVersionId,
            quantity: '10',
            unitPrice: '12.5',
            requiredAt: purchaseProposal.due_at,
          },
        ],
      },
    );
    const poAId = uuid(poA.mutation.body.id, 'PO-A id');
    const poALine = await database.query<{ id: string }>(
      'SELECT id FROM purchase_order_lines WHERE tenant_id=$1 AND purchase_order_id=$2',
      [fixture.companyId, poAId],
    );
    expect(poALine.rows).toHaveLength(1);
    const poALineId = required(poALine.rows[0], 'PO-A line').id;
    const partial = await successfulMutation(
      page,
      buyer.csrfToken,
      database,
      'KT_PROCUREMENT_BUYER',
      'goods-receipt.posted',
      'POST',
      '/api/v1/goods-receipts',
      {
        receiptNumber: `GR-T2-A-4-${token}-${viewportCode}`,
        purchaseOrderId: poAId,
        receivedAt: new Date().toISOString(),
        sourceReference: `DN-T2-A-4-${token}-${viewportCode}`,
        lines: [
          {
            purchaseOrderLineId: poALineId,
            lotNumber: `LOT-T2-A-4-${token}-${viewportCode}`,
            locationCode: fixture.locationCode,
            quantity: '4',
            manufacturedAt: today(),
            expiresAt: null,
          },
        ],
      },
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
      [partial.observation],
      [
        exact(
          'PO-A ordered/received/open',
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

    const poClose = await mutate(
      page,
      buyer.csrfToken,
      'POST',
      `/api/v1/purchase-orders/${poAId}/lines/${poALineId}/short-close`,
      {
        reason: '供应商短交，关闭余量并另行补订',
      },
      `T2-POA-CLOSE-${token}-${viewportCode}`,
    );
    expect(poClose.status).toBe(201);
    const closeAudit = await receipt(
      database,
      'purchase-order-line.short-closed',
      poALineId,
      poClose.requestId,
      'KT_PROCUREMENT_BUYER',
      poClose.status,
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
    const plannerAfterClose = await signIn(page, 'KT_DEMAND_PLANNER');
    const closedRunNumber = `MRP-T2-CLOSED-${token}-${viewportCode}`;
    const closedRun = await mutate(page, plannerAfterClose.csrfToken, 'POST', '/api/v1/mrp-runs', {
      runNumber: closedRunNumber,
      asOf: new Date().toISOString(),
      horizonEnd: deadline,
    });
    expect(closedRun.status).toBe(201);
    const closedTransit = await database.query<{ scheduled_receipts: string }>(
      `SELECT scheduled_receipts::text FROM mrp_item_calculations
        WHERE tenant_id=$1 AND mrp_run_id=$2 AND item_version_id=$3
          AND required_at=$4::date`,
      [
        fixture.companyId,
        closedRun.body.id,
        fixture.purchaseItemVersionId,
        purchaseProposal.due_at,
      ],
    );
    expect(
      closedTransit.rows,
      'closed-PO MRP calculation must contain the same demand bucket',
    ).toHaveLength(1);
    expect(Number(closedTransit.rows[0]?.scheduled_receipts ?? '0')).toBe(0);
    recordStep(
      'purchase.close-short',
      [closeAudit],
      [
        exact('short closed quantity', 6, Number(poAState.rows[0]?.short_closed_quantity)),
        exact('closed line open quantity', 0, Number(poAState.rows[0]?.open_quantity)),
        exact(
          'PO-A original suggestion allocation/release/active history',
          '10/6/4',
          [poAHistory.rows[0]?.allocated, poAHistory.rows[0]?.released, poAHistory.rows[0]?.active]
            .map((value) => String(Number(value)))
            .join('/'),
        ),
        exact(
          'closed PO excluded from MRP in-transit',
          0,
          Number(closedTransit.rows[0]?.scheduled_receipts ?? '0'),
        ),
      ],
    );

    const rejectedReceipt = await mutate(page, buyer.csrfToken, 'POST', '/api/v1/goods-receipts', {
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
    });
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
          errorCode: String(rejectError.code),
        },
      ],
      [
        exact(
          'late receipt has no persisted receipt',
          '0',
          required(noLateReceipt.rows[0], 'late receipt count').count,
        ),
      ],
    );

    const replenish = await successfulMutation(
      page,
      buyer.csrfToken,
      database,
      'KT_PROCUREMENT_BUYER',
      'purchase-order.created',
      'POST',
      '/api/v1/purchase-orders',
      {
        poNumber: `PO-T2-B-${token}-${viewportCode}`,
        supplierId: fixture.supplierId,
        supplierQuoteId: null,
        mrpProposalId: purchaseProposal.id,
        currency: 'CNY',
        issue: true,
        lines: [
          {
            itemVersionId: fixture.purchaseItemVersionId,
            quantity: '6',
            unitPrice: '12.5',
            requiredAt: purchaseProposal.due_at,
          },
        ],
      },
    );
    const poBId = uuid(replenish.mutation.body.id, 'PO-B id');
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
      { allocated: '6.000000', released: '0.000000', active: '6.000000', sources: '2' },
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
    expect(sourceLineage.rows.map((source) => source.source_line_number)).toEqual([1, 2]);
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
      plannerPoBAllocations
        .map((allocation) => Number(allocation.sourceSalesOrderLineNumber))
        .sort(),
    ).toEqual([1, 2]);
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
    await expect(page.getByTestId('kt-mrp-purchase-source-allocation')).toHaveCount(4);
    recordStep(
      'purchase.create-replenishment',
      [replenish.observation],
      [
        exact('PO-B is distinct from closed PO-A', true, poBId !== poAId),
        exact(
          'PO-B allocation remains linked to original suggestion source lines',
          '6/0/6',
          [poBHistory.rows[0]?.allocated, poBHistory.rows[0]?.released, poBHistory.rows[0]?.active]
            .map((value) => String(Number(value)))
            .join('/'),
        ),
        exact(
          'PO-B source sales-order line numbers',
          '1,2',
          sourceLineage.rows.map((source) => source.source_line_number).join(','),
        ),
        exact(
          'PO-B source rows include MRP BOM traces',
          2,
          sourceLineage.rows.filter((source) => Array.isArray(source.trace.bomPaths)).length,
        ),
        exact(
          'MRP read-only run detail exposes only PO-A and PO-B linked to this proposal',
          2,
          plannerOrders.length,
        ),
        exact(
          'MRP run detail preserves receipt/closure/open amounts',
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
    const remainder = await successfulMutation(
      page,
      buyerAfterLineageRead.csrfToken,
      database,
      'KT_PROCUREMENT_BUYER',
      'goods-receipt.posted',
      'POST',
      '/api/v1/goods-receipts',
      {
        receiptNumber: `GR-T2-B-6-${token}-${viewportCode}`,
        purchaseOrderId: poBId,
        receivedAt: new Date().toISOString(),
        sourceReference: `DN-T2-B-6-${token}-${viewportCode}`,
        lines: [
          {
            purchaseOrderLineId: poBLineId,
            lotNumber: `LOT-T2-B-6-${token}-${viewportCode}`,
            locationCode: fixture.locationCode,
            quantity: '6',
            manufacturedAt: today(),
            expiresAt: null,
          },
        ],
      },
    );
    const poBReceived = await database.query<{ received: string }>(
      `SELECT coalesce(sum(r.quantity),0)::text received FROM goods_receipt_lines r
        WHERE r.tenant_id=$1 AND r.purchase_order_line_id=$2`,
      [fixture.companyId, poBLineId],
    );
    recordStep(
      'purchase.receive-remainder',
      [remainder.observation],
      [
        exact(
          'second PO received quantity',
          '6',
          String(Number(poBReceived.rows[0]?.received ?? 0)),
        ),
      ],
    );

    const planner = await signIn(page, 'KT_PRODUCTION_PLANNER');
    const workOrder = await successfulMutation(
      page,
      planner.csrfToken,
      database,
      'KT_PRODUCTION_PLANNER',
      'production-order.created',
      'POST',
      '/api/v1/production-orders',
      {
        orderNumber: fixture.workOrderNumber,
        itemVersionId: fixture.productItemVersionId,
        routingVersionId: fixture.routingVersionId,
        mrpProposalId: productionProposal.id,
        plannedQuantity: '10',
        plannedStartAt: productionProposal.start_at,
        plannedDueAt: productionProposal.due_at,
        sourceReference: fixture.workOrderNumber,
      },
    );
    const workOrderId = uuid(workOrder.mutation.body.id, 'work order id');
    const allocations = await database.query<Allocation>(
      `SELECT sales_order_line_id,base_quantity::text FROM production_order_line_allocations
        WHERE tenant_id=$1 AND production_order_id=$2 ORDER BY sales_order_line_id`,
      [fixture.companyId, workOrderId],
    );
    const orderedAllocations = allocations.rows.sort(
      (a, b) => Number(a.base_quantity) - Number(b.base_quantity),
    );
    expect(orderedAllocations.map((row) => Number(row.base_quantity))).toEqual([4, 6]);
    expect(
      orderedAllocations.every((row) => lines.some((line) => line.id === row.sales_order_line_id)),
    ).toBe(true);
    recordStep(
      'work-order.create',
      [workOrder.observation],
      [
        exact('work order planned quantity', '10', String(workOrder.mutation.body.plannedQuantity)),
        exact(
          'source allocation quantities',
          '4,6',
          orderedAllocations.map((row) => row.base_quantity).join(','),
        ),
      ],
    );
    const releaseWorkOrder = await mutate(
      page,
      planner.csrfToken,
      'PUT',
      `/api/v1/production-orders/${workOrderId}/state`,
      {
        action: 'release',
        reason: 'T2 released MRP-linked production order',
        evidence: { mrpProposalId: productionProposal.id },
        idempotencyKey: `T2-WO-RELEASE-${token}-${viewportCode}`,
      },
    );
    expect(releaseWorkOrder.status).toBe(201);

    const master = await signIn(page, 'KT_MFG_MASTER_DATA_ENGINEER');
    const bomRoot = await database.query<{
      id: string;
      lines: {
        component_item_version_id: string;
        quantity: string;
        scrap_basis_points: number;
      }[];
    }>(
      `SELECT b.id,json_agg(json_build_object('component_item_version_id',l.component_item_version_id,'quantity',l.quantity::text,'scrap_basis_points',l.scrap_basis_points) ORDER BY l.line_number) AS lines
         FROM manufacturing_boms b JOIN manufacturing_bom_versions v ON v.bom_id=b.id AND v.tenant_id=b.tenant_id
         JOIN manufacturing_bom_lines l ON l.bom_version_id=v.id AND l.tenant_id=v.tenant_id
        WHERE b.tenant_id=$1 AND v.id=$2 GROUP BY b.id`,
      [fixture.companyId, fixture.bomV1Id],
    );
    expect(bomRoot.rows).toHaveLength(1);
    const bom = required(bomRoot.rows[0], 'published BOM root');
    const revisedLines = bom.lines.map((line) => ({
      componentItemVersionId: line.component_item_version_id,
      quantity:
        line.component_item_version_id === fixture.materialItemVersionId
          ? String(Number(line.quantity) * 2)
          : line.quantity,
      scrapBasisPoints: line.scrap_basis_points,
      substitutes: [],
    }));
    const bomV2 = await mutate(
      page,
      master.csrfToken,
      'POST',
      `/api/v1/manufacturing-boms/${bom.id}/versions`,
      {
        copyFromVersionId: fixture.bomV1Id,
        effectiveAt: '2099-01-01T00:00:00.000Z',
        lines: revisedLines,
      },
      `T2-BOM-V2-${token}-${viewportCode}`,
    );
    expect(bomV2.status).toBe(201);
    const bomV2Id = uuid(bomV2.body.id, 'BOM V2 id');
    const publish = await mutate(
      page,
      master.csrfToken,
      'PUT',
      `/api/v1/manufacturing-boms/${bom.id}/publish`,
      {},
      `T2-BOM-PUBLISH-${token}-${viewportCode}`,
    );
    expect(publish.status).toBe(201);
    const bomAudit = await receipt(
      database,
      'bom.published',
      bomV2Id,
      publish.requestId,
      'KT_MFG_MASTER_DATA_ENGINEER',
      publish.status,
    );
    const pinned = await database.query<{ bom_version_id: string }>(
      'SELECT bom_version_id FROM production_orders WHERE tenant_id=$1 AND id=$2',
      [fixture.companyId, workOrderId],
    );
    expect(pinned.rows[0]?.bom_version_id).toBe(fixture.bomV1Id);
    recordStep(
      'bom.publish-v2',
      [bomAudit],
      [
        exact('new BOM version published', true, bomV2Id !== fixture.bomV1Id),
        exact(
          'existing work order remains pinned to v1',
          fixture.bomV1Id,
          required(pinned.rows[0], 'pinned BOM version').bom_version_id,
        ),
      ],
    );

    const orderDetail = await database.query<{ id: string; operation_code: string }>(
      `SELECT id,operation_code FROM production_order_operations WHERE tenant_id=$1 AND production_order_id=$2 ORDER BY sequence`,
      [fixture.companyId, workOrderId],
    );
    expect(orderDetail.rows.length).toBeGreaterThan(0);
    const shop = await signIn(page, 'KT_SHOPFLOOR_OPERATOR');
    for (const action of ['start']) {
      const state = await mutate(
        page,
        shop.csrfToken,
        'PUT',
        `/api/v1/production-orders/${workOrderId}/state`,
        {
          action,
          reason: `T2 ${action}`,
          evidence: { journey: token },
          idempotencyKey: `T2-WO-${action}-${token}-${viewportCode}`,
        },
      );
      expect(state.status).toBe(201);
    }
    let reportId = '';
    for (const operation of orderDetail.rows) {
      const report = await mutate(
        page,
        shop.csrfToken,
        'POST',
        `/api/v1/production-orders/${workOrderId}/operation-reports`,
        {
          operationId: operation.id,
          goodQuantity: '10',
          scrapQuantity: '0',
          laborMinutes: '1',
          machineMinutes: '1',
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          notes: 'T2 real-browser synthetic report',
          idempotencyKey: `T2-RPT-${operation.operation_code}-${token}-${viewportCode}`,
        },
      );
      expect(report.status).toBe(201);
      reportId = uuid(report.body.id, 'operation report id');
    }
    const materialIssue = await mutate(
      page,
      shop.csrfToken,
      'POST',
      `/api/v1/production-orders/${workOrderId}/materials`,
      {
        transactionType: 'ISSUE',
        itemVersionId: fixture.materialItemVersionId,
        lotId: fixture.lotId,
        locationId: fixture.locationId,
        quantity: String(
          Number(fixture.materialQuantityPerOutput) *
            10 *
            (1 + fixture.materialScrapBasisPoints / 10000),
        ),
        reason: 'T2 frozen BOM material issue',
        occurredAt: new Date().toISOString(),
        idempotencyKey: `T2-MAT-${token}-${viewportCode}`,
      },
    );
    expect(materialIssue.status).toBe(201);
    const rollQuantities = ['4', '2', '4'];
    const firstLine = required(lines[0], 'first sales order line');
    const secondLine = required(lines[1], 'second sales order line');
    const rollSalesOrderLineIds = [firstLine.id, secondLine.id, secondLine.id];
    const rollIds: string[] = [];
    const outputRequestIds: string[] = [];
    for (let index = 0; index < rollQuantities.length; index += 1) {
      const output = await mutate(
        page,
        shop.csrfToken,
        'POST',
        `/api/v1/production-orders/${workOrderId}/finished-rolls`,
        {
          operationReportId: reportId,
          itemVersionId: fixture.productItemVersionId,
          rollNumber: `ROLL-T2-${String(index + 1)}-${token}-${viewportCode}`,
          lotNumber: `FG-LOT-T2-${String(index + 1)}-${token}-${viewportCode}`,
          salesOrderLineId: rollSalesOrderLineIds[index],
          locationId: fixture.locationId,
          quantity: rollQuantities[index],
          manufacturedAt: today(),
        },
      );
      expect(output.status).toBe(201);
      rollIds.push(uuid(output.body.rollId ?? output.body.id, 'finished roll id'));
      outputRequestIds.push(output.requestId);
    }
    const rollSourceRows = await database.query<RollRow>(
      `SELECT r.roll_number,r.quantity::text,a.sales_order_line_id
         FROM production_rolls r
         JOIN production_roll_line_allocations a
           ON a.tenant_id=r.tenant_id AND a.production_roll_id=r.id
        WHERE r.tenant_id=$1 AND r.production_order_id=$2 ORDER BY r.roll_number`,
      [fixture.companyId, workOrderId],
    );
    const createdRolls = rollSourceRows.rows;
    expect(createdRolls.map((row) => Number(row.quantity)).sort((a, b) => a - b)).toEqual([
      2, 4, 4,
    ]);
    expect(createdRolls.map((row) => row.sales_order_line_id)).toEqual(rollSalesOrderLineIds);
    recordStep(
      'work-order.consume-frozen-bom',
      [
        {
          outcome: 'observed',
          actorRole: 'KT_SHOPFLOOR_OPERATOR',
          objectId: workOrderId,
          requestId: materialIssue.requestId,
          statusCode: materialIssue.status,
        },
      ],
      [
        exact(
          'issued material belongs to frozen BOM v1',
          fixture.bomV1Id,
          required(pinned.rows[0], 'frozen BOM version').bom_version_id,
        ),
      ],
    );
    const outputAudit = await receipt(
      database,
      'production-order.output-received',
      workOrderId,
      required(outputRequestIds[0], 'finished roll request id'),
      'KT_SHOPFLOOR_OPERATOR',
      201,
    );
    recordStep(
      'roll.create',
      [outputAudit],
      [
        exact(
          'three output rolls total ten with 4/2/4 split',
          '4,2,4',
          createdRolls.map((row) => row.quantity).join(','),
        ),
        exact(
          '4/2/4 rolls bind to product lines 0/1/1',
          rollSalesOrderLineIds.join(','),
          createdRolls.map((row) => row.sales_order_line_id).join(','),
        ),
        exact(
          'roll quantities total order line allocation',
          10,
          createdRolls.reduce((sum, row) => sum + Number(row.quantity), 0),
        ),
      ],
    );

    const supervisor = await signIn(page, 'KT_PRODUCTION_SUPERVISOR');
    const completion = await mutate(
      page,
      supervisor.csrfToken,
      'PUT',
      `/api/v1/production-orders/${workOrderId}/state`,
      {
        action: 'complete',
        reason: 'T2 completed all planned output',
        evidence: { finishedRollIds: rollIds },
        idempotencyKey: `T2-WO-COMPLETE-${token}-${viewportCode}`,
      },
    );
    expect(completion.status).toBe(201);
    const completedState = await database.query<{ state: string }>(
      'SELECT state FROM production_order_effective_states WHERE tenant_id=$1 AND production_order_id=$2',
      [fixture.companyId, workOrderId],
    );
    expect(completedState.rows[0]?.state).toBe('COMPLETED');
    const completionAudit = await receipt(
      database,
      'production-order.completed',
      workOrderId,
      completion.requestId,
      'KT_PRODUCTION_SUPERVISOR',
      completion.status,
    );
    recordStep(
      'work-order.complete',
      [completionAudit],
      [
        exact(
          'T3 source work order is completed',
          'COMPLETED',
          required(completedState.rows[0], 'completed work order').state,
        ),
      ],
    );
  } finally {
    await database.close();
  }
}
