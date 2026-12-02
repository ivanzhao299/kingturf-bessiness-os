import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { JsonObject } from '@kingturf/types';
import { PostgresManufacturingRepository } from '../src/manufacturing-repositories.js';
import { PostgresProductionRepository } from '../src/production-repositories.js';
import { PostgresProcurementRepository } from '../src/procurement-repositories.js';
import { PostgresShipmentRepository } from '../src/shipment-repositories.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';

const id = (value: JsonObject, key = 'id'): string => {
  const result = value[key];
  if (typeof result !== 'string') throw new Error('Fixture identifier missing');
  return result;
};

describe('shipment source provenance on real PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof ownedCommercialGraph>> | undefined;
  let shipment: PostgresShipmentRepository;
  let salesOrderLineId = '';
  let productionRollId = '';

  const owned = () => {
    if (!fixture) throw new Error('Owned shipment fixture missing');
    return fixture;
  };

  beforeEach(async () => {
    fixture = await ownedCommercialGraph();
    const { db, context, graph } = owned();
    const line = (
      await db.query<{ id: string }>(
        'SELECT id FROM sales_order_lines WHERE tenant_id=$1 AND sales_order_id=$2 ORDER BY line_number LIMIT 1',
        [context.actor.companyId, graph.orderId],
      )
    ).rows[0];
    if (!line) throw new Error('Synthetic released order line missing');
    salesOrderLineId = line.id;

    const manufacturing = new PostgresManufacturingRepository(db);
    const product = await manufacturing.createItem(
      {
        sku: 'SHIP-FG',
        name: 'Shipment finished product',
        itemType: 'FINISHED_GOOD',
        baseUnitCode: 'M2',
        specification: {},
        effectiveAt: '2026-01-01T00:00:00Z',
        publish: true,
      },
      context,
      randomUUID(),
    );
    const routing = await manufacturing.createRouting(
      {
        code: 'SHIP-ROUTING',
        name: 'Shipment routing',
        productItemId: id(product, 'itemId'),
        productItemVersionId: id(product),
        effectiveAt: '2026-01-01T00:00:00Z',
        publish: true,
        operations: [
          {
            sequence: 10,
            operationCode: 'MAKE',
            name: 'Make',
            workCenterCode: 'WC-1',
            setupMinutes: '1',
            runMinutesPerUnit: '1',
            instructions: {},
          },
        ],
      },
      context,
      randomUUID(),
    );
    const production = new PostgresProductionRepository(db);
    const order = await production.create(
      {
        orderNumber: 'SHIP-PRODUCTION',
        itemVersionId: id(product),
        routingVersionId: id(routing),
        plannedQuantity: '10',
        plannedStartAt: '2026-01-01T00:00:00Z',
        plannedDueAt: '2026-01-02T00:00:00Z',
        sourceReference: 'SHIP-PRODUCTION',
      },
      context,
      randomUUID(),
    );
    const productionId = id(order);
    const transition = (state: 'RELEASED' | 'IN_PROGRESS' | 'COMPLETED', key: string) =>
      production.transition(
        productionId,
        state,
        { reason: key, evidence: {}, idempotencyKey: key },
        context,
        randomUUID(),
      );
    await transition('RELEASED', 'SHIP-PRODUCTION-RELEASE');
    await transition('IN_PROGRESS', 'SHIP-PRODUCTION-START');
    const operation = (
      await db.query<{ id: string }>(
        'SELECT id FROM production_order_operations WHERE tenant_id=$1 AND production_order_id=$2',
        [context.actor.companyId, productionId],
      )
    ).rows[0];
    if (!operation) throw new Error('Synthetic production operation missing');
    const report = await production.reportOperation(
      productionId,
      {
        operationId: operation.id,
        goodQuantity: '10',
        scrapQuantity: '0',
        laborMinutes: '10',
        machineMinutes: '10',
        startedAt: '2026-01-01T00:00:00Z',
        completedAt: '2026-01-01T00:10:00Z',
        notes: 'Synthetic production report',
        idempotencyKey: 'SHIP-PRODUCTION-REPORT',
      },
      context,
      randomUUID(),
    );
    const location = await new PostgresProcurementRepository(db).createLocation(
      { code: 'SHIP-LOC', name: 'Shipping warehouse', locationType: 'STORAGE' },
      context,
      randomUUID(),
    );
    const output = await production.createOutput(
      productionId,
      {
        operationReportId: id(report),
        itemVersionId: id(product),
        rollNumber: 'SHIP-ROLL',
        lotNumber: 'SHIP-LOT',
        locationId: id(location),
        quantity: '10',
        manufacturedAt: '2026-01-01',
      },
      context,
      randomUUID(),
    );
    productionRollId = id(output);
    await transition('COMPLETED', 'SHIP-PRODUCTION-COMPLETE');
    shipment = new PostgresShipmentRepository(db);
  }, 30_000);

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it('does not accept an unrelated sales line for an unallocated physical roll', async () => {
    const { db, context } = owned();
    const before = (
      await db.query<{ requests: number; events: number; audits: number }>(
        'SELECT (SELECT count(*)::integer FROM shipment_release_requests) requests,(SELECT count(*)::integer FROM shipment_release_events) events,(SELECT count(*)::integer FROM audit_events) audits',
      )
    ).rows[0];
    await expect(
      shipment.requestForRoll(
        {
          requestNumber: 'SHIP-NO-LINE',
          salesOrderLineId,
          productionRollId,
          reason: 'Attempt a request without a persisted roll allocation',
          idempotencyKey: 'SHIP-NO-LINE-KEY',
        },
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    const sourcePage = await shipment.listShipmentRequestSources(
      { limit: 25 },
      { actor: context.actor, scopes: context.scopes, anchors: context.anchors },
    );
    expect(sourcePage.items).toEqual([]);
    expect(
      (
        await db.query<{ requests: number; events: number; audits: number }>(
          'SELECT (SELECT count(*)::integer FROM shipment_release_requests) requests,(SELECT count(*)::integer FROM shipment_release_events) events,(SELECT count(*)::integer FROM audit_events) audits',
        )
      ).rows[0],
    ).toEqual(before);
  });

  it('stores no roll source mapping unless the operator explicitly selected a production-order line', async () => {
    const result = await owned().db.query<{ count: number }>(
      'SELECT count(*)::integer count FROM production_roll_line_allocations WHERE tenant_id=$1 AND production_roll_id=$2',
      [owned().context.actor.companyId, productionRollId],
    );
    expect(result.rows[0]?.count).toBe(0);
  });

  it('keeps GROUP reads tenant-bound and rejects SELF or TEAM shipment scopes on real PostgreSQL', async () => {
    const { db, context, otherContext } = owned();
    const groupRows = await shipment.listShipmentPage(
      { limit: 25 },
      { actor: context.actor, scopes: ['GROUP'], anchors: [] },
    );
    const foreignRows = await shipment.listShipmentPage(
      { limit: 25 },
      { actor: otherContext.actor, scopes: ['GROUP'], anchors: [] },
    );
    expect(groupRows.items).toEqual([]);
    expect(foreignRows.items).toEqual([]);
    for (const scopes of [[], ['SELF'], ['TEAM']] as const)
      await expect(
        shipment.listShipmentPage({ limit: 25 }, { actor: context.actor, scopes, anchors: [] }),
      ).rejects.toMatchObject({ code: 'forbidden' });
    const tenants = await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM shipment_release_requests WHERE tenant_id=$1',
      [context.actor.companyId],
    );
    expect(tenants.rows[0]?.count).toBe(0);
  });
});
