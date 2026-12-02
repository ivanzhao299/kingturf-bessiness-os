import { randomUUID } from 'node:crypto';
import type { Database } from '@kingturf/database';
import type { JsonObject } from '@kingturf/types';
import { PostgresManufacturingRepository } from '../../src/manufacturing-repositories.js';
import { PostgresMrpRepository } from '../../src/mrp-repositories.js';
import { PostgresProductionCostRepository } from '../../src/production-cost-repositories.js';
import { PostgresProductionRepository } from '../../src/production-repositories.js';
import { PostgresProcurementRepository } from '../../src/procurement-repositories.js';
import { PostgresQualityRepository } from '../../src/quality-repositories.js';
import type { ShipmentReadContext } from '../../src/shipment-read-repositories.js';

type ShipmentProductionSourceInput = Readonly<{
  orderId: string;
  orderLineId: string;
  itemVersionId: string;
  requiredAt: string;
  costApprover: ShipmentReadContext;
}>;

type ShipmentProductionSource = Readonly<{
  productionOrderId: string;
  productionProposalId: string;
  bomVersionId: string;
  routingVersionId: string;
  materialItemVersionId: string;
  operationReportId: string;
  locationId: string;
  rolls: readonly Readonly<{ id: string; lotId: string; quantity: string }>[];
}>;

const identifier = (value: JsonObject, key = 'id'): string => {
  const result = value[key];
  if (typeof result !== 'string') throw new Error(`Shipment source fixture is missing ${key}`);
  return result;
};

const key = (label: string): string => `SHIP-SOURCE-${label}-${randomUUID()}`;

