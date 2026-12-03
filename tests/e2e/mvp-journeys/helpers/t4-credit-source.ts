import { randomUUID } from 'node:crypto';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { releasedOrderFixture } from '../../../../apps/api/test/fixtures/released-order-http';
import { signInAsRole, type EvidenceAssertion, type JourneyRunContext } from '../../journey-driver';
import { findLogisticsSourceByWorkOrder, type LogisticsSource } from './logistics-source';
import { assertJourneyOracleTarget, openJourneyOracleDatabase } from './local-database';

/* eslint-disable @typescript-eslint/no-unnecessary-type-parameters */

type Json = Record<string, unknown>;
type Oracle = Readonly<{
  query<T extends Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
  close(): Promise<void>;
}>;
type ApiReceipt = Readonly<{ body: Json; requestId: string }>;

const object = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const array = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : []);
const idOf = (value: Json, label: string): string => {
  const id = value.id ?? object(value.data).id;
  expect(id, `${label} must return an ID`).toMatch(/^[0-9a-f-]{36}$/iu);
  return String(id);
};
const asText = (value: unknown, label: string): string => {
  expect(value, `${label} must be a string`).toEqual(expect.any(String));
  return String(value);
};
const assertion = (
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
): EvidenceAssertion => ({ name, expected, actual });
const safeToken = (value: string): string =>
  value
    .replaceAll(/[^A-Za-z0-9-]/gu, '')
    .slice(-22)
    .toUpperCase();

export const roleForCommercialPath = (path: string, suppliedToken: string): string => {
  if (/^\/credit-decisions\/[0-9a-f-]+\/approve$/u.test(path)) return 'KT_CREDIT_APPROVER';
  if (/^\/quote-revisions\/[0-9a-f-]+\/approve$/u.test(path)) return 'KT_QUOTE_APPROVER';
  if (/^\/quote-revisions\/[0-9a-f-]+\/issue$/u.test(path)) return 'KT_QUOTE_ISSUER';
  if (/^\/contracts\/[0-9a-f-]+\/sign$/u.test(path)) return 'KT_CONTRACT_SIGNATORY';
  if (suppliedToken === 'credit-approver') return 'KT_CREDIT_APPROVER';
  if (path === '/customers') return 'KT_CUSTOMER_STEWARD';
  if (path === '/opportunities') return 'KT_OPPORTUNITY_OWNER';
  if (path === '/ctrs' || /^\/ctr-versions\/[0-9a-f-]+\/submit$/u.test(path))
    return 'KT_OPPORTUNITY_OWNER';
  if (/^\/ctr-versions\/[0-9a-f-]+\/decision$/u.test(path)) return 'KT_CTR_REVIEWER';
  if (path === '/technical-solutions') return 'KT_SOLUTION_ENGINEER';
  if (path === '/cost-models' || path === '/cost-evaluations') return 'KT_COST_ANALYST';
  if (path === '/sales-policies' || path === '/sales-policy-evaluations')
    return 'KT_SALES_POLICY_ADMIN';
  if (path === '/quotes' || path.startsWith('/quote-revisions/')) return 'KT_QUOTE_EDITOR';
  if (path === '/credit-limits') return 'KT_CREDIT_APPROVER';
  if (path === '/credit-decisions') return 'KT_CREDIT_ANALYST';
  if (path === '/contracts') return 'KT_CONTRACT_SPECIALIST';
  return 'KT_ORDER_OPERATOR';
};

/**
 * At T4 runtime, create one independent ten-unit credit sale through the normal HTTP API,
 * then create its physical, costed, quality-released source through the normal command APIs.
 * No shipment request or warehouse release is prepared here; those remain T4's two observed
 * user actions. The only direct database access is the isolated, read-only oracle verification.
 */
export async function ensureT4CreditShipmentSource(
  journey: JourneyRunContext,
  fixture: Readonly<{ companyId: string; targetOrderNumber: string }>,
): Promise<
  Readonly<{ source: LogisticsSource; orderNumber: string; setupAssertions: EvidenceAssertion[] }>
