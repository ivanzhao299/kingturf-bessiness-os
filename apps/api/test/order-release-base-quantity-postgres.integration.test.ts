import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PostgresManufacturingRepository } from '../src/manufacturing-repositories.js';
import { orderBaseQuantity } from '../src/order-base-quantity.js';
import { allocateSignedDiscount } from '../src/order-discount-allocation.js';
import { PostgresQuoteToCashRepository } from '../src/qtc-repositories.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';

const migrationDirectory = new URL('../../../packages/database/migrations', import.meta.url)
  .pathname;

describe('UI order release derives product base quantity from signed quote and unit conversion (real PostgreSQL)', () => {
  let fixture: Awaited<ReturnType<typeof ownedCommercialGraph>> | undefined;
  beforeEach(async () => {
    fixture = await ownedCommercialGraph({ migrationDirectory, stopAfterSignature: true });
  }, 60000);
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it('creates the frozen demand basis without accepting a client baseQuantity', async () => {
    if (!fixture) throw new Error('Owned commercial fixture missing');
    const { db, context, graph } = fixture;
    const quoteLines = await db.query<{
      id: string;
      line_number: number;
      quantity: string;
      unit_code: string;
      unit_price: string;
      total: string;
    }>(
      'SELECT id,line_number,quantity::text,unit_code,unit_price::text,total::text FROM quote_lines WHERE tenant_id=$1 AND quote_revision_id=$2 ORDER BY line_number',
      [context.actor.companyId, graph.quoteRevisionId],
    );
    expect(quoteLines.rows).toHaveLength(1);
    const quoteLine = quoteLines.rows[0];
    if (!quoteLine) throw new Error('Synthetic quote line missing');
    const dimension = (
      await db.query<{ dimension: string }>(
        'SELECT dimension FROM commercial_units WHERE code=$1',
        [quoteLine.unit_code],
      )
    ).rows[0]?.dimension;
    if (!dimension) throw new Error('Synthetic quote unit dimension is unavailable');
    const baseUnitCode = `T${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
    const conversionFactor = '1.234567890123';
    await db.query('INSERT INTO commercial_units(code,dimension) VALUES($1,$2)', [
      baseUnitCode,
      dimension,
    ]);
    await db.query(
      'INSERT INTO commercial_unit_conversions(sales_unit_code,base_unit_code,conversion_factor) VALUES($1,$2,$3)',
      [quoteLine.unit_code, baseUnitCode, conversionFactor],
    );
    const item = await new PostgresManufacturingRepository(db).createItem(
      {
        sku: `UI-FG-${randomUUID()}`,
        name: '订单释放基本量验证成品',
        itemType: 'FINISHED_GOOD',
        baseUnitCode,
        specification: {},
        effectiveAt: '2026-01-01T00:00:00Z',
        publish: true,
      },
      context,
      randomUUID(),
    );
    const quoteDiscount = (
      await db.query<{ discount: string }>(
        'SELECT discount::text FROM quote_revisions WHERE tenant_id=$1 AND id=$2',
        [context.actor.companyId, graph.quoteRevisionId],
      )
    ).rows[0]?.discount;
    if (quoteDiscount === undefined) throw new Error('Synthetic quote discount is unavailable');
    const netTotal = allocateSignedDiscount(
      [
        {
          quoteLineId: quoteLine.id,
          lineNumber: quoteLine.line_number,
          grossTotal: quoteLine.total,
        },
      ],
      quoteDiscount,
    )[0]?.netTotal;
    if (!netTotal) throw new Error('Synthetic quote line net total is unavailable');
    const repository = new PostgresQuoteToCashRepository(db);
    const orderNumber = `UI-BASE-${randomUUID()}`;
    const released = await repository.createOrder(
      {
        customerId: graph.customerId,
        opportunityId: graph.opportunityId,
        orderNumber,
        quoteRevisionId: graph.quoteRevisionId,
        quoteSnapshotId: graph.quoteSnapshotId,
        creditDecisionId: graph.creditDecisionId,
        contractRevisionId: graph.contractRevisionId,
        signatureEvidenceId: graph.signatureEvidenceId,
        currency: 'CNY',
        total: netTotal,
        lines: [
          {
            description: '签发报价产品行',
            quantity: quoteLine.quantity,
            unitPrice: quoteLine.unit_price,
            total: netTotal,
            quoteLineId: quoteLine.id,
            lineKind: 'PRODUCT',
            itemVersionId: item.id as string,
            salesUnitCode: quoteLine.unit_code,
            baseUnitCode,
            conversionFactor,
            requiredAt: '2026-12-10',
          },
        ],
      },
      `UI-BASE-${randomUUID()}`,
      context,
      randomUUID(),
    );
    const orderId = released.id as string;
    const line = await db.query<{
      base_quantity: string;
      required_at: string;
      conversion_factor: string;
    }>(
      'SELECT base_quantity::text,required_at::text,conversion_factor::text FROM sales_order_lines WHERE tenant_id=$1 AND sales_order_id=$2',
      [context.actor.companyId, orderId],
    );
    expect(line.rows).toEqual([
      {
        base_quantity: orderBaseQuantity(quoteLine.quantity, conversionFactor),
        required_at: '2026-12-10',
        conversion_factor: conversionFactor,
      },
    ]);
    const allocation = await db.query<{ demand: string; allocated: string; line_id: string }>(
      `SELECT d.quantity::text demand,a.base_quantity::text allocated,a.sales_order_line_id line_id
         FROM mrp_demand_signals d JOIN mrp_demand_line_allocations a
           ON a.tenant_id=d.tenant_id AND a.demand_signal_id=d.id
        WHERE d.tenant_id=$1 AND d.source_type='SALES_ORDER' AND d.source_id=$2`,
      [context.actor.companyId, orderId],
    );
    expect(allocation.rows).toHaveLength(1);
    expect(allocation.rows[0]).toMatchObject({
      demand: orderBaseQuantity(quoteLine.quantity, conversionFactor),
      allocated: orderBaseQuantity(quoteLine.quantity, conversionFactor),
    });
    expect(allocation.rows[0]?.line_id).toBeTruthy();
  });
});
