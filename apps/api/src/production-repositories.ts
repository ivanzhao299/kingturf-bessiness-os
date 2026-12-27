import { createHash } from 'node:crypto';
import {
  addDecimal,
  canonicalize,
  DomainError,
  normalizeDecimal,
  type Actor,
  type ScopeAnchor,
} from '@kingturf/domain';
import type { Database, SqlClient } from '@kingturf/database';
import type { DataScope, JsonObject } from '@kingturf/types';
import { writeProductionNextVersionEvidence as evidence } from './audit-outbox.ts';
import { guardRejection } from './pg-rejections.ts';
import {
  PostgresProductionReadRepository,
  PRODUCTION_ORDER_PROJECTION,
} from './production-read-repositories.ts';

type Db = SqlClient & Pick<Database, 'transaction'>;
type Context = Readonly<{
  actor: Actor;
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
}>;
const hash = (value: unknown) => createHash('sha256').update(canonicalize(value)).digest('hex');
const json = (value: unknown) => value as JsonObject;
const decimalMinor = (value: string): bigint => {
  const normalized = normalizeDecimal(value);
  const negative = normalized.startsWith('-');
  const [whole = '0', fraction = ''] = (negative ? normalized.slice(1) : normalized).split('.');
  const amount = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
  return negative ? -amount : amount;
};
const decimalFromMinor = (value: bigint): string => {
  const negative = value < 0n;
  const amount = negative ? -value : value;
  const fraction = String(amount % 1_000_000n)
    .padStart(6, '0')
    .replace(/0+$/u, '');
  return `${negative ? '-' : ''}${String(amount / 1_000_000n)}${fraction ? `.${fraction}` : ''}`;
};
const company = (context: Context) => {
  if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP'))
    throw new DomainError('forbidden', 'Production execution requires company scope');
};

// 锁与查回执分两条语句执行。READ COMMITTED 下，等待者拿锁后才能读到先前提交。
// 领料和退料共享物料表的唯一键。报工有独立的键空间。
async function executionReceipt(
  tx: SqlClient,
  kind: 'material' | 'report',
  orderId: string,
  input: Readonly<{ idempotencyKey: string }>,
  actor: Actor,
) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    `production-${kind}:${actor.companyId}:${input.idempotencyKey}`,
  ]);
  const previous = (
    await tx.query<{
      id: string;
      production_order_id: string;
      actor_id: string;
      canonical_hash: string;
      inventory_movement_id: string | null;
    }>(
      kind === 'material'
        ? `SELECT id,production_order_id,actor_id,canonical_hash,inventory_movement_id
           FROM production_material_transactions WHERE tenant_id=$1 AND idempotency_key=$2`
        : `SELECT id,production_order_id,operator_id AS actor_id,canonical_hash,NULL::uuid AS inventory_movement_id
           FROM production_operation_reports WHERE tenant_id=$1 AND idempotency_key=$2`,
      [actor.companyId, input.idempotencyKey],
    )
  ).rows[0];
  if (!previous) return null;
  if (
    previous.production_order_id !== orderId ||
    previous.actor_id !== actor.employeeId ||
    previous.canonical_hash !== hash(input)
  )
    throw new DomainError('conflict', '幂等键已用于其他提交，请核对原提交');
  // 与首次响应共用已校验的输入格式，避免数据库数值和时间回读改变回执。
  return json({
    id: previous.id,
    productionOrderId: orderId,
    ...(kind === 'material' ? { inventoryMovementId: previous.inventory_movement_id } : {}),
    ...input,
  });
}

const MATCHING_PROPOSAL_REQUIRED =
  'Production order requires a released matching production proposal';
const APPROVED_COST_REQUIRED = '工单最新成本版本尚未批准，暂不能关闭工单';
export const CLOSE_COST_REJECTIONS = {
  'production order close requires approved actual manufacturing cost': APPROVED_COST_REQUIRED,
  'production order close requires approved current actual manufacturing cost':
    APPROVED_COST_REQUIRED,
} as const;

