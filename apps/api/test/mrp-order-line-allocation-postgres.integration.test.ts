import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PostgresManufacturingRepository } from '../src/manufacturing-repositories.js';
import { PostgresMrpRepository } from '../src/mrp-repositories.js';
import { PostgresProductionRepository } from '../src/production-repositories.js';
import { PostgresProcurementRepository } from '../src/procurement-repositories.js';
import { PostgresQuoteToCashRepository } from '../src/qtc-repositories.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';

const uuid = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/iu.test(value))
    throw new Error(`${label} must be a UUID`);
  return value;
};

const migrationDirectory = new URL('../../../packages/database/migrations', import.meta.url)
  .pathname;

describe('2A sales-order line demand and MRP-to-production allocations (real PostgreSQL)', () => {
  let fixture: Awaited<ReturnType<typeof ownedCommercialGraph>> | undefined;
  const state = () => {
    if (!fixture) throw new Error('Owned commercial fixture missing');
    return fixture;
  };
  beforeEach(async () => {
    fixture = await ownedCommercialGraph({ migrationDirectory, stopAfterSignature: true });
  }, 60000);
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it('releases source lines, snapshots provenance, and serializes multiple work orders against one proposal', async () => {
    const { db, context, graph } = state();
    const manufacturing = new PostgresManufacturingRepository(db);
    const item = await manufacturing.createItem(
      {
        sku: '2A-FG',
        name: '2A 成品',
        itemType: 'FINISHED_GOOD',
        baseUnitCode: 'EA',
        specification: {},
        effectiveAt: '2026-01-01T00:00:00Z',
        publish: true,
      },
      context,
      randomUUID(),
    );
    const component = await manufacturing.createItem(
      {
        sku: '2A-RM',
        name: '2A 原料',
        itemType: 'RAW_MATERIAL',
        baseUnitCode: 'KG',
        specification: {},
        effectiveAt: '2026-01-01T00:00:00Z',
        publish: true,
      },
      context,
      randomUUID(),
    );
    await manufacturing.createBom(
      {
        code: '2A-BOM',
        name: '2A 成品 BOM',
        productItemId: uuid(item.itemId, 'finished-good item'),
        productItemVersionId: uuid(item.id, 'finished-good version'),
        outputQuantity: '1',
        effectiveAt: '2026-01-01T00:00:00Z',
        publish: true,
        lines: [
          {
            componentItemVersionId: uuid(component.id, 'raw-material version'),
            quantity: '1',
            scrapBasisPoints: 0,
            substitutes: [],
          },
        ],
      },
      context,
      randomUUID(),
    );
    const quoteLine = (
      await db.query<{ id: string; quantity: string; unit_code: string; unit_price: string }>(
        'SELECT id,quantity::text,unit_code,unit_price::text FROM quote_lines WHERE tenant_id=$1 AND quote_revision_id=$2 ORDER BY line_number LIMIT 1',
        [context.actor.companyId, graph.quoteRevisionId],
      )
    ).rows[0];
    if (!quoteLine) throw new Error('Synthetic quote line missing');
    const salesOrders = new PostgresQuoteToCashRepository(db);
    for (const suffix of ['A', 'B']) {
      await salesOrders.createOrder(
        {
          customerId: graph.customerId,
          opportunityId: graph.opportunityId,
          orderNumber: `2A-SO-${suffix}`,
          quoteRevisionId: graph.quoteRevisionId,
          quoteSnapshotId: graph.quoteSnapshotId,
          creditDecisionId: graph.creditDecisionId,
          contractRevisionId: graph.contractRevisionId,
          signatureEvidenceId: graph.signatureEvidenceId,
          currency: 'CNY',
          total: '950000',
          lines: [
            {
              description: `2A product ${suffix}`,
              quantity: quoteLine.quantity,
              unitPrice: quoteLine.unit_price,
              total: '950000',
              quoteLineId: quoteLine.id,
              lineKind: 'PRODUCT',
              itemVersionId: uuid(item.id, 'finished-good version'),
              salesUnitCode: quoteLine.unit_code,
              baseUnitCode: 'EA',
              conversionFactor: '1',
              baseQuantity: quoteLine.quantity,
              requiredAt: '2026-12-10',
            },
          ],
        },
        `2A-SALES-ORDER-${suffix}`,
        context,
        randomUUID(),
      );
    }
    const demandRows = await db.query<{
      id: string;
      quantity: string;
      sales_order_line_id: string;
      base_quantity: string;
      base_unit_code: string;
    }>(
      `SELECT d.id,d.quantity::text,a.sales_order_line_id,a.base_quantity::text,a.base_unit_code
       FROM mrp_demand_signals d JOIN mrp_demand_line_allocations a ON a.demand_signal_id=d.id AND a.tenant_id=d.tenant_id
       WHERE d.tenant_id=$1 AND d.source_type='SALES_ORDER' AND d.source_id IN(SELECT id FROM sales_orders WHERE order_number LIKE '2A-SO-%')
       ORDER BY d.source_id`,
      [context.actor.companyId],
    );
    expect(demandRows.rows).toHaveLength(2);
    expect(
      demandRows.rows.map((row) => [row.quantity, row.base_quantity, row.base_unit_code]),
    ).toEqual([
      ['1.000000', '1.000000', 'EA'],
      ['1.000000', '1.000000', 'EA'],
    ]);

    const mrp = new PostgresMrpRepository(db);
    await mrp.createPolicy(
      {
        itemVersionId: uuid(component.id, 'raw-material version'),
        safetyStock: '0',
        minimumOrderQuantity: '0',
        orderMultiple: '1',
        leadTimeDays: 14,
        freezeWindowDays: 0,
        makeOrBuy: 'BUY',
        effectiveAt: '2026-01-01T00:00:00Z',
      },
      context,
      randomUUID(),
    );
    const run = await mrp.run(
      { runNumber: '2A-MRP-RUN', asOf: '2026-11-01T00:00:00Z', horizonEnd: '2026-12-31' },
      context,
      randomUUID(),
    );
    const runId = uuid(run.id, 'MRP run');
    const sourceSnapshot = await db.query<{ quantity: string; allocations: string }>(
      `SELECT d.quantity::text,coalesce(sum(a.base_quantity),0)::text allocations
       FROM mrp_demand_snapshots d LEFT JOIN mrp_demand_snapshot_line_allocations a ON a.demand_snapshot_id=d.id AND a.tenant_id=d.tenant_id
       WHERE d.tenant_id=$1 AND d.mrp_run_id=$2 GROUP BY d.id`,
      [context.actor.companyId, runId],
    );
    expect(sourceSnapshot.rows).toHaveLength(2);
    expect(sourceSnapshot.rows.every((row) => row.quantity === row.allocations)).toBe(true);
    const proposal = (
      await db.query<{ id: string; quantity: string }>(
        "SELECT id,quantity::text FROM mrp_proposals WHERE tenant_id=$1 AND mrp_run_id=$2 AND proposal_type='PRODUCTION'",
        [context.actor.companyId, runId],
      )
    ).rows[0];
    if (!proposal) throw new Error('MRP production proposal missing');
    expect(proposal.quantity).toBe('2.000000');
    const proposalLines = await db.query<{ n: number; quantity: string }>(
      'SELECT count(*)::int n,sum(allocated_quantity)::text quantity FROM mrp_proposal_line_allocations WHERE tenant_id=$1 AND proposal_id=$2',
      [context.actor.companyId, proposal.id],
    );
    expect(proposalLines.rows).toEqual([{ n: 2, quantity: '2.000000' }]);
    await mrp.transitionProposal(
      proposal.id,
      'APPROVED',
      { reason: '2A approval', evidence: {} },
      context,
      randomUUID(),
    );
    await mrp.transitionProposal(
      proposal.id,
      'RELEASED',
      { reason: '2A release', evidence: {} },
      context,
      randomUUID(),
    );

    const routing = await manufacturing.createRouting(
      {
        code: '2A-ROUTE',
        name: '2A 路线',
        productItemId: uuid(item.itemId, 'finished-good item'),
        productItemVersionId: uuid(item.id, 'finished-good version'),
        effectiveAt: '2026-01-01T00:00:00Z',
        operations: [
          {
            operationCode: 'WEAVE',
            name: '编织',
            workCenterCode: 'WC-2A',
            sequence: 1,
            setupMinutes: '0',
            runMinutesPerUnit: '1',
            instructions: {},
          },
        ],
        publish: true,
      },
      context,
      randomUUID(),
    );
    const production = new PostgresProductionRepository(db);
    const creates = ['A', 'B', 'C'].map((suffix) =>
      production.create(
        {
          orderNumber: `2A-WO-${suffix}`,
          itemVersionId: uuid(item.id, 'finished-good version'),
          routingVersionId: uuid(routing.id, 'published routing'),
          mrpProposalId: proposal.id,
          plannedQuantity: '1',
          plannedStartAt: '2026-11-27',
          plannedDueAt: '2026-12-10',
          sourceReference: `2A-WO-${suffix}`,
        },
        context,
        randomUUID(),
      ),
    );
    const created = await Promise.allSettled(creates);
    expect(created.filter((result) => result.status === 'fulfilled')).toHaveLength(2);
    expect(created.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const workOrderAllocations = await db.query<{ count: number; quantity: string }>(
      `SELECT count(*)::int count,sum(a.base_quantity)::text quantity
       FROM production_order_line_allocations a JOIN production_orders o ON o.id=a.production_order_id AND o.tenant_id=a.tenant_id
       WHERE a.tenant_id=$1 AND o.mrp_proposal_id=$2`,
      [context.actor.companyId, proposal.id],
    );
    expect(workOrderAllocations.rows).toEqual([{ count: 2, quantity: '2.000000' }]);
    const allocationByLine = await db.query<{ sales_order_line_id: string; quantity: string }>(
      `SELECT a.sales_order_line_id,sum(a.base_quantity)::text quantity
       FROM production_order_line_allocations a
       JOIN production_orders o ON o.id=a.production_order_id AND o.tenant_id=a.tenant_id
       WHERE a.tenant_id=$1 AND o.mrp_proposal_id=$2
       GROUP BY a.sales_order_line_id ORDER BY a.sales_order_line_id`,
      [context.actor.companyId, proposal.id],
    );
    expect(allocationByLine.rows).toEqual([
      ...demandRows.rows
        .map((row) => row.sales_order_line_id)
        .sort()
        .map((sales_order_line_id) => ({ sales_order_line_id, quantity: '1.000000' })),
    ]);
    await expect(
      production.create(
        {
          orderNumber: '2A-WO-OVER',
          itemVersionId: uuid(item.id, 'finished-good version'),
          routingVersionId: uuid(routing.id, 'published routing'),
          mrpProposalId: proposal.id,
          plannedQuantity: '0.1',
          plannedStartAt: '2026-11-27',
          plannedDueAt: '2026-12-10',
          sourceReference: '2A-WO-OVER',
        },
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });

    const purchaseProposal = (
      await db.query<{ id: string; quantity: string; due_at: string }>(
        `SELECT id,quantity::text,to_char(due_at,'YYYY-MM-DD') due_at FROM mrp_proposals
         WHERE tenant_id=$1 AND mrp_run_id=$2 AND proposal_type='PURCHASE' LIMIT 1`,
        [context.actor.companyId, runId],
      )
    ).rows[0];
    if (!purchaseProposal) throw new Error('MRP purchase proposal missing');
    expect(purchaseProposal.quantity).toBe('2.000000');
    const transitionProposal = async (id: string) => {
      await mrp.transitionProposal(
        id,
        'APPROVED',
        { reason: '2A purchase source release', evidence: {} },
        context,
        randomUUID(),
      );
      await mrp.transitionProposal(
        id,
        'RELEASED',
        { reason: '2A purchase source release', evidence: {} },
        context,
        randomUUID(),
      );
    };
    await transitionProposal(purchaseProposal.id);
    const competingRun = await mrp.run(
      { runNumber: '2A-MRP-COMPETING', asOf: '2026-11-02T00:00:00Z', horizonEnd: '2026-12-31' },
      context,
      randomUUID(),
    );
    const competingProposal = (
      await db.query<{ id: string }>(
        "SELECT id FROM mrp_proposals WHERE tenant_id=$1 AND mrp_run_id=$2 AND proposal_type='PURCHASE' AND item_version_id=$3",
        [context.actor.companyId, uuid(competingRun.id, 'competing MRP run'), component.id],
      )
    ).rows[0];
    if (!competingProposal) throw new Error('Competing same-item purchase proposal missing');
    await transitionProposal(competingProposal.id);
    const procurement = new PostgresProcurementRepository(db);
    const supplier = await procurement.createSupplier(
      {
        supplierNumber: '2A-SUPPLIER',
        name: '2A 原料供应商',
        currency: 'CNY',
        paymentTermsDays: 30,
        qualityRatingBasisPoints: null,
        contact: {},
      },
      context,
      randomUUID(),
    );
    await procurement.qualifySupplier(
      uuid(supplier.id, '2A supplier'),
      {
        itemVersionId: uuid(component.id, '2A raw material'),
        status: 'APPROVED',
        validFrom: '2026-01-01',
        validTo: null,
        minimumOrderQuantity: '0',
        leadTimeDays: 1,
        evidence: {},
      },
      context,
      randomUUID(),
    );
    const concurrentPurchaseOrders = ['A', 'B', 'C'].map((suffix) =>
      procurement.createPurchaseOrder(
        {
          poNumber: `2A-PO-${suffix}`,
          supplierId: uuid(supplier.id, '2A supplier'),
          supplierQuoteId: null,
          mrpProposalId: purchaseProposal.id,
          currency: 'CNY',
          issue: false,
          lines: [
            {
              itemVersionId: uuid(component.id, '2A raw material'),
              quantity: '1',
              unitPrice: '3.5',
              requiredAt: purchaseProposal.due_at,
            },
          ],
        },
        context,
        randomUUID(),
      ),
    );
    const purchaseResults = await Promise.allSettled(concurrentPurchaseOrders);
    expect(purchaseResults.filter((result) => result.status === 'fulfilled')).toHaveLength(2);
    expect(purchaseResults.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const purchaseSourceRows = await db.query<{
      purchase_order_line_id: string;
      sales_order_line_id: string;
      allocated_quantity: string;
      source_quantity: string;
      trace: { bomPaths?: unknown[] };
    }>(
      `SELECT a.purchase_order_line_id,a.sales_order_line_id,a.allocated_quantity::text,
              source.allocated_quantity::text source_quantity,source.trace
         FROM purchase_order_mrp_source_allocations a
         JOIN mrp_proposal_line_allocations source ON source.id=a.mrp_proposal_line_allocation_id AND source.tenant_id=a.tenant_id
        WHERE a.tenant_id=$1 AND a.mrp_proposal_id=$2 ORDER BY a.sales_order_line_id`,
      [context.actor.companyId, purchaseProposal.id],
    );
    expect(purchaseSourceRows.rows).toHaveLength(2);
    expect(
      purchaseSourceRows.rows.map((row) => [row.allocated_quantity, row.source_quantity]),
    ).toEqual([
      ['1.000000', '1.000000'],
      ['1.000000', '1.000000'],
    ]);
    expect(purchaseSourceRows.rows.every((row) => (row.trace.bomPaths?.length ?? 0) > 0)).toBe(
      true,
    );
    const firstOrder = purchaseResults.find(
      (
        result,
      ): result is PromiseFulfilledResult<Awaited<(typeof concurrentPurchaseOrders)[number]>> =>
        result.status === 'fulfilled',
    );
    if (!firstOrder) throw new Error('Concurrent purchase proposal reservation missing');
    const shortOrderId = uuid(firstOrder.value.id, 'reserved purchase order');
    const shortLine = (
      await db.query<{ id: string }>(
        'SELECT id FROM purchase_order_lines WHERE tenant_id=$1 AND purchase_order_id=$2',
        [context.actor.companyId, shortOrderId],
      )
    ).rows[0];
    if (!shortLine) throw new Error('Reserved purchase line missing');
    const competingSource = (
      await db.query<{ id: string; sales_order_line_id: string }>(
        'SELECT id,sales_order_line_id FROM mrp_proposal_line_allocations WHERE tenant_id=$1 AND proposal_id=$2 LIMIT 1',
        [context.actor.companyId, competingProposal.id],
      )
    ).rows[0];
    if (!competingSource) throw new Error('Competing proposal source allocation missing');
    await expect(
      db.query(
        `INSERT INTO purchase_order_line_mrp_allocations(
           tenant_id,purchase_order_line_id,mrp_proposal_id,mrp_proposal_line_allocation_id,
           sales_order_line_id,allocated_quantity,proposal_unit_code,canonical_hash)
         SELECT $1,$2,$3,$4,$5,1,proposal_unit_code,repeat('f',64)
           FROM mrp_proposal_line_allocations WHERE id=$4 AND tenant_id=$1`,
        [
          context.actor.companyId,
          shortLine.id,
          competingProposal.id,
          competingSource.id,
          competingSource.sales_order_line_id,
        ],
      ),
    ).rejects.toThrow(/matching purchase proposal item/u);
    await procurement.issuePurchaseOrder(shortOrderId, context, randomUUID());
    await procurement.closeShortPurchaseOrderLine(
      {
        purchaseOrderId: shortOrderId,
        purchaseOrderLineId: shortLine.id,
        reason: '2A capacity release and replenishment check',
        idempotencyKey: '2A-PO-SHORT-CLOSE',
      },
      context,
      randomUUID(),
    );
    const replenishment = await procurement.createPurchaseOrder(
      {
        poNumber: '2A-PO-REPLENISH',
        supplierId: uuid(supplier.id, '2A supplier'),
        supplierQuoteId: null,
        mrpProposalId: purchaseProposal.id,
        currency: 'CNY',
        issue: false,
        lines: [
          {
            itemVersionId: uuid(component.id, '2A raw material'),
            quantity: '1',
            unitPrice: '3.5',
            requiredAt: purchaseProposal.due_at,
          },
        ],
      },
      context,
      randomUUID(),
    );
    const capacityHistory = await db.query<{
      allocated: string;
      released: string;
      active: string;
    }>(
      `SELECT sum(allocated_quantity)::text allocated,sum(released_quantity)::text released,
              sum(active_quantity)::text active
         FROM purchase_order_mrp_source_allocations WHERE tenant_id=$1 AND mrp_proposal_id=$2`,
      [context.actor.companyId, purchaseProposal.id],
    );
    expect(capacityHistory.rows).toEqual([
      { allocated: '3.000000', released: '1.000000', active: '2.000000' },
    ]);
    expect(replenishment.id).toBeTruthy();
    const planningDetail = await mrp.findRun(runId, context, {
      orderSources: false,
      bom: false,
      inventory: false,
      receipts: false,
      executions: false,
      purchaseOrders: true,
    });
    const planningOrders = Array.isArray(planningDetail?.purchaseOrders)
      ? (planningDetail.purchaseOrders as Record<string, unknown>[])
      : [];
    const plannedReplenishment = planningOrders.find(
      (order) => order.poNumber === '2A-PO-REPLENISH',
    );
    expect(plannedReplenishment).toBeTruthy();
    expect(plannedReplenishment).not.toHaveProperty('supplierName');
    const plannedLines = Array.isArray(plannedReplenishment?.lines)
      ? (plannedReplenishment.lines as Record<string, unknown>[])
      : [];
    const plannedFirstLine = plannedLines.at(0);
    const plannedSourceAllocations = Array.isArray(plannedFirstLine?.sourceAllocations)
      ? (plannedFirstLine.sourceAllocations as Record<string, unknown>[])
      : [];
    const reopenedSource = (
      await db.query<{ sales_order_line_id: string; line_number: number }>(
        `SELECT a.sales_order_line_id,sl.line_number
           FROM purchase_order_mrp_source_allocations a
           JOIN sales_order_lines sl ON sl.id=a.sales_order_line_id AND sl.tenant_id=a.tenant_id
          WHERE a.tenant_id=$1 AND a.purchase_order_line_id IN(
            SELECT id FROM purchase_order_lines WHERE tenant_id=$1 AND purchase_order_id=$2)`,
        [context.actor.companyId, uuid(replenishment.id, 'replenishment order')],
      )
    ).rows[0];
    expect(plannedSourceAllocations).toHaveLength(1);
    if (!reopenedSource) throw new Error('Reopened sales-order source line missing');
    expect(plannedSourceAllocations[0]).toMatchObject({
      sourceSalesOrderLineId: reopenedSource.sales_order_line_id,
      sourceSalesOrderLineNumber: reopenedSource.line_number,
      allocatedQuantity: 1,
      releasedQuantity: 0,
      activeQuantity: 1,
    });
    expect(plannedSourceAllocations[0]).toHaveProperty('mrpTrace');
    expect(plannedLines[0]).not.toHaveProperty('unit_price');
    await expect(
      procurement.createPurchaseOrder(
        {
          poNumber: '2A-PO-OVER',
          supplierId: uuid(supplier.id, '2A supplier'),
          supplierQuoteId: null,
          mrpProposalId: purchaseProposal.id,
          currency: 'CNY',
          issue: false,
          lines: [
            {
              itemVersionId: uuid(component.id, '2A raw material'),
              quantity: '0.1',
              unitPrice: '3.5',
              requiredAt: purchaseProposal.due_at,
            },
          ],
        },
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      production.create(
        {
          orderNumber: '2A-WO-WRONG-TYPE',
          itemVersionId: uuid(item.id, 'finished-good version'),
          routingVersionId: uuid(routing.id, 'published routing'),
          mrpProposalId: purchaseProposal.id,
          plannedQuantity: '1',
          plannedStartAt: '2026-11-27',
          plannedDueAt: '2026-12-10',
          sourceReference: '2A-WO-WRONG-TYPE',
        },
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });

    const otherItem = await manufacturing.createItem(
      {
        sku: '2A-FG-OTHER',
        name: '2A 其他成品',
        itemType: 'FINISHED_GOOD',
        baseUnitCode: 'EA',
        specification: {},
        effectiveAt: '2026-01-01T00:00:00Z',
        publish: true,
      },
      context,
      randomUUID(),
    );
    const otherRouting = await manufacturing.createRouting(
      {
        code: '2A-ROUTE-OTHER',
        name: '2A 其他成品路线',
        productItemId: uuid(otherItem.itemId, 'other finished-good item'),
        productItemVersionId: uuid(otherItem.id, 'other finished-good version'),
        effectiveAt: '2026-01-01T00:00:00Z',
        operations: [
          {
            operationCode: 'PACK',
            name: '包装',
            workCenterCode: 'WC-2A-OTHER',
            sequence: 1,
            setupMinutes: '0',
            runMinutesPerUnit: '1',
            instructions: {},
          },
        ],
        publish: true,
      },
      context,
      randomUUID(),
    );
    await expect(
      production.create(
        {
          orderNumber: '2A-WO-WRONG-ITEM',
          itemVersionId: uuid(otherItem.id, 'other finished-good version'),
          routingVersionId: uuid(otherRouting.id, 'other published routing'),
          mrpProposalId: proposal.id,
          plannedQuantity: '1',
          plannedStartAt: '2026-11-27',
          plannedDueAt: '2026-12-10',
          sourceReference: '2A-WO-WRONG-ITEM',
        },
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });

    const secondOpenOrder = purchaseResults.find(
      (
        result,
      ): result is PromiseFulfilledResult<Awaited<(typeof concurrentPurchaseOrders)[number]>> =>
        result.status === 'fulfilled' && result.value.id !== shortOrderId,
    );
    if (!secondOpenOrder) throw new Error('Second purchase order for partial receipt is missing');
    const secondOpenId = uuid(secondOpenOrder.value.id, 'second purchase order');
    const secondOpenLine = (
      await db.query<{ id: string }>(
        'SELECT id FROM purchase_order_lines WHERE tenant_id=$1 AND purchase_order_id=$2',
        [context.actor.companyId, secondOpenId],
      )
    ).rows[0];
    if (!secondOpenLine) throw new Error('Second purchase order line is missing');
    await db.query(
      "INSERT INTO inventory_locations(tenant_id,code,name,location_type) VALUES($1,'2A-PO-RECEIVING','2A 收货库','RECEIVING')",
      [context.actor.companyId],
    );
    await procurement.issuePurchaseOrder(secondOpenId, context, randomUUID());
    await procurement.receive(
      {
        receiptNumber: '2A-PO-PARTIAL-RECEIPT',
        purchaseOrderId: secondOpenId,
        receivedAt: '2026-11-27T00:00:00Z',
        sourceReference: '2A-PO-PARTIAL-RECEIPT',
        lines: [
          {
            purchaseOrderLineId: secondOpenLine.id,
            lotNumber: '2A-PO-PARTIAL-LOT',
            locationCode: '2A-PO-RECEIVING',
            quantity: '0.25',
            manufacturedAt: null,
            expiresAt: null,
          },
        ],
      },
      context,
      randomUUID(),
    );
    await expect(
      procurement.cancelPurchaseOrder(secondOpenId, context, randomUUID()),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      db.query("UPDATE purchase_orders SET status='CANCELLED' WHERE id=$1 AND tenant_id=$2", [
        secondOpenId,
        context.actor.companyId,
      ]),
    ).rejects.toThrow(/partially received purchase orders cannot be cancelled/u);
    const partialCancelRelease = await db.query<{ released: string }>(
      `SELECT coalesce(sum(r.released_quantity),0)::text released
         FROM purchase_order_line_mrp_releases r WHERE r.tenant_id=$1 AND r.purchase_order_line_id=$2`,
      [context.actor.companyId, secondOpenLine.id],
    );
    expect(partialCancelRelease.rows).toEqual([{ released: '0' }]);

    await procurement.cancelPurchaseOrder(
      uuid(replenishment.id, 'replenishment order'),
      context,
      randomUUID(),
    );
    const cancelledHistory = await db.query<{ released: string; active: string }>(
      `SELECT sum(released_quantity)::text released,sum(active_quantity)::text active
         FROM purchase_order_mrp_source_allocations WHERE tenant_id=$1 AND mrp_proposal_id=$2`,
      [context.actor.companyId, purchaseProposal.id],
    );
    expect(cancelledHistory.rows).toEqual([{ released: '2.000000', active: '1.000000' }]);
  });
});

describe('2A signed sales-line quantity cap (real PostgreSQL)', () => {
  let fixture: Awaited<ReturnType<typeof ownedCommercialGraph>> | undefined;
  beforeEach(async () => {
    fixture = await ownedCommercialGraph({
      migrationDirectory,
      stopAfterSignature: true,
      quoteLineQuantity: '10',
    });
  }, 60000);
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it('allows seven of a signed ten-unit sales line once and rejects a second seven-unit work order', async () => {
    const current = fixture;
    if (!current) throw new Error('Signed capacity fixture missing');
    const { db, context, graph } = current;
    const manufacturing = new PostgresManufacturingRepository(db);
    const finished = await manufacturing.createItem(
      {
        sku: '2A-CAP-FG',
        name: '2A signed capacity finished item',
        itemType: 'FINISHED_GOOD',
        baseUnitCode: 'EA',
        specification: {},
        effectiveAt: '2026-01-01T00:00:00Z',
        publish: true,
      },
      context,
      randomUUID(),
    );
    const component = await manufacturing.createItem(
      {
        sku: '2A-CAP-RM',
        name: '2A capacity component',
        itemType: 'RAW_MATERIAL',
        baseUnitCode: 'KG',
        specification: {},
        effectiveAt: '2026-01-01T00:00:00Z',
        publish: true,
      },
      context,
      randomUUID(),
    );
    await manufacturing.createBom(
      {
        code: '2A-CAP-BOM',
        name: '2A capacity BOM',
        productItemId: uuid(finished.itemId, 'capacity finished item'),
        productItemVersionId: uuid(finished.id, 'capacity finished version'),
        outputQuantity: '1',
        effectiveAt: '2026-01-01T00:00:00Z',
        publish: true,
        lines: [
          {
            componentItemVersionId: uuid(component.id, 'capacity component version'),
            quantity: '1',
            scrapBasisPoints: 0,
            substitutes: [],
          },
        ],
      },
      context,
      randomUUID(),
    );
    const route = await manufacturing.createRouting(
      {
        code: '2A-CAP-ROUTE',
        name: '2A capacity route',
        productItemId: uuid(finished.itemId, 'capacity finished item'),
        productItemVersionId: uuid(finished.id, 'capacity finished version'),
        effectiveAt: '2026-01-01T00:00:00Z',
        operations: [
          {
            operationCode: 'CAPACITY',
            name: 'Capacity proof',
            workCenterCode: 'WC-2A-CAP',
            sequence: 1,
            setupMinutes: '0',
            runMinutesPerUnit: '1',
            instructions: {},
          },
        ],
        publish: true,
      },
      context,
      randomUUID(),
    );
    const quoteLine = (
      await db.query<{ id: string; quantity: string; unit_code: string; unit_price: string }>(
        'SELECT id,quantity::text,unit_code,unit_price::text FROM quote_lines WHERE tenant_id=$1 AND quote_revision_id=$2 ORDER BY line_number LIMIT 1',
        [context.actor.companyId, graph.quoteRevisionId],
      )
    ).rows[0];
    if (!quoteLine) throw new Error('Signed quantity-ten quote line missing');
    expect(quoteLine.quantity).toBe('10.000000');
    await new PostgresQuoteToCashRepository(db).createOrder(
      {
        customerId: graph.customerId,
        opportunityId: graph.opportunityId,
        orderNumber: '2A-SO-CAPACITY-10',
        quoteRevisionId: graph.quoteRevisionId,
        quoteSnapshotId: graph.quoteSnapshotId,
        creditDecisionId: graph.creditDecisionId,
        contractRevisionId: graph.contractRevisionId,
        signatureEvidenceId: graph.signatureEvidenceId,
        currency: 'CNY',
        total: '950000',
        lines: [
          {
            description: 'Signed ten-unit finished item',
            quantity: quoteLine.quantity,
            unitPrice: quoteLine.unit_price,
            total: '950000',
            quoteLineId: quoteLine.id,
            lineKind: 'PRODUCT',
            itemVersionId: uuid(finished.id, 'capacity finished version'),
            salesUnitCode: quoteLine.unit_code,
            baseUnitCode: 'EA',
            conversionFactor: '1',
            baseQuantity: '10',
            requiredAt: '2026-12-10',
          },
        ],
      },
      '2A-SALES-CAPACITY-10',
      context,
      randomUUID(),
    );
    const mrp = new PostgresMrpRepository(db);
    const run = await mrp.run(
      { runNumber: '2A-CAPACITY-MRP', asOf: '2026-11-01T00:00:00Z', horizonEnd: '2026-12-31' },
      context,
      randomUUID(),
    );
    const proposal = (
      await db.query<{ id: string; quantity: string }>(
        "SELECT id,quantity::text FROM mrp_proposals WHERE tenant_id=$1 AND mrp_run_id=$2 AND proposal_type='PRODUCTION' AND item_version_id=$3",
        [context.actor.companyId, uuid(run.id, 'capacity run'), finished.id],
      )
    ).rows[0];
    if (!proposal) throw new Error('Production proposal for signed line missing');
    expect(proposal.quantity).toBe('10.000000');
    await mrp.transitionProposal(
      proposal.id,
      'APPROVED',
      { reason: '2A line capacity approval', evidence: {} },
      context,
      randomUUID(),
    );
    await mrp.transitionProposal(
      proposal.id,
      'RELEASED',
      { reason: '2A line capacity release', evidence: {} },
      context,
      randomUUID(),
    );
    const production = new PostgresProductionRepository(db);
    const createSeven = (suffix: string) =>
      production.create(
        {
          orderNumber: `2A-WO-CAP-${suffix}`,
          itemVersionId: uuid(finished.id, 'capacity finished version'),
          routingVersionId: uuid(route.id, 'capacity routing'),
          mrpProposalId: proposal.id,
          plannedQuantity: '7',
          plannedStartAt: '2026-11-27',
          plannedDueAt: '2026-12-10',
          sourceReference: `2A-WO-CAP-${suffix}`,
        },
        context,
        randomUUID(),
      );
    await createSeven('A');
    await expect(createSeven('B')).rejects.toMatchObject({ code: 'conflict' });
    const allocation = await db.query<{ allocated: string; sales_order_line_id: string }>(
      `SELECT sum(a.base_quantity)::text allocated,min(a.sales_order_line_id::text) sales_order_line_id
         FROM production_order_line_allocations a JOIN production_orders o ON o.id=a.production_order_id AND o.tenant_id=a.tenant_id
        WHERE a.tenant_id=$1 AND o.mrp_proposal_id=$2`,
      [context.actor.companyId, proposal.id],
    );
    expect(allocation.rows).toHaveLength(1);
    expect(allocation.rows[0]?.allocated).toBe('7.000000');
    expect(allocation.rows[0]?.sales_order_line_id).toMatch(/^[0-9a-f-]{36}$/iu);
    const source = await db.query<{ base_quantity: string }>(
      'SELECT base_quantity::text FROM sales_order_lines WHERE tenant_id=$1 AND id=$2',
      [context.actor.companyId, allocation.rows[0]?.sales_order_line_id],
    );
    expect(source.rows).toEqual([{ base_quantity: '10.000000' }]);
  });
});