/** Build the complete MRP → production → quality/cost → inventory source using domain repositories. */
export async function createShipmentProductionSource(
  db: Database,
  context: ShipmentReadContext,
  input: ShipmentProductionSourceInput,
): Promise<ShipmentProductionSource> {
  const tenantId = context.actor.companyId;
  const manufacturing = new PostgresManufacturingRepository(db);
  const mrp = new PostgresMrpRepository(db);
  const production = new PostgresProductionRepository(db);
  const quality = new PostgresQualityRepository(db);
  const costs = new PostgresProductionCostRepository(db);
  const procurement = new PostgresProcurementRepository(db);
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
  const effectiveAt = '2026-01-01T00:00:00Z';

  const component = await manufacturing.createItem(
    {
      sku: `SHIP-RM-${suffix}`,
      name: 'Shipment source synthetic component',
      itemType: 'RAW_MATERIAL',
      baseUnitCode: 'EA',
      specification: { fixture: 'shipment-capacity' },
      effectiveAt,
      publish: true,
    },
    context,
    randomUUID(),
  );
  const materialItemVersionId = identifier(component);
  const item = (
    await db.query<{ item_id: string }>(
      'SELECT item_id FROM manufacturing_item_versions WHERE tenant_id=$1 AND id=$2',
      [tenantId, input.itemVersionId],
    )
  ).rows[0];
  if (!item) throw new Error('Shipment product item version is not in the fixture tenant');

  const bom = await manufacturing.createBom(
    {
      code: `SHIP-BOM-${suffix}`,
      name: 'Shipment source BOM',
      productItemId: item.item_id,
      productItemVersionId: input.itemVersionId,
      outputQuantity: '1',
      effectiveAt,
      lines: [
        {
          componentItemVersionId: materialItemVersionId,
          quantity: '1',
          scrapBasisPoints: 0,
          substitutes: [],
        },
      ],
      publish: true,
    },
    context,
    randomUUID(),
  );
  const bomVersionId = identifier(bom);
  const routing = await manufacturing.createRouting(
    {
      code: `SHIP-ROUTE-${suffix}`,
      name: 'Shipment source routing',
      productItemId: item.item_id,
      productItemVersionId: input.itemVersionId,
      effectiveAt,
      operations: [
        {
          sequence: 10,
          operationCode: 'MAKE',
          name: 'Manufacture shipment source',
          workCenterCode: 'SHIP-WC',
          setupMinutes: '1',
          runMinutesPerUnit: '1',
          instructions: {},
        },
      ],
      publish: true,
    },
    context,
    randomUUID(),
  );
  const routingVersionId = identifier(routing);
  await mrp.createPolicy(
    {
      itemVersionId: input.itemVersionId,
      safetyStock: '0',
      minimumOrderQuantity: '0',
      orderMultiple: '1',
      leadTimeDays: 0,
      freezeWindowDays: 0,
      makeOrBuy: 'MAKE',
      effectiveAt,
    },
    context,
    randomUUID(),
  );

  const demand = await db.query<{ id: string; quantity: string }>(
    `SELECT id,quantity::text FROM mrp_demand_signals
      WHERE tenant_id=$1 AND source_type='SALES_ORDER' AND source_id=$2 AND item_version_id=$3
      ORDER BY created_at DESC LIMIT 1`,
    [tenantId, input.orderId, input.itemVersionId],
  );
  if (!demand.rows[0])
    throw new Error('Released shipment sales order did not create its MRP demand signal');
  expectEqual(
    demand.rows[0].quantity,
    '10.000000',
    'MRP demand must equal the ten-unit sales line',
  );
  const computed = await mrp.run(
    {
      runNumber: `SHIP-MRP-${suffix}`,
      asOf: '2026-12-02',
      horizonEnd: input.requiredAt,
    },
    context,
    randomUUID(),
  );
  const productionProposal = (
    await db.query<{ id: string; quantity: string; start_at: string; due_at: string }>(
      `SELECT id,quantity::text,start_at::text,due_at::text FROM mrp_proposals
        WHERE tenant_id=$1 AND mrp_run_id=$2 AND item_version_id=$3 AND proposal_type='PRODUCTION'
        ORDER BY id LIMIT 1`,
      [tenantId, identifier(computed), input.itemVersionId],
    )
  ).rows[0];
  if (!productionProposal) throw new Error('MRP did not propose the released product order');
  expectEqual(productionProposal.quantity, '10.000000', 'MRP proposal must plan all ten units');
  const proposalId = productionProposal.id;
  await mrp.transitionProposal(
    proposalId,
    'APPROVED',
    { reason: 'Approve independent shipment capacity sample', evidence: {} },
    context,
    randomUUID(),
  );
  await mrp.transitionProposal(
    proposalId,
    'RELEASED',
    { reason: 'Release independent shipment capacity sample', evidence: {} },
    context,
    randomUUID(),
  );
  const order = await production.create(
    {
      orderNumber: `SHIP-WO-${suffix}`,
      itemVersionId: input.itemVersionId,
      routingVersionId,
      mrpProposalId: proposalId,
      plannedQuantity: '10',
      plannedStartAt: productionProposal.start_at,
      plannedDueAt: productionProposal.due_at,
      sourceReference: input.orderId,
    },
    context,
    randomUUID(),
  );
  const productionOrderId = identifier(order);
  await production.transition(
    productionOrderId,
    'RELEASED',
    {
      reason: 'Release MRP-linked shipment source order',
      evidence: {},
      idempotencyKey: key('WO-RELEASE'),
    },
    context,
    randomUUID(),
  );
  await production.transition(
    productionOrderId,
    'IN_PROGRESS',
    {
      reason: 'Start shipment source manufacturing',
      evidence: {},
      idempotencyKey: key('WO-START'),
    },
    context,
    randomUUID(),
  );
  const operation = (
    await db.query<{ id: string }>(
      'SELECT id FROM production_order_operations WHERE tenant_id=$1 AND production_order_id=$2 ORDER BY sequence LIMIT 1',
      [tenantId, productionOrderId],
    )
  ).rows[0];
  if (!operation) throw new Error('Released shipment production order has no operation');
  const report = await production.reportOperation(
    productionOrderId,
    {
      operationId: operation.id,
      goodQuantity: '10',
      scrapQuantity: '0',
      laborMinutes: '11',
      machineMinutes: '11',
      startedAt: `${input.requiredAt}T08:00:00Z`,
      completedAt: `${input.requiredAt}T09:00:00Z`,
      notes: 'Completed ten-unit independent shipment production sample',
      idempotencyKey: key('OP-REPORT'),
    },
    context,
    randomUUID(),
  );
  const location = await procurement.createLocation(
    { code: `SHIP-LOC-${suffix}`, name: 'Shipment source warehouse', locationType: 'STORAGE' },
    context,
    randomUUID(),
  );
  const locationId = identifier(location);
  const rolls = [];
  for (const [rollSuffix, quantity] of [
    ['A', '7'],
    ['B', '3'],
  ] as const) {
    const output = await production.createOutput(
      productionOrderId,
      {
        operationReportId: identifier(report),
        itemVersionId: input.itemVersionId,
        rollNumber: `SHIP-ROLL-${suffix}-${rollSuffix}`,
        lotNumber: `SHIP-LOT-${suffix}-${rollSuffix}`,
        salesOrderLineId: input.orderLineId,
        locationId,
        quantity,
        manufacturedAt: input.requiredAt,
      },
      context,
      randomUUID(),
    );
    rolls.push({ id: identifier(output), lotId: identifier(output, 'lotId'), quantity });
  }
  await production.transition(
    productionOrderId,
    'COMPLETED',
    {
      reason: 'Complete ten units as two physical rolls',
      evidence: {},
      idempotencyKey: key('WO-COMPLETE'),
    },
    context,
    randomUUID(),
  );

  const qualityPlan = await quality.createPlan(
    {
      code: `SHIP-QA-${suffix}`,
      name: 'Shipment source final inspection',
      itemVersionId: input.itemVersionId,
      inspectionStage: 'FINAL',
      samplingMethod: '100_PERCENT',
      acceptanceRule: { minimumPassCount: 1 },
      effectiveAt,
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
    },
    context,
    randomUUID(),
  );
  const qualityPlanVersionId = identifier(qualityPlan);
  const characteristic = (
    await db.query<{ id: string }>(
      'SELECT id FROM quality_plan_characteristics WHERE tenant_id=$1 AND inspection_plan_version_id=$2 ORDER BY sequence LIMIT 1',
      [tenantId, qualityPlanVersionId],
    )
  ).rows[0];
  if (!characteristic) throw new Error('Published shipment quality plan has no characteristic');
  for (const roll of rolls) {
    const inspection = await quality.openInspection(
      {
        inspectionNumber: `SHIP-QI-${suffix}-${roll.id.slice(0, 8)}`,
        planVersionId: qualityPlanVersionId,
        lotId: roll.lotId,
        sourceType: 'PRODUCTION_ROLL',
        sourceId: roll.id,
        sampleSize: '1',
      },
      context,
      randomUUID(),
    );
    const inspectionId = identifier(inspection);
    await quality.transitionInspection(
      inspectionId,
      'SAMPLED',
      { reason: 'Sample physical roll label', evidence: {}, idempotencyKey: key('QA-SAMPLED') },
      context,
      randomUUID(),
    );
    await quality.recordResult(
      inspectionId,
      {
        characteristicId: characteristic.id,
        measuredBoolean: true,
        passed: true,
        notes: 'Physical roll label verified',
        occurredAt: `${input.requiredAt}T10:00:00Z`,
        idempotencyKey: key('QA-RESULT'),
      },
      context,
      randomUUID(),
    );
    await quality.transitionInspection(
      inspectionId,
      'COMPLETED',
      {
        reason: 'Complete final roll inspection',
        evidence: {},
        idempotencyKey: key('QA-COMPLETE'),
      },
      context,
      randomUUID(),
    );
    await quality.dispose(
      inspectionId,
      'RELEASED',
      {
        reason: 'Release conforming shipment source roll',
        evidence: {},
        idempotencyKey: key('QA-RELEASE'),
      },
      context,
      randomUUID(),
    );
  }

  const costPolicy = await costs.createPolicy(
    {
      version: 1,
      currency: 'CNY',
      laborRatePerHour: '60',
      machineRatePerHour: '30',
      overheadRatePerMachineHour: '10',
      effectiveFrom: '2026-01-01',
      sourceReference: 'shipment-capacity-fixture',
      materialRates: [
        {
          itemVersionId: materialItemVersionId,
          unitCost: '5',
          sourceReference: 'shipment-capacity-fixture',
        },
      ],
    },
    context,
    randomUUID(),
  );
  const costRun = await costs.calculate(
    {
      productionOrderId,
      policyId: identifier(costPolicy),
      runNumber: `SHIP-COST-${suffix}`,
      idempotencyKey: key('COST-CALCULATE'),
    },
    context,
    randomUUID(),
  );
  const costRunId = costRun.id;
  await costs.decide(
    costRunId,
    'APPROVED',
    {
      reason: 'Approve independent shipment sample cost',
      evidence: { runId: costRunId, calculated: true },
      idempotencyKey: key('COST-APPROVE'),
    },
    input.costApprover,
    randomUUID(),
  );

  const persisted = await db.query<{
    source_line_quantity: string;
    source_roll_quantities: string[];
    quality_released_lots: number;
    approved_cost_runs: number;
  }>(
    `SELECT l.base_quantity::text AS source_line_quantity,
       (SELECT array_agg(r.quantity::text ORDER BY r.quantity)
          FROM production_roll_line_allocations a JOIN production_rolls r
            ON r.tenant_id=a.tenant_id AND r.id=a.production_roll_id
         WHERE a.tenant_id=l.tenant_id AND a.sales_order_line_id=l.id) AS source_roll_quantities,
       (SELECT count(*)::int FROM inventory_lot_effective_quality q
         WHERE q.tenant_id=l.tenant_id AND q.lot_id=ANY($3::uuid[]) AND q.quality_status='RELEASED') AS quality_released_lots,
       (SELECT count(*)::int FROM production_cost_runs c JOIN production_cost_run_effective_states s
          ON s.tenant_id=c.tenant_id AND s.cost_run_id=c.id
         WHERE c.tenant_id=l.tenant_id AND c.production_order_id=$2 AND s.state='APPROVED') AS approved_cost_runs
      FROM sales_order_lines l WHERE l.tenant_id=$1 AND l.id=$4`,
    [tenantId, productionOrderId, rolls.map((roll) => roll.lotId), input.orderLineId],
  );
  const evidence = persisted.rows[0];
  if (
    evidence?.source_line_quantity !== '10.000000' ||
    evidence.source_roll_quantities.join(',') !== '3.000000,7.000000' ||
    evidence.quality_released_lots !== 2 ||
    evidence.approved_cost_runs !== 1
  )
    throw new Error('Shipment source production/quality/cost business evidence did not reconcile');

  return {
    productionOrderId,
    productionProposalId: proposalId,
    bomVersionId,
    routingVersionId,
    materialItemVersionId,
    operationReportId: identifier(report),
    locationId,
    rolls,
  };
}

function expectEqual(actual: string, expected: string, message: string): void {
  if (actual !== expected) throw new Error(`${message}; received ${actual}`);
}