const TRANSITION_CONFLICTS = {
  ...CLOSE_COST_REJECTIONS,
  'production order event sequence must be contiguous':
    'Production order changed before the transition was applied',
  'draft production order can only be released or cancelled':
    'Production order changed before the transition was applied',
  'released production order can only start or cancel':
    'Production order changed before the transition was applied',
  'active production order can only complete or cancel':
    'Production order changed before the transition was applied',
  'completed production order can only close':
    'Production order changed before the transition was applied',
  'closed production order is immutable':
    'Production order changed before the transition was applied',
} as const;

// U3-MFG-4：写路径（create/transition/transactMaterial/reportOperation/createOutput）
// 与 legacy list——投影常量与 additive 只读方法（listProductionOrderPage/
// findProductionOrder）见 production-read-repositories.ts，本类继承。
export class PostgresProductionRepository extends PostgresProductionReadRepository {
  public constructor(db: Db) {
    super(db);
  }

  public async list(context: Context) {
    company(context);
    return (
      await this.db.query<{ item: JsonObject }>(
        `SELECT ${PRODUCTION_ORDER_PROJECTION} item
      FROM production_orders o JOIN production_order_effective_states s ON s.tenant_id=o.tenant_id AND s.production_order_id=o.id
      JOIN manufacturing_item_versions v ON v.tenant_id=o.tenant_id AND v.id=o.item_version_id JOIN manufacturing_items i ON i.tenant_id=v.tenant_id AND i.id=v.item_id
      WHERE o.tenant_id=$1 ORDER BY o.created_at DESC`,
        [context.actor.companyId],
      )
    ).rows.map((row) => row.item);
  }

