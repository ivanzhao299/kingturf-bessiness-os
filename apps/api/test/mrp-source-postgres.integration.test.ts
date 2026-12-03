import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalize } from '@kingturf/domain';
import { PostgresManufacturingRepository } from '../src/manufacturing-repositories.js';
import { PostgresMrpRepository } from '../src/mrp-repositories.js';
import { PostgresQuoteToCashRepository } from '../src/qtc-repositories.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';

describe('TD-MRP-002 real sales order source validation', () => {
  let fixture: Awaited<ReturnType<typeof ownedCommercialGraph>> | undefined;
  const state = () => {
    if (!fixture) throw new Error('Owned commercial fixture missing');
    return fixture;
  };
  const createProductOrder = async (
    input: Readonly<{ orderNumber: string; itemVersionId: string; requiredAt: string }>,
  ) => {
    const { db, context, graph } = state();
    const quoteLine = (
      await db.query<{ id: string; quantity: string; unit_code: string; unit_price: string }>(
        'SELECT id,quantity::text,unit_code,unit_price::text FROM quote_lines WHERE tenant_id=$1 AND quote_revision_id=$2 ORDER BY line_number LIMIT 1',
        [context.actor.companyId, graph.quoteRevisionId],
      )
    ).rows[0];
    if (!quoteLine) throw new Error('Signed product quote line missing');
    const order = await new PostgresQuoteToCashRepository(db).createOrder(
      {
        customerId: graph.customerId,
        opportunityId: graph.opportunityId,
        orderNumber: input.orderNumber,
        quoteRevisionId: graph.quoteRevisionId,
        quoteSnapshotId: graph.quoteSnapshotId,
        creditDecisionId: graph.creditDecisionId,
        contractRevisionId: graph.contractRevisionId,
        signatureEvidenceId: graph.signatureEvidenceId,
        currency: 'CNY',
        total: '950000',
        lines: [
          {
            description: input.orderNumber,
            quantity: quoteLine.quantity,
            unitPrice: quoteLine.unit_price,
            total: '950000',
            quoteLineId: quoteLine.id,
            lineKind: 'PRODUCT',
            itemVersionId: input.itemVersionId,
            salesUnitCode: quoteLine.unit_code,
            baseUnitCode: 'EA',
            conversionFactor: '1',
            baseQuantity: quoteLine.quantity,
            requiredAt: input.requiredAt,
          },
        ],
      },
      `SOURCE-${input.orderNumber}`,
      context,
      randomUUID(),
    );
    if (typeof order.id !== 'string') throw new Error('Product sales order ID missing');
    return order.id;
  };
  beforeEach(async () => {
    fixture = await ownedCommercialGraph();
  }, 30000);
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });
  it('accepts released tenant orders, rejects nonexistent/foreign/cancelled sources and keeps other demand kinds', async () => {
    const { db, context, otherContext } = state();
    const manufactured = new PostgresManufacturingRepository(db);
    const item = await manufactured.createItem(
      {
        sku: 'SOURCE-FG',
        name: 'Source finished good',
        itemType: 'FINISHED_GOOD',
        baseUnitCode: 'EA',
        specification: {},
        effectiveAt: '2025-01-01T00:00:00Z',
        publish: true,
      },
      context,
      randomUUID(),
    );
    if (typeof item.id !== 'string') throw new Error('Item version ID missing');
    const foreignItem = await manufactured.createItem(
      {
        sku: 'SOURCE-FOREIGN',
        name: 'Foreign finished good',
        itemType: 'FINISHED_GOOD',
        baseUnitCode: 'EA',
        specification: {},
        effectiveAt: '2025-01-01T00:00:00Z',
        publish: true,
      },
      otherContext,
      randomUUID(),
    );
    if (typeof foreignItem.id !== 'string') throw new Error('Foreign item version missing');
    const sourceOrderId = await createProductOrder({
      orderNumber: 'SOURCE-VALID',
      itemVersionId: item.id,
      requiredAt: '2026-02-01',
    });
    const repository = new PostgresMrpRepository(db);
    const input = {
      itemVersionId: item.id,
      sourceType: 'SALES_ORDER',
      sourceId: sourceOrderId,
      requiredAt: '2026-02-01',
      quantity: '10',
      priority: 100,
    };
    const count = async () =>
      (await db.query<{ n: number }>('SELECT count(*)::int n FROM mrp_demand_signals')).rows;
    const generatedDemand = (
      await db.query<{ id: string; quantity: string }>(
        "SELECT id,quantity::text FROM mrp_demand_signals WHERE tenant_id=$1 AND source_type='SALES_ORDER' AND source_id=$2 AND item_version_id=$3",
        [context.actor.companyId, sourceOrderId, item.id],
      )
    ).rows[0];
    if (!generatedDemand) throw new Error('Released order demand missing');
    expect(Number(generatedDemand.quantity)).toBe(1);
    expect(
      (
        await db.query<{ count: number }>(
          'SELECT count(*)::int count FROM mrp_demand_line_allocations WHERE tenant_id=$1 AND demand_signal_id=$2',
          [context.actor.companyId, generatedDemand.id],
        )
      ).rows[0]?.count,
    ).toBe(1);
    for (const [candidate, actor] of [
      [{ ...input, sourceId: randomUUID() }, context],
      [{ ...input, itemVersionId: foreignItem.id }, otherContext],
    ] as const) {
      const before = await count(),
        correlation = randomUUID();
      await expect(repository.createDemand(candidate, actor, correlation)).rejects.toMatchObject({
        code: 'conflict',
      });
      expect(await count()).toEqual(before);
      expect(
        (
          await db.query('SELECT count(*)::int n FROM audit_events WHERE correlation_id=$1', [
            correlation,
          ])
        ).rows,
      ).toEqual([{ n: 0 }]);
      expect(
        (
          await db.query(
            'SELECT count(*)::int n FROM domain_event_outbox WHERE correlation_id=$1',
            [correlation],
          )
        ).rows,
      ).toEqual([{ n: 0 }]);
    }
    const cancelled = randomUUID();
    await db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO sales_orders(id,tenant_id,customer_id,opportunity_id,order_number,quote_revision_id,quote_snapshot_id,credit_decision_id,contract_revision_id,signature_evidence_id,payment_plan_version_id,status,currency,total,canonical_input,canonical_hash,actor_id,correlation_id,idempotency_key) SELECT $1,tenant_id,customer_id,opportunity_id,'SOURCE-CANCELLED',quote_revision_id,quote_snapshot_id,credit_decision_id,contract_revision_id,signature_evidence_id,payment_plan_version_id,'CANCELLED',currency,total,canonical_input,canonical_hash,actor_id,$2,$3 FROM sales_orders WHERE id=$4",
        [cancelled, randomUUID(), randomUUID(), sourceOrderId],
      );
      await tx.query(
        'INSERT INTO sales_order_lines(tenant_id,sales_order_id,line_number,description,quantity,unit_price,total,quote_line_id,line_kind,item_version_id,sales_unit_code,base_unit_code,conversion_factor,base_quantity,required_at,allocated_discount) SELECT tenant_id,$1,line_number,description,quantity,unit_price,total,quote_line_id,line_kind,item_version_id,sales_unit_code,base_unit_code,conversion_factor,base_quantity,required_at,allocated_discount FROM sales_order_lines WHERE sales_order_id=$2',
        [cancelled, sourceOrderId],
      );
    });
    const before = await count();
    await expect(
      repository.createDemand({ ...input, sourceId: cancelled }, context, randomUUID()),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(await count()).toEqual(before);
    for (const sourceType of ['FORECAST', 'MANUAL_PLAN'])
      expect(
        await repository.createDemand(
          { ...input, sourceType, sourceId: randomUUID() },
          context,
          randomUUID(),
        ),
      ).toMatchObject({ sourceType });
  });

  // TD-MFG-012（项目所有者裁定 2026-11-26）：SALES_ORDER 为准；SALES-ORDER 作为别名接受并归一
  // 存储为 SALES_ORDER。此前别名写法不等于 'SALES_ORDER'，绕过了「已放行销售订单」的校验。
  it('TD-MFG-012: stores the SALES-ORDER alias as SALES_ORDER and gives it the same released-order check', async () => {
    const { db, context } = state();
    const item = await new PostgresManufacturingRepository(db).createItem(
      {
        sku: 'SOURCE-ALIAS',
        name: 'Alias finished good',
        itemType: 'FINISHED_GOOD',
        baseUnitCode: 'EA',
        specification: {},
        effectiveAt: '2025-01-01T00:00:00Z',
        publish: true,
      },
      context,
      randomUUID(),
    );
    if (typeof item.id !== 'string') throw new Error('Item version ID missing');
    const sourceOrderId = await createProductOrder({
      orderNumber: 'SOURCE-ALIAS',
      itemVersionId: item.id,
      requiredAt: '2026-03-01',
    });
    // 标准入口会自动建立规范 demand，供上一个案例验证。此处复制已签署订单与其准确产品行
    // 到隔离订单（不走 release command），以独立验证历史别名的数据库兼容写入路径。
    const aliasSourceId = randomUUID();
    await db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO sales_orders(id,tenant_id,customer_id,opportunity_id,order_number,quote_revision_id,quote_snapshot_id,credit_decision_id,contract_revision_id,signature_evidence_id,payment_plan_version_id,status,currency,total,canonical_input,canonical_hash,actor_id,correlation_id,idempotency_key) SELECT $1,tenant_id,customer_id,opportunity_id,'SOURCE-ALIAS-COPY',quote_revision_id,quote_snapshot_id,credit_decision_id,contract_revision_id,signature_evidence_id,payment_plan_version_id,'RELEASED',currency,total,canonical_input,canonical_hash,actor_id,$2,$3 FROM sales_orders WHERE id=$4",
        [aliasSourceId, randomUUID(), randomUUID(), sourceOrderId],
      );
      await tx.query(
        'INSERT INTO sales_order_lines(tenant_id,sales_order_id,line_number,description,quantity,unit_price,total,quote_line_id,line_kind,item_version_id,sales_unit_code,base_unit_code,conversion_factor,base_quantity,required_at,allocated_discount) SELECT tenant_id,$1,line_number,description,quantity,unit_price,total,quote_line_id,line_kind,item_version_id,sales_unit_code,base_unit_code,conversion_factor,base_quantity,required_at,allocated_discount FROM sales_order_lines WHERE sales_order_id=$2',
        [aliasSourceId, sourceOrderId],
      );
    });
    const repository = new PostgresMrpRepository(db);
    const base = {
      itemVersionId: item.id,
      sourceId: aliasSourceId,
      requiredAt: '2026-03-01',
      quantity: '1',
      priority: 100,
    };
    const mismatchCorrelation = randomUUID();
    await expect(
      repository.createDemand(
        { ...base, sourceType: 'SALES_ORDER', quantity: '2' },
        context,
        mismatchCorrelation,
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(
      (
        await db.query<{ n: number }>(
          "SELECT count(*)::int n FROM mrp_demand_signals WHERE tenant_id=$1 AND source_type='SALES_ORDER' AND source_id=$2",
          [context.actor.companyId, aliasSourceId],
        )
      ).rows[0]?.n,
    ).toBe(0);
    expect(
      (
        await db.query<{ n: number }>(
          'SELECT count(*)::int n FROM audit_events WHERE correlation_id=$1',
          [mismatchCorrelation],
        )
      ).rows[0]?.n,
    ).toBe(0);
    const aliased = await repository.createDemand(
      { ...base, sourceType: 'SALES-ORDER' },
      context,
      randomUUID(),
    );
    // 归一存储：行里与响应里都是 SALES_ORDER；内容指纹等于「同一请求用规范写法」的指纹
    // （指纹 = sha256(canonicalize(归一后的入参))，这里独立重算一遍作对照）。
    expect(aliased).toMatchObject({
      sourceType: 'SALES_ORDER',
      sourceId: aliasSourceId,
      canonicalHash: createHash('sha256')
        .update(canonicalize({ ...base, sourceType: 'SALES_ORDER' }))
        .digest('hex'),
    });
    // 归一之后别名与规范写法落在同一个唯一键上：同一条需求不能换一种写法再登记一次。
    await expect(
      repository.createDemand({ ...base, sourceType: 'SALES_ORDER' }, context, randomUUID()),
    ).rejects.toMatchObject({ code: '23505' });
    const storedType = async (id: unknown) =>
      (
        await db.query<{ source_type: string }>(
          'SELECT source_type FROM mrp_demand_signals WHERE id=$1',
          [id],
        )
      ).rows[0]?.source_type;
    expect(await storedType(aliased.id)).toBe('SALES_ORDER');
    // 别名不再绕过校验：不存在或已取消的订单一律拒绝，且不留行与证据。
    const cancelled = randomUUID();
    await db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO sales_orders(id,tenant_id,customer_id,opportunity_id,order_number,quote_revision_id,quote_snapshot_id,credit_decision_id,contract_revision_id,signature_evidence_id,payment_plan_version_id,status,currency,total,canonical_input,canonical_hash,actor_id,correlation_id,idempotency_key) SELECT $1,tenant_id,customer_id,opportunity_id,'SOURCE-CANCELLED',quote_revision_id,quote_snapshot_id,credit_decision_id,contract_revision_id,signature_evidence_id,payment_plan_version_id,'CANCELLED',currency,total,canonical_input,canonical_hash,actor_id,$2,$3 FROM sales_orders WHERE id=$4",
        [cancelled, randomUUID(), randomUUID(), aliasSourceId],
      );
      await tx.query(
        'INSERT INTO sales_order_lines(tenant_id,sales_order_id,line_number,description,quantity,unit_price,total,quote_line_id,line_kind,item_version_id,sales_unit_code,base_unit_code,conversion_factor,base_quantity,required_at,allocated_discount) SELECT tenant_id,$1,line_number,description,quantity,unit_price,total,quote_line_id,line_kind,item_version_id,sales_unit_code,base_unit_code,conversion_factor,base_quantity,required_at,allocated_discount FROM sales_order_lines WHERE sales_order_id=$2',
        [cancelled, aliasSourceId],
      );
    });
    const count = async () =>
      (await db.query<{ n: number }>('SELECT count(*)::int n FROM mrp_demand_signals')).rows[0]?.n;
    for (const sourceId of [randomUUID(), cancelled]) {
      const before = await count();
      const correlation = randomUUID();
      await expect(
        repository.createDemand(
          { ...base, sourceType: 'SALES-ORDER', sourceId },
          context,
          correlation,
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
      expect(await count()).toBe(before);
      expect(
        (
          await db.query<{ n: number }>(
            'SELECT count(*)::int n FROM audit_events WHERE correlation_id=$1',
            [correlation],
          )
        ).rows,
      ).toEqual([{ n: 0 }]);
      expect(
        (
          await db.query<{ n: number }>(
            'SELECT count(*)::int n FROM domain_event_outbox WHERE correlation_id=$1',
            [correlation],
          )
        ).rows,
      ).toEqual([{ n: 0 }]);
    }
    // 存量别名行保持原值；完整 schema 的新行仍必须保留销售订单行来源分配。
    const legacyId = randomUUID();
    const legacySourceId = randomUUID();
    await db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO sales_orders(id,tenant_id,customer_id,opportunity_id,order_number,quote_revision_id,quote_snapshot_id,credit_decision_id,contract_revision_id,signature_evidence_id,payment_plan_version_id,status,currency,total,canonical_input,canonical_hash,actor_id,correlation_id,idempotency_key) SELECT $1,tenant_id,customer_id,opportunity_id,'SOURCE-ALIAS-LEGACY',quote_revision_id,quote_snapshot_id,credit_decision_id,contract_revision_id,signature_evidence_id,payment_plan_version_id,'RELEASED',currency,total,canonical_input,canonical_hash,actor_id,$2,$3 FROM sales_orders WHERE id=$4",
        [legacySourceId, randomUUID(), randomUUID(), sourceOrderId],
      );
      await tx.query(
        'INSERT INTO sales_order_lines(tenant_id,sales_order_id,line_number,description,quantity,unit_price,total,quote_line_id,line_kind,item_version_id,sales_unit_code,base_unit_code,conversion_factor,base_quantity,required_at,allocated_discount) SELECT tenant_id,$1,line_number,description,quantity,unit_price,total,quote_line_id,line_kind,item_version_id,sales_unit_code,base_unit_code,conversion_factor,base_quantity,required_at,allocated_discount FROM sales_order_lines WHERE sales_order_id=$2',
        [legacySourceId, sourceOrderId],
      );
    });
    const sourceLine = (
      await db.query<{ id: string; base_quantity: string; base_unit_code: string }>(
        "SELECT id,base_quantity::text,base_unit_code FROM sales_order_lines WHERE tenant_id=$1 AND sales_order_id=$2 AND line_kind='PRODUCT' AND item_version_id=$3 AND required_at='2026-03-01'::date",
        [context.actor.companyId, legacySourceId, item.id],
      )
    ).rows[0];
    if (!sourceLine) throw new Error('Exact product source line missing');
    await db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO mrp_demand_signals(id,tenant_id,item_version_id,source_type,source_id,required_at,quantity,priority,created_by,canonical_hash) VALUES($1,$2,$3,'SALES-ORDER',$4,'2026-03-01','1',100,$5,$6)",
        [
          legacyId,
          context.actor.companyId,
          item.id,
          legacySourceId,
          context.actor.employeeId,
          'a'.repeat(64),
        ],
      );
      await tx.query(
        'INSERT INTO mrp_demand_line_allocations(tenant_id,demand_signal_id,sales_order_line_id,base_quantity,base_unit_code,canonical_hash) VALUES($1,$2,$3,$4,$5,$6)',
        [
          context.actor.companyId,
          legacyId,
          sourceLine.id,
          sourceLine.base_quantity,
          sourceLine.base_unit_code,
          createHash('sha256')
            .update(
              canonicalize({
                demandSignalId: legacyId,
                salesOrderLineId: sourceLine.id,
                baseQuantity: sourceLine.base_quantity,
                baseUnitCode: sourceLine.base_unit_code,
              }),
            )
            .digest('hex'),
        ],
      );
    });
    // 既有别名记录不被归一化迁移；读回仍保留原始 source_type。
    expect(await storedType(legacyId)).toBe('SALES-ORDER');
  });

  it('TD-MFG-012: leaves prototype-named and every other non-alias source unchanged', async () => {
    const { db, context } = state();
    const item = await new PostgresManufacturingRepository(db).createItem(
      {
        sku: 'SOURCE-NON-ALIAS',
        name: 'Non-alias source',
        itemType: 'FINISHED_GOOD',
        baseUnitCode: 'M2',
        specification: {},
        effectiveAt: '2025-01-01T00:00:00Z',
        publish: true,
      },
      context,
      randomUUID(),
    );
    const repository = new PostgresMrpRepository(db);
    // 仓储本来接受任意来源字符串；HTTP 边界的编码校验仍沿用原规则，不扩词表。
    for (const sourceType of [
      'toString',
      'constructor',
      '__proto__',
      'hasOwnProperty',
      'SALES_ORDER_X',
    ]) {
      const input = {
        itemVersionId: item.id as string,
        sourceType,
        sourceId: randomUUID(),
        requiredAt: '2026-04-01',
        quantity: '1',
        priority: 100,
      };
      const created = await repository.createDemand(input, context, randomUUID());
      expect(created.sourceType).toBe(sourceType);
      expect(created.canonicalHash).toBe(
        createHash('sha256').update(canonicalize(input)).digest('hex'),
      );
      const stored = await db.query<{ source_type: string }>(
        'SELECT source_type FROM mrp_demand_signals WHERE id=$1',
        [created.id],
      );
      expect(stored.rows[0]?.source_type).toBe(sourceType);
    }
  });
});