> {
  expect(fixture.companyId).toMatch(/^[0-9a-f-]{36}$/iu);
  const configuredBaseUrl = process.env.KINGTURF_BASE_URL ?? 'http://127.0.0.1:4173';
  const parsedBaseUrl = new URL(configuredBaseUrl);
  expect(parsedBaseUrl.protocol, 'T4 runtime writes require local plain HTTP').toBe('http:');
  expect(parsedBaseUrl.hostname, 'T4 runtime writes require the local e2e web host').toBe(
    '127.0.0.1',
  );
  expect(parsedBaseUrl.username, 'T4 base URL must not include credentials').toBe('');
  expect(parsedBaseUrl.password, 'T4 base URL must not include credentials').toBe('');
  expect(parsedBaseUrl.pathname, 'T4 base URL must be an origin without a path').toBe('/');
  expect(parsedBaseUrl.search, 'T4 base URL must not include a query').toBe('');
  expect(parsedBaseUrl.hash, 'T4 base URL must not include a fragment').toBe('');
  const oracleConnection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!oracleConnection) throw new Error('E2E_LOCAL_DATABASE_URL is required for T4 preflight');
  await assertJourneyOracleTarget(oracleConnection, journey);
  const browser = journey.page.context().browser();
  if (!browser) throw new Error('T4 credit fixture browser is unavailable');
  const viewport = journey.viewport;
  const contexts = new Set<BrowserContext>();
  const pages = new Map<
    string,
    Promise<{
      page: Page;
      session: Awaited<ReturnType<typeof signInAsRole>>;
    }>
  >();
  const token = safeToken(process.env.MVP_JOURNEY_RUN_ID ?? randomUUID());
  const viewportToken = viewport.id.replaceAll(/[^A-Za-z0-9-]/gu, '').toUpperCase();
  const suffix = `${token}-${viewportToken}`;
  const baseUrl = () => parsedBaseUrl.origin;
  const actorFor = async (roleKey: string) => {
    let existing = pages.get(roleKey);
    if (!existing) {
      existing = (async () => {
        const context = await browser.newContext({
          baseURL: baseUrl(),
          viewport: { width: viewport.width, height: viewport.height },
        });
        contexts.add(context);
        const page = await context.newPage();
        page.setDefaultTimeout(10_000);
        page.setDefaultNavigationTimeout(10_000);
        journey.trackActorPage(page);
        const session = await signInAsRole(page, roleKey);
        return { page, session };
      })();
      pages.set(roleKey, existing);
    }
    return existing;
  };
  const api = async (
    roleKey: string,
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: Json,
  ): Promise<ApiReceipt> => {
    const { page, session } = await actorFor(roleKey);
    const response = await page.evaluate(
      async ({ requestMethod, requestPath, requestHeaders, requestBody }) => {
        const result = await fetch(`/api/v1${requestPath}`, {
          method: requestMethod,
          credentials: 'include',
          headers: requestHeaders,
          ...(requestMethod === 'GET' ? {} : { body: JSON.stringify(requestBody) }),
        });
        const responseBody: unknown = await result.json().catch(() => null);
        return {
          status: result.status,
          requestId: result.headers.get('x-correlation-id') ?? '',
          body: responseBody,
        };
      },
      {
        requestMethod: method,
        requestPath: path,
        requestHeaders: {
          'content-type': 'application/json',
          'x-kingturf-session-generation': session.generation,
          'x-kingturf-csrf': session.csrfToken,
          'Idempotency-Key': `T4-${safeToken(path)}-${randomUUID()}`,
        },
        requestBody: body ?? {},
      },
    );
    const responseBody = object(response.body);
    expect(
      response.status,
      `${method} ${path} should commit through the application API`,
    ).toBeGreaterThanOrEqual(200);
    expect(response.status, `${method} ${path} should not fail`).toBeLessThan(300);
    const requestId = response.requestId;
    expect(requestId, `${method} ${path} must have a correlation id`).toMatch(/^[0-9a-f-]{36}$/iu);
    return { body: responseBody, requestId };
  };
  const closeActors = async () => {
    await Promise.all([...contexts].map((context) => context.close()));
  };

  try {
    const master = 'KT_MFG_MASTER_DATA_ENGINEER';
    const planner = 'KT_DEMAND_PLANNER';
    const item = await api(master, 'POST', '/manufacturing-items', {
      sku: `T4-CREDIT-FG-${suffix}`,
      name: 'T4 独立赊销成品样品',
      itemType: 'FINISHED_GOOD',
      baseUnitCode: 'M2',
      specification: { fixture: 't4-independent-credit-sale' },
      effectiveAt: '2026-01-01T00:00:00Z',
      publish: true,
    });
    const itemVersionId = idOf(item.body, 'T4 finished good version');
    const itemId = asText(item.body.itemId, 'T4 finished good root item ID');

    const commercialRequest = async (
      path: string,
      suppliedToken: string,
      body?: Json,
    ): Promise<Json> => {
      const role = roleForCommercialPath(path, suppliedToken);
      const receipt = await api(role, body ? 'POST' : 'GET', path, body);
      return receipt.body;
    };
    const graph = await releasedOrderFixture(
      commercialRequest,
      'credit-builder',
      'credit-approver',
      true,
      '10',
      {
        shipmentStageCount: 2,
        productLine: {
          itemVersionId,
          requiredAt: '2099-06-30',
          quantity: '10',
          salesUnitCode: 'M2',
          baseUnitCode: 'M2',
          conversionFactor: '1',
          baseQuantity: '10',
        },
      },
    );
    const quoteOracleUrl = process.env.E2E_LOCAL_DATABASE_URL;
    if (!quoteOracleUrl)
      throw new Error('E2E_LOCAL_DATABASE_URL is required for T4 quote-line lookup');
    const quoteOracle: Oracle = await openJourneyOracleDatabase(quoteOracleUrl, journey);
    let quoteLineId: string;
    try {
      const quoteLine = await quoteOracle.query<{ id: string; quantity: string }>(
        'SELECT id,quantity::text FROM quote_lines WHERE tenant_id=$1 AND quote_revision_id=$2 ORDER BY line_number',
        [fixture.companyId, graph.quoteRevisionId],
      );
      expect(quoteLine.rows).toHaveLength(1);
      expect(quoteLine.rows[0]?.quantity).toBe('10.000000');
      quoteLineId = asText(quoteLine.rows[0]?.id, 'T4 issued product quote line');
    } finally {
      await quoteOracle.close();
    }
    const customerId = asText(graph.customerId, 'T4 source customer');
    const opportunityId = asText(graph.opportunityId, 'T4 source opportunity');
    const creditDecisionId = asText(graph.creditDecisionId, 'T4 approved credit decision');
    const contractRevisionId = asText(graph.contractRevisionId, 'T4 signed contract revision');
    const signatureEvidenceId = asText(graph.signatureEvidenceId, 'T4 contract signature evidence');
    const quoteRevisionId = asText(graph.quoteRevisionId, 'T4 issued quote revision');
    const quoteSnapshotId = asText(graph.quoteSnapshotId, 'T4 issued quote snapshot');
    const orderNumber = `SO-T4-CREDIT-${suffix}`;
    const order = await api('KT_ORDER_OPERATOR', 'POST', '/sales-orders', {
      customerId,
      opportunityId,
      orderNumber,
      quoteRevisionId,
      quoteSnapshotId,
      creditDecisionId,
      contractRevisionId,
      signatureEvidenceId,
      currency: 'CNY',
      total: '950000',
      lines: [
        {
          description: 'T4 independent synthetic credit sale product',
          quantity: '10',
          unitPrice: '100000',
          total: '950000',
          quoteLineId,
          lineKind: 'PRODUCT',
          itemVersionId,
          salesUnitCode: 'M2',
          baseUnitCode: 'M2',
          conversionFactor: '1',
          baseQuantity: '10',
          requiredAt: '2099-06-30',
        },
      ],
    });
    const orderId = idOf(order.body, 'T4 credit sale order');
    const oracleUrl = process.env.E2E_LOCAL_DATABASE_URL;
    if (!oracleUrl) throw new Error('E2E_LOCAL_DATABASE_URL is required for T4 order-line lookup');
    const orderOracle: Oracle = await openJourneyOracleDatabase(oracleUrl, journey);
    let orderLineId: string;
    try {
      const line = await orderOracle.query<{ id: string }>(
        'SELECT id FROM sales_order_lines WHERE tenant_id=$1 AND sales_order_id=$2 AND quote_line_id=$3',
        [fixture.companyId, orderId, quoteLineId],
      );
      expect(line.rows).toHaveLength(1);
      orderLineId = asText(line.rows[0]?.id, 'T4 credit sale order line');
    } finally {
      await orderOracle.close();
    }

    const component = await api(master, 'POST', '/manufacturing-items', {
      sku: `T4-CREDIT-RM-${suffix}`,
      name: 'T4 赊销样品合成原料',
      itemType: 'RAW_MATERIAL',
      baseUnitCode: 'EA',
      specification: { fixture: 't4-independent-credit-sale' },
      effectiveAt: '2026-01-01T00:00:00Z',
      publish: true,
    });
    const componentVersionId = idOf(component.body, 'T4 component version');
    const bom = await api(master, 'POST', '/manufacturing-boms', {
      code: `T4-CREDIT-BOM-${suffix}`,
      name: 'T4 独立赊销样品BOM',
      productItemId: itemId,
      productItemVersionId: itemVersionId,
      outputQuantity: '1',
      effectiveAt: '2026-01-01T00:00:00Z',
      lines: [
        {
          componentItemVersionId: componentVersionId,
          quantity: '1',
          scrapBasisPoints: 0,
          substitutes: [],
        },
      ],
      publish: true,
    });
    expect(bom.body).toBeTruthy();
    const routing = await api(master, 'POST', '/manufacturing-routings', {
      code: `T4-CREDIT-ROUTE-${suffix}`,
      name: 'T4 独立赊销样品工艺路线',
      productItemId: itemId,
      productItemVersionId: itemVersionId,
      effectiveAt: '2026-01-01T00:00:00Z',
      operations: [
        {
          sequence: 10,
          operationCode: 'MAKE',
          name: 'Manufacture T4 credit sample',
          workCenterCode: `T4-WC-${viewportToken}`,
          setupMinutes: '1',
          runMinutesPerUnit: '1',
          instructions: {},
        },
      ],
      publish: true,
    });
    const routingVersionId = idOf(routing.body, 'T4 routing version');
    await api(planner, 'POST', '/mrp-policies', {
      itemVersionId,
      safetyStock: '0',
      minimumOrderQuantity: '0',
      orderMultiple: '1',
      leadTimeDays: 0,
      freezeWindowDays: 0,
      makeOrBuy: 'MAKE',
      effectiveAt: '2026-01-01T00:00:00Z',
    });
    const mrpRun = await api(planner, 'POST', '/mrp-runs', {
      runNumber: `T4-CREDIT-MRP-${suffix}`,
      asOf: new Date().toISOString(),
      horizonEnd: '2099-06-30',
    });
    const mrpRunId = idOf(mrpRun.body, 'T4 MRP run');
    const proposals = await api(
      planner,
      'GET',
      `/mrp-proposals?runId=${encodeURIComponent(mrpRunId)}&type=PRODUCTION`,
    );
    const proposal = array(proposals.body.items).find(
      (row) => (row.itemVersionId ?? row.item_version_id) === itemVersionId,
    );
    expect(proposal, 'T4 credit order must produce its own MRP production proposal').toBeTruthy();
    const proposalId = idOf(proposal ?? {}, 'T4 production proposal');
    const approver = 'KT_MRP_APPROVER';
    await api(approver, 'POST', `/mrp-proposals/${proposalId}/approve`, {
      reason: 'Approve T4 independent credit source production proposal',
      evidence: { source: 'T4 credit-sale fixture' },
    });
    await api(approver, 'POST', `/mrp-proposals/${proposalId}/release`, {
      reason: 'Release T4 independent credit source production proposal',
      evidence: { source: 'T4 credit-sale fixture' },
    });
    const productionOrderNumber = `WO-T4-CREDIT-${suffix}`;
    const proposalStartValue = proposal?.startAt ?? proposal?.start_at;
    const proposalDueValue = proposal?.dueAt ?? proposal?.due_at;
    const proposalStart =
      typeof proposalStartValue === 'string'
        ? proposalStartValue
        : new Date().toISOString().slice(0, 10);
    const proposalDue = typeof proposalDueValue === 'string' ? proposalDueValue : '2099-06-30';
    const productionOrder = await api('KT_PRODUCTION_PLANNER', 'POST', '/production-orders', {
      orderNumber: productionOrderNumber,
      itemVersionId,
      routingVersionId,
      mrpProposalId: proposalId,
      plannedQuantity: '10',
      plannedStartAt: proposalStart,
      plannedDueAt: proposalDue,
      sourceReference: orderNumber,
    });
    const productionOrderId = idOf(productionOrder.body, 'T4 production order');
    const productionDetail = await api(
      'KT_PRODUCTION_PLANNER',
      'GET',
      `/production-orders/${productionOrderId}`,
    );
    await api('KT_PRODUCTION_PLANNER', 'PUT', `/production-orders/${productionOrderId}/state`, {
      action: 'release',
      reason: 'Release T4 credit sample for production',
      evidence: {},
      idempotencyKey: `T4-RELEASE-${suffix}`,
    });
    await api('KT_SHOPFLOOR_OPERATOR', 'PUT', `/production-orders/${productionOrderId}/state`, {
      action: 'start',
      reason: 'Start T4 credit sample production',
      evidence: {},
      idempotencyKey: `T4-START-${suffix}`,
    });
    const operation =
      array(productionDetail.body.operations).find(
        (row) => (row.operationCode ?? row.operation_code) === 'MAKE',
      ) ?? array(productionDetail.body.operations)[0];
    const operationId = asText(operation?.id, 'T4 production operation');
    const report = await api(
      'KT_SHOPFLOOR_OPERATOR',
      'POST',
      `/production-orders/${productionOrderId}/operation-reports`,
      {
        operationId,
        goodQuantity: '10',
        scrapQuantity: '0',
        laborMinutes: '11',
        machineMinutes: '11',
        startedAt: `${proposalDue}T08:00:00Z`,
        completedAt: `${proposalDue}T09:00:00Z`,
        notes: 'T4 independent credit-sale source production report',
        idempotencyKey: `T4-REPORT-${suffix}`,
      },
    );
    const operationReportId = idOf(report.body, 'T4 completed operation report');
    const location = await api('KT_INVENTORY_CONTROLLER', 'POST', '/inventory-locations', {
      code: `T4-CREDIT-LOC-${suffix}`,
      name: 'T4 credit sale sample warehouse',
      locationType: 'STORAGE',
    });
    const locationId = idOf(location.body, 'T4 finished roll location');
    const rolls: Json[] = [];
    for (const [rollSuffix, quantity] of [
      ['A', '7'],
      ['B', '3'],
    ] as const) {
      const output = await api(
        'KT_SHOPFLOOR_OPERATOR',
        'POST',
        `/production-orders/${productionOrderId}/finished-rolls`,
        {
          operationReportId,
          itemVersionId,
          rollNumber: `T4-CREDIT-${suffix}-${rollSuffix}`,
          lotNumber: `T4-CREDIT-LOT-${suffix}-${rollSuffix}`,
          salesOrderLineId: orderLineId,
          locationId,
          quantity,
          manufacturedAt: proposalDue,
        },
      );
      rolls.push(output.body);
    }
    await api('KT_PRODUCTION_SUPERVISOR', 'PUT', `/production-orders/${productionOrderId}/state`, {
      action: 'complete',
      reason: 'Complete T4 credit source production',
      evidence: {},
      idempotencyKey: `T4-COMPLETE-${suffix}`,
    });

    const qualityPlan = await api('KT_QUALITY_PLAN_ENGINEER', 'POST', '/quality-plans', {
      code: `T4-CREDIT-QA-${suffix}`,
      name: 'T4 credit sample final inspection',
      itemVersionId,
      inspectionStage: 'FINAL',
      samplingMethod: '100_PERCENT',
      acceptanceRule: { minimumPassCount: 1 },
      effectiveAt: '2026-01-01T00:00:00Z',
      characteristics: [
        {
          code: 'ROLL-IDENTITY',
          name: 'Roll identity present',
          dataType: 'BOOLEAN',
          required: true,
          instructions: 'Verify the physical roll label.',
        },
      ],
      publish: true,
    });
    const qualityPlanVersionId = idOf(qualityPlan.body, 'T4 quality plan version');
    const qualityOracleUrl = process.env.E2E_LOCAL_DATABASE_URL;
    if (!qualityOracleUrl)
      throw new Error('E2E_LOCAL_DATABASE_URL is required for T4 quality-plan verification');
    const qualityOracle: Oracle = await openJourneyOracleDatabase(qualityOracleUrl, journey);
    let characteristicId: string;
    try {
      const characteristic = await qualityOracle.query<{ id: string }>(
        'SELECT id FROM quality_plan_characteristics WHERE tenant_id=$1 AND inspection_plan_version_id=$2 ORDER BY sequence LIMIT 1',
        [fixture.companyId, qualityPlanVersionId],
      );
      expect(characteristic.rows).toHaveLength(1);
      characteristicId = asText(characteristic.rows[0]?.id, 'T4 quality characteristic');
    } finally {
      await qualityOracle.close();
    }
    for (const [index, roll] of rolls.entries()) {
      const rollId = idOf(roll, `T4 finished roll ${String(index + 1)}`);
      const lotId = asText(roll.lotId ?? roll.lot_id, `T4 finished lot ${String(index + 1)}`);
      const inspection = await api('KT_QUALITY_INSPECTOR', 'POST', '/quality-inspections', {
        inspectionNumber: `T4-CREDIT-QI-${suffix}-${String(index + 1)}`,
        planVersionId: qualityPlanVersionId,
        lotId,
        sourceType: 'PRODUCTION_ROLL',
        sourceId: rollId,
        sampleSize: '1',
      });
      const inspectionId = idOf(inspection.body, 'T4 quality inspection');
      await api('KT_QUALITY_INSPECTOR', 'POST', `/quality-inspections/${inspectionId}/sample`, {
        reason: 'Sample T4 credit source physical roll label',
        evidence: {},
        idempotencyKey: `T4-QSAMPLE-${suffix}-${String(index + 1)}`,
      });
      await api('KT_QUALITY_INSPECTOR', 'POST', `/quality-inspections/${inspectionId}/results`, {
        characteristicId,
        measuredBoolean: true,
        passed: true,
        notes: 'T4 synthetic roll label verified',
        occurredAt: `${proposalDue}T10:00:00Z`,
        idempotencyKey: `T4-QRESULT-${suffix}-${String(index + 1)}`,
      });
      await api('KT_QUALITY_INSPECTOR', 'POST', `/quality-inspections/${inspectionId}/complete`, {
        reason: 'Complete T4 credit source final inspection',
        evidence: {},
        idempotencyKey: `T4-QCOMPLETE-${suffix}-${String(index + 1)}`,
      });
      await api('KT_QUALITY_MANAGER', 'POST', `/quality-inspections/${inspectionId}/release`, {
        reason: 'Release conforming T4 credit source lot',
        evidence: {},
        idempotencyKey: `T4-QRELEASE-${suffix}-${String(index + 1)}`,
      });
    }

    const policies = await api(
      'KT_MANUFACTURING_COST_ACCOUNTANT',
      'GET',
      '/production-cost-policies',
    );
    const existingPolicies = array(policies.body.items ?? policies.body);
    const nextCostVersion =
      Math.max(0, ...existingPolicies.map((row) => Number(row.version ?? 0))) + 1;
    const costPolicy = await api(
      'KT_MANUFACTURING_COST_ACCOUNTANT',
      'POST',
      '/production-cost-policies',
      {
        version: nextCostVersion,
        currency: 'CNY',
        laborRatePerHour: '60',
        machineRatePerHour: '30',
        overheadRatePerMachineHour: '10',
        effectiveFrom: new Date().toISOString().slice(0, 10),
        sourceReference: `T4-CREDIT-COST-${suffix}`,
        materialRates: [
          {
            itemVersionId: componentVersionId,
            unitCost: '5',
            sourceReference: `T4-CREDIT-COST-${suffix}`,
          },
        ],
      },
    );
    const costPolicyId = idOf(costPolicy.body, 'T4 manufacturing cost policy');
    const costRun = await api('KT_MANUFACTURING_COST_ACCOUNTANT', 'POST', '/production-cost-runs', {
      productionOrderId,
      policyId: costPolicyId,
      runNumber: `T4-CREDIT-COST-${suffix}`,
      idempotencyKey: `T4-CREDIT-COST-CALC-${suffix}`,
    });
    const costRunId = idOf(costRun.body, 'T4 manufacturing cost calculation');
    await api(
      'KT_MANUFACTURING_COST_APPROVER',
      'POST',
      `/production-cost-runs/${costRunId}/approve`,
      {
        reason: 'Approve T4 independent credit source completed cost',
        evidence: { source: 'T4 credit-sale fixture', calculated: true },
        idempotencyKey: `T4-CREDIT-COST-APPROVE-${suffix}`,
      },
    );

    const source = await findLogisticsSourceByWorkOrder(journey, productionOrderNumber);
    expect(source.tenantId).toBe(fixture.companyId);
    expect(source.salesOrderId).toBe(orderId);
    expect(source.salesOrderLineId).toBe(orderLineId);
    expect(source.productionRollId).toBe(idOf(rolls[0] ?? {}, 'T4 allocated finished roll'));
    const connection = process.env.E2E_LOCAL_DATABASE_URL;
    if (!connection)
      throw new Error('E2E_LOCAL_DATABASE_URL is required for T4 credit source verification');
    const database: Oracle = await openJourneyOracleDatabase(connection, journey);
    try {
      const gateResult = await database.query<{
        gate: unknown;
        credit_status: string;
        signature_id: string;
        invoice_count: number;
        paid_amount: string;
        allocated_quantity: string;
        order_state: string;
        cost_approvals: number;
        released_quality_lots: number;
      }>(
        `SELECT shipment_payment_gate(o.tenant_id,o.id,'ORDER_RELEASE') gate,
                cd.effective_status credit_status,se.id signature_id,
                (SELECT count(*)::int FROM ar_documents d WHERE d.tenant_id=o.tenant_id AND d.sales_order_id=o.id AND d.document_type='INVOICE') invoice_count,
                coalesce((shipment_payment_gate(o.tenant_id,o.id,'ORDER_RELEASE')->>'paidAmount')::numeric,0)::text paid_amount,
                (SELECT coalesce(sum(a.allocated_quantity),0)::text FROM production_roll_line_allocations a WHERE a.tenant_id=o.tenant_id AND a.sales_order_line_id=$3) allocated_quantity,
                ps.state order_state,
                (SELECT count(*)::int FROM production_cost_runs cr JOIN production_cost_run_effective_states cs ON cs.tenant_id=cr.tenant_id AND cs.cost_run_id=cr.id WHERE cr.tenant_id=o.tenant_id AND cr.production_order_id=po.id AND cs.state='APPROVED') cost_approvals,
                (SELECT count(DISTINCT q.lot_id)::int FROM inventory_lot_effective_quality q JOIN production_rolls r ON r.tenant_id=q.tenant_id AND r.lot_id=q.lot_id JOIN production_roll_line_allocations a ON a.tenant_id=r.tenant_id AND a.production_roll_id=r.id WHERE q.tenant_id=o.tenant_id AND a.sales_order_line_id=$3 AND q.quality_status='RELEASED') released_quality_lots
           FROM sales_orders o JOIN effective_credit_decisions cd ON cd.tenant_id=o.tenant_id AND cd.id=o.credit_decision_id
           JOIN contract_signature_evidence se ON se.tenant_id=o.tenant_id AND se.id=o.signature_evidence_id
           JOIN production_orders po ON po.tenant_id=o.tenant_id AND po.id=$4
           JOIN production_order_effective_states ps ON ps.tenant_id=po.tenant_id AND ps.production_order_id=po.id
          WHERE o.tenant_id=$1 AND o.id=$2`,
        [fixture.companyId, orderId, orderLineId, productionOrderId],
      );
      expect(gateResult.rows).toHaveLength(1);
      const row = gateResult.rows[0];
      const gate = object(row?.gate);
      expect(row?.credit_status).toBe('APPROVED');
      expect(row?.signature_id).toBe(signatureEvidenceId);
      expect(row?.invoice_count).toBe(0);
      expect(row?.paid_amount).toBe('0.000000');
      expect(row?.allocated_quantity).toBe('10.000000');
      expect(row?.order_state).toBe('COMPLETED');
      expect(row?.cost_approvals).toBe(1);
      expect(row?.released_quality_lots).toBe(2);
      expect(gate.eligible).toBe(true);
      expect(Number(gate.requiredAmount)).toBe(0);
      expect(Number(gate.paidAmount)).toBe(0);
      return {
        source,
        orderNumber,
        setupAssertions: [
          assertion('credit_decision_approved', 'APPROVED', row?.credit_status ?? ''),
          assertion('signed_contract_evidence', signatureEvidenceId, row?.signature_id ?? ''),
          assertion('credit_order_uninvoiced', 0, row?.invoice_count ?? -1),
          assertion('credit_order_prepayment', '0.000000', row?.paid_amount ?? ''),
          assertion('credit_release_gate_eligible', true, gate.eligible === true),
          assertion('credit_release_gate_required_amount', '0.000000', String(gate.requiredAmount)),
          assertion(
            'credit_order_allocated_finished_quantity',
            '10.000000',
            row?.allocated_quantity ?? '',
          ),
          assertion('credit_work_order_completed', 'COMPLETED', row?.order_state ?? ''),
          assertion('credit_cost_approved', 1, row?.cost_approvals ?? 0),
          assertion('credit_quality_released_rolls', 2, row?.released_quality_lots ?? 0),
        ],
      };
    } finally {
      await database.close();
    }
  } finally {
    await closeActors();
  }
}