  public create(
    input: {
      orderNumber: string;
      itemVersionId: string;
      routingVersionId: string;
      mrpProposalId?: string;
      plannedQuantity: string;
      plannedStartAt: string;
      plannedDueAt: string;
      sourceReference: string;
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const payload = json(input);
      if (input.mrpProposalId) {
        // Lock before the order FK takes KEY SHARE. Read capacity in a later
        // statement so a waiter sees orders committed by the previous holder.
        const locked = await tx.query(
          'SELECT 1 FROM mrp_proposals WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
          [input.mrpProposalId, context.actor.companyId],
        );
        if (!locked.rowCount) throw new DomainError('conflict', MATCHING_PROPOSAL_REQUIRED);
      }
      const order = (
        await tx.query<{ id: string }>(
          `INSERT INTO production_orders(tenant_id,order_number,item_version_id,routing_version_id,bom_version_id,mrp_proposal_id,planned_quantity,planned_start_at,planned_due_at,source_reference,created_by,canonical_hash)
        SELECT $1,$2,$3,$4,(
          SELECT b.id FROM manufacturing_bom_versions b
          WHERE b.tenant_id=$1 AND b.product_item_version_id=$3 AND b.status='PUBLISHED' AND b.effective_at<=now()
          ORDER BY b.effective_at DESC,b.published_at DESC,b.version DESC,b.id LIMIT 1
        ),$5,$6,$7,$8,$9,$10,$11
        WHERE EXISTS(SELECT 1 FROM manufacturing_routing_versions r WHERE r.tenant_id=$1 AND r.id=$4 AND r.product_item_version_id=$3 AND r.status='PUBLISHED') RETURNING id`,
          [
            context.actor.companyId,
            input.orderNumber,
            input.itemVersionId,
            input.routingVersionId,
            input.mrpProposalId ?? null,
            input.plannedQuantity,
            input.plannedStartAt,
            input.plannedDueAt,
            input.sourceReference,
            context.actor.employeeId,
            hash(payload),
          ],
        )
      ).rows[0];
      if (!order)
        throw new DomainError(
          'conflict',
          'Production order requires a published routing for its item version',
        );
      const operations = await tx.query(
        `INSERT INTO production_order_operations(tenant_id,production_order_id,sequence,operation_code,name,work_center,setup_minutes,run_minutes_per_unit,routing_operation_id,canonical_hash)
        SELECT $1,$2::uuid,x.sequence,x.operation_code,x.name,x.work_center_code,x.setup_minutes,x.run_minutes_per_unit,x.id,encode(sha256(convert_to(concat_ws('|',$2::text,x.id::text,x.sequence::text,x.operation_code,x.work_center_code),'UTF8')),'hex')
        FROM manufacturing_routing_operations x WHERE x.tenant_id=$1 AND x.routing_version_id=$3 ORDER BY x.sequence`,
        [context.actor.companyId, order.id, input.routingVersionId],
      );
      if (!operations.rowCount)
        throw new DomainError('conflict', 'Production order requires routing operations');
      if (input.mrpProposalId) {
        const proposal = (
          await tx.query<{
            quantity: string;
            item_version_id: string;
            proposal_type: string;
            state: string;
            reserved_quantity: string;
          }>(
            `SELECT p.quantity::text,p.item_version_id,p.proposal_type,s.state,
              coalesce((SELECT sum(o.planned_quantity) FROM production_orders o JOIN production_order_effective_states os ON os.production_order_id=o.id AND os.tenant_id=o.tenant_id WHERE o.tenant_id=p.tenant_id AND o.mrp_proposal_id=p.id AND os.state<>'CANCELLED'),0)::text reserved_quantity
             FROM mrp_proposals p JOIN mrp_proposal_effective_states s ON s.proposal_id=p.id AND s.tenant_id=p.tenant_id
             WHERE p.id=$1 AND p.tenant_id=$2`,
            [input.mrpProposalId, context.actor.companyId],
          )
        ).rows[0];
        if (
          proposal?.proposal_type !== 'PRODUCTION' ||
          proposal.state !== 'RELEASED' ||
          proposal.item_version_id !== input.itemVersionId
        )
          throw new DomainError('conflict', MATCHING_PROPOSAL_REQUIRED);
        if (
          decimalMinor(proposal.reserved_quantity) + decimalMinor(input.plannedQuantity) >
          decimalMinor(proposal.quantity)
        )
          throw new DomainError(
            'conflict',
            'Production order exceeds unallocated MRP proposal quantity',
          );
        const sources = await tx.query<{
          sales_order_line_id: string;
          allocated_quantity: string;
          remaining_quantity: string;
          base_unit_code: string;
        }>(
          `SELECT a.sales_order_line_id,a.allocated_quantity::text,l.base_unit_code,
             greatest(0,a.allocated_quantity-coalesce((SELECT sum(x.base_quantity) FROM production_order_line_allocations x JOIN production_orders xo ON xo.id=x.production_order_id AND xo.tenant_id=x.tenant_id JOIN production_order_effective_states xs ON xs.production_order_id=xo.id AND xs.tenant_id=xo.tenant_id WHERE x.tenant_id=a.tenant_id AND x.sales_order_line_id=a.sales_order_line_id AND xo.mrp_proposal_id=a.proposal_id AND xs.state<>'CANCELLED'),0))::text remaining_quantity
           FROM mrp_proposal_line_allocations a JOIN sales_order_lines l ON l.id=a.sales_order_line_id AND l.tenant_id=a.tenant_id
           WHERE a.tenant_id=$1 AND a.proposal_id=$2 AND l.item_version_id=$3 AND l.base_unit_code=(SELECT i.base_unit_code FROM manufacturing_item_versions v JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id WHERE v.id=$3 AND v.tenant_id=$1)
           ORDER BY l.line_number,l.id FOR UPDATE OF l`,
          [context.actor.companyId, input.mrpProposalId, input.itemVersionId],
        );
        let remaining = decimalMinor(input.plannedQuantity);
        for (const source of sources.rows) {
          const available = decimalMinor(source.remaining_quantity);
          const reserved = remaining < available ? remaining : available;
          if (reserved <= 0n) continue;
          const quantity = decimalFromMinor(reserved);
          await tx.query(
            `INSERT INTO production_order_line_allocations(tenant_id,production_order_id,sales_order_line_id,base_quantity,base_unit_code,canonical_hash)
             VALUES($1,$2,$3,$4,$5,$6)`,
            [
              context.actor.companyId,
              order.id,
              source.sales_order_line_id,
              quantity,
              source.base_unit_code,
              hash({
                productionOrderId: order.id,
                salesOrderLineId: source.sales_order_line_id,
                quantity,
              }),
            ],
          );
          remaining = decimalMinor(addDecimal(decimalFromMinor(remaining), `-${quantity}`));
        }
      }
      await tx.query(
        `INSERT INTO production_order_events(tenant_id,production_order_id,sequence,state,reason,evidence,actor_id,correlation_id,idempotency_key,canonical_hash) VALUES($1,$2,1,'DRAFT','Production order created',$3,$4,$5,$6,$7)`,
        [
          context.actor.companyId,
          order.id,
          payload,
          context.actor.employeeId,
          correlationId,
          `${input.sourceReference}:draft`,
          hash({ ...input, state: 'DRAFT' }),
        ],
      );
      const result = json({
        id: order.id,
        state: 'DRAFT',
        operationCount: operations.rowCount,
        ...input,
      });
      await evidence(tx, 'production-order.created', order.id, context, correlationId, result);
      return result;
    });
  }

  public transition(
    id: string,
    state: 'RELEASED' | 'IN_PROGRESS' | 'COMPLETED' | 'CLOSED' | 'CANCELLED',
    input: { reason: string; evidence: JsonObject; idempotencyKey: string },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const tenantId = context.actor.companyId;
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `production-order-transition:${tenantId}:${input.idempotencyKey}`,
      ]);
      const previous = (
        await tx.query<{
          id: string;
          production_order_id: string;
          state: string;
          sequence: number;
          reason: string;
          evidence: JsonObject;
          actor_id: string;
          idempotency_key: string;
        }>(
          `SELECT id,production_order_id,state,sequence,reason,evidence,actor_id,idempotency_key
           FROM production_order_events WHERE tenant_id=$1 AND idempotency_key=$2`,
          [tenantId, input.idempotencyKey],
        )
      ).rows[0];
      if (previous) {
        if (
          previous.production_order_id !== id ||
          previous.state !== state ||
          previous.reason !== input.reason ||
          canonicalize(previous.evidence) !== canonicalize(input.evidence) ||
          previous.actor_id !== context.actor.employeeId
        )
          throw new DomainError(
            'conflict',
            'Idempotency key is bound to another production transition',
          );
        return {
          id,
          state,
          sequence: previous.sequence,
          reason: previous.reason,
          evidence: previous.evidence,
          idempotencyKey: previous.idempotency_key,
          receiptId: previous.id,
        };
      }
      const current = (
        await tx.query<{ sequence: number }>(
          `SELECT sequence FROM production_order_effective_states WHERE tenant_id=$1 AND production_order_id=$2`,
          [context.actor.companyId, id],
        )
      ).rows[0];
      if (!current) throw new DomainError('not_found', 'Production order not found');
      const payload = json({ id, state, sequence: current.sequence + 1, ...input });
      let event: { id: string } | undefined;
      try {
        event = (
          await tx.query<{ id: string }>(
            `INSERT INTO production_order_events(tenant_id,production_order_id,sequence,state,reason,evidence,actor_id,correlation_id,idempotency_key,canonical_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
            [
              context.actor.companyId,
              id,
              current.sequence + 1,
              state,
              input.reason,
              input.evidence,
              context.actor.employeeId,
              correlationId,
              input.idempotencyKey,
              hash(payload),
            ],
          )
        ).rows[0];
      } catch (error: unknown) {
        const conflict = guardRejection(error, TRANSITION_CONFLICTS);
        if (conflict !== null) throw new DomainError('conflict', conflict);
        throw error;
      }
      if (!event) throw new Error('Production order event insert failed');
      await evidence(
        tx,
        `production-order.${state.toLowerCase()}`,
        id,
        context,
        correlationId,
        payload,
      );
      return { ...payload, receiptId: event.id };
    });
  }

  // TD-MFG-010（MFG-5）：领料前置校验——批次物料必须属于工单 BOM。判定与迁移 0086 触发器
  // validate_production_execution_entry 里的 bom_component 同一口径（旧工单沿用已发布版本并集，
  // 新工单按冻结版本）；此前只有触发器把关，抛出的 P0001 到接口是 500，现在回
  // 带业务提示的 409。只接管触发器因 BOM 原因拒绝的这一种情形，其余一律维持原有路径：
  // - 退料由触发器按累计领用量把关（BOM 改版后退回此前领出的旧组件仍是合法写入）；
  // - 工单在本租户内不存在、跨租户、或尚未放行 / 已完成时不做判断——触发器先查工单状态，
  //   那些情形的主因提示仍由触发器给出；
  // - 判定结果形状意外时不拦，数据库触发器是权威，会再次把关。
  // 全部参数化，不拼接输入。
  private async assertIssueComponent(
    tx: SqlClient,
    orderId: string,
    itemVersionId: string,
    companyId: string,
  ): Promise<void> {
    const state = (
      await tx.query<{ active: boolean | null; component: boolean | null }>(
        `SELECT EXISTS(SELECT 1 FROM production_orders o JOIN production_order_effective_states s ON s.tenant_id=o.tenant_id AND s.production_order_id=o.id WHERE o.tenant_id=$1 AND o.id=$2 AND s.state IN('RELEASED','IN_PROGRESS')) active,
        EXISTS(SELECT 1 FROM production_orders o
        JOIN manufacturing_bom_versions b ON b.tenant_id=o.tenant_id AND b.product_item_version_id=o.item_version_id AND b.status='PUBLISHED'
        JOIN manufacturing_bom_lines l ON l.tenant_id=b.tenant_id AND l.bom_version_id=b.id
        WHERE o.tenant_id=$1 AND o.id=$2 AND (o.bom_version_id IS NULL OR b.id=o.bom_version_id)
          AND l.component_item_version_id=$3) component`,
        [companyId, orderId, itemVersionId],
      )
    ).rows[0];
    if (state?.active === true && state.component === false)
      throw new DomainError('conflict', '该批次物料不属于工单 BOM');
  }

  public transactMaterial(
    id: string,
    input: {
      transactionType: 'ISSUE' | 'RETURN';
      itemVersionId: string;
      lotId: string;
      locationId: string;
      quantity: string;
      reason: string;
      occurredAt: string;
      idempotencyKey: string;
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const receipt = await executionReceipt(tx, 'material', id, input, context.actor);
      if (receipt) return receipt;
      if (input.transactionType === 'ISSUE')
        await this.assertIssueComponent(tx, id, input.itemVersionId, context.actor.companyId);
      const movementType = input.transactionType;
      const delta = input.transactionType === 'ISSUE' ? `-${input.quantity}` : input.quantity;
      const movement = (
        await tx.query<{ id: string }>(
          `INSERT INTO inventory_movements(tenant_id,movement_type,item_version_id,lot_id,location_id,quantity_delta,occurred_at,source_type,source_id,canonical_hash,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,'PRODUCTION_ORDER',$8,$9,$10,$11) RETURNING id`,
          [
            context.actor.companyId,
            movementType,
            input.itemVersionId,
            input.lotId,
            input.locationId,
            delta,
            input.occurredAt,
            id,
            hash({ id, ...input }),
            context.actor.employeeId,
            correlationId,
          ],
        )
      ).rows[0];
      if (!movement) throw new Error('Inventory movement insert failed');
      const row = (
        await tx.query<{ id: string }>(
          `INSERT INTO production_material_transactions(tenant_id,production_order_id,transaction_type,item_version_id,lot_id,location_id,quantity,inventory_movement_id,reason,actor_id,correlation_id,idempotency_key,occurred_at,canonical_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
          [
            context.actor.companyId,
            id,
            input.transactionType,
            input.itemVersionId,
            input.lotId,
            input.locationId,
            input.quantity,
            movement.id,
            input.reason,
            context.actor.employeeId,
            correlationId,
            input.idempotencyKey,
            input.occurredAt,
            hash(input),
          ],
        )
      ).rows[0];
      if (!row) throw new Error('Material transaction insert failed');
      const result = json({
        id: row.id,
        productionOrderId: id,
        inventoryMovementId: movement.id,
        ...input,
      });
      await evidence(tx, 'production-order.material-posted', id, context, correlationId, result);
      return result;
    });
  }

  public reportOperation(
    id: string,
    input: {
      operationId: string;
      goodQuantity: string;
      scrapQuantity: string;
      laborMinutes: string;
      machineMinutes: string;
      startedAt: string;
      completedAt: string;
      notes: string;
      idempotencyKey: string;
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const receipt = await executionReceipt(tx, 'report', id, input, context.actor);
      if (receipt) return receipt;
      const row = (
        await tx.query<{ id: string }>(
          `INSERT INTO production_operation_reports(tenant_id,production_order_id,production_order_operation_id,good_quantity,scrap_quantity,labor_minutes,machine_minutes,started_at,completed_at,operator_id,notes,idempotency_key,correlation_id,canonical_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
          [
            context.actor.companyId,
            id,
            input.operationId,
            input.goodQuantity,
            input.scrapQuantity,
            input.laborMinutes,
            input.machineMinutes,
            input.startedAt,
            input.completedAt,
            context.actor.employeeId,
            input.notes,
            input.idempotencyKey,
            correlationId,
            hash(input),
          ],
        )
      ).rows[0];
      if (!row) throw new Error('Operation report insert failed');
      const result = json({ id: row.id, productionOrderId: id, ...input });
      await evidence(tx, 'production-order.operation-reported', id, context, correlationId, result);
      return result;
    });
  }

  public createOutput(
    id: string,
    input: {
      operationReportId: string;
      itemVersionId: string;
      rollNumber: string;
      lotNumber: string;
      salesOrderLineId?: string;
      locationId: string;
      quantity: string;
      manufacturedAt: string;
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const rollId = (await tx.query<{ id: string }>('SELECT gen_random_uuid() id')).rows[0]?.id;
      if (!rollId) throw new Error('Finished roll identifier generation failed');
      const allocation = input.salesOrderLineId
        ? (
            await tx.query<{
              sales_order_line_id: string;
              base_quantity: string;
              base_unit_code: string;
            }>(
              `SELECT a.sales_order_line_id,a.base_quantity::text,a.base_unit_code
           FROM production_order_line_allocations a
           JOIN sales_order_lines l ON l.tenant_id=a.tenant_id AND l.id=a.sales_order_line_id
          WHERE a.tenant_id=$1 AND a.production_order_id=$2 AND a.sales_order_line_id=$3
            AND l.item_version_id=$4 AND l.line_kind='PRODUCT'
          FOR UPDATE OF l,a`,
              [context.actor.companyId, id, input.salesOrderLineId, input.itemVersionId],
            )
          ).rows[0]
        : undefined;
      const hasOrderAllocations =
        (
          await tx.query<{ exists: boolean }>(
            'SELECT EXISTS(SELECT 1 FROM production_order_line_allocations WHERE tenant_id=$1 AND production_order_id=$2) exists',
            [context.actor.companyId, id],
          )
        ).rows[0]?.exists === true;
      if (hasOrderAllocations && !input.salesOrderLineId)
        throw new DomainError(
          'invalid_request',
          'Select the sales order line for this finished roll',
        );
      if (input.salesOrderLineId && !allocation)
        throw new DomainError(
          'conflict',
          'Finished roll requires an allocated sales order line for this work order',
        );
      const fits = allocation
        ? (
            await tx.query<{ fits: boolean }>(
              `SELECT $4::numeric <= least(
           l.base_quantity-coalesce((SELECT sum(x.allocated_quantity) FROM production_roll_line_allocations x WHERE x.tenant_id=a.tenant_id AND x.sales_order_line_id=a.sales_order_line_id),0),
           a.base_quantity-coalesce((SELECT sum(x.allocated_quantity) FROM production_roll_line_allocations x WHERE x.tenant_id=a.tenant_id AND x.production_order_id=a.production_order_id AND x.sales_order_line_id=a.sales_order_line_id),0)
         ) fits
           FROM production_order_line_allocations a JOIN sales_order_lines l ON l.tenant_id=a.tenant_id AND l.id=a.sales_order_line_id
          WHERE a.tenant_id=$1 AND a.production_order_id=$2 AND a.sales_order_line_id=$3`,
              [context.actor.companyId, id, input.salesOrderLineId, input.quantity],
            )
          ).rows[0]?.fits
        : true;
      if (!fits)
        throw new DomainError(
          'conflict',
          'Finished roll exceeds remaining quantity on the selected sales order line',
        );
      const lot = (
        await tx.query<{ id: string }>(
          `INSERT INTO inventory_lots(tenant_id,lot_number,item_version_id,manufactured_at,quality_status)
           VALUES($1,$2,$3,$4,'QUARANTINE') RETURNING id`,
          [context.actor.companyId, input.lotNumber, input.itemVersionId, input.manufacturedAt],
        )
      ).rows[0];
      if (!lot) throw new Error('Finished lot insert failed');
      const movement = (
        await tx.query<{ id: string }>(
          `INSERT INTO inventory_movements(tenant_id,movement_type,item_version_id,lot_id,location_id,quantity_delta,occurred_at,source_type,source_id,canonical_hash,actor_id,correlation_id)
           VALUES($1,'ADJUSTMENT_IN',$2,$3,$4,$5,now(),'PRODUCTION_ROLL',$6,$7,$8,$9) RETURNING id`,
          [
            context.actor.companyId,
            input.itemVersionId,
            lot.id,
            input.locationId,
            input.quantity,
            rollId,
            hash({ id, rollId, ...input }),
            context.actor.employeeId,
            correlationId,
          ],
        )
      ).rows[0];
      if (!movement) throw new Error('Finished inventory receipt failed');
      await tx.query(
        `INSERT INTO production_rolls(id,tenant_id,roll_number,production_order_id,operation_report_id,item_version_id,lot_id,quantity,inventory_movement_id,canonical_hash)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          rollId,
          context.actor.companyId,
          input.rollNumber,
          id,
          input.operationReportId,
          input.itemVersionId,
          lot.id,
          input.quantity,
          movement.id,
          hash({ id, rollId, lotId: lot.id, movementId: movement.id, ...input }),
        ],
      );
      if (allocation)
        await tx.query(
          `INSERT INTO production_roll_line_allocations(tenant_id,production_roll_id,production_order_id,sales_order_line_id,allocated_quantity,base_unit_code,canonical_hash)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [
            context.actor.companyId,
            rollId,
            id,
            allocation.sales_order_line_id,
            input.quantity,
            allocation.base_unit_code,
            hash({
              productionOrderId: id,
              productionRollId: rollId,
              salesOrderLineId: allocation.sales_order_line_id,
              quantity: input.quantity,
              baseUnitCode: allocation.base_unit_code,
            }),
          ],
        );
      const result = json({
        id: rollId,
        productionOrderId: id,
        lotId: lot.id,
        ...(allocation ? { salesOrderLineId: allocation.sales_order_line_id } : {}),
        inventoryMovementId: movement.id,
        qualityStatus: 'QUARANTINE',
        ...input,
      });
      await evidence(tx, 'production-order.output-received', id, context, correlationId, result);
      return result;
    });
  }
}
