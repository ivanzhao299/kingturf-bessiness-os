// PG2：采购单写路径的语句与守卫。自 procurement-repositories.ts 移出——那个文件已到结构门禁的
// 800 行上限，本批要在采购单的写路径上加东西（TD-PROC-016 签发前校验供应商状态、TD-MFG-013
// 引用计划建议），所以把采购单的写语句收到这个模块；PostgresProcurementRepository 的对应方法
// 委托到这里。语句、载荷与证据逐字不变（行为守恒）。
import { createHash } from 'node:crypto';
import { canonicalize, DomainError } from '@kingturf/domain';
import type { SqlClient } from '@kingturf/database';
import type { JsonObject } from '@kingturf/types';
import { writeFixedVersionOneEvidence as evidence } from './audit-outbox.ts';
import {
  lockCommercialCommand,
  replayCommercialCommandAfterLock,
  retainCommercialCommand,
} from './command-results.ts';
import { company, json, type Context, type Db } from './procurement-read-repositories.ts';

const hash = (value: unknown) => createHash('sha256').update(canonicalize(value)).digest('hex');

const PURCHASE_PROPOSAL_SOURCE_CAPACITY_SQL = `SELECT source.id,source.sales_order_line_id,source.proposal_unit_code,
source.allocated_quantity::text,coalesce(res.active_reserved,0)::text active_quantity
FROM mrp_proposal_line_allocations source
LEFT JOIN LATERAL(
SELECT sum(a.allocated_quantity-coalesce(r.released,0)) active_reserved
FROM purchase_order_line_mrp_allocations a
LEFT JOIN LATERAL(
SELECT sum(x.released_quantity) released FROM purchase_order_line_mrp_releases x
WHERE x.tenant_id=a.tenant_id AND x.purchase_order_line_mrp_allocation_id=a.id
) r ON true
WHERE a.tenant_id=source.tenant_id AND a.mrp_proposal_line_allocation_id=source.id
) res ON true
WHERE source.tenant_id=$1 AND source.proposal_id=$2
ORDER BY (SELECT l.line_number FROM sales_order_lines l
WHERE l.id=source.sales_order_line_id AND l.tenant_id=source.tenant_id),source.sales_order_line_id
FOR UPDATE OF source`;

const PURCHASE_PROPOSAL_CAPACITY_SQL = `SELECT p.quantity::text,
coalesce((SELECT sum(a.allocated_quantity-coalesce(r.released,0))
FROM purchase_order_line_mrp_allocations a
LEFT JOIN LATERAL(
SELECT sum(x.released_quantity) released FROM purchase_order_line_mrp_releases x
WHERE x.tenant_id=a.tenant_id AND x.purchase_order_line_mrp_allocation_id=a.id
) r ON true
WHERE a.tenant_id=p.tenant_id AND a.mrp_proposal_id=p.id),0)::text reserved
FROM mrp_proposals p WHERE p.id=$1 AND p.tenant_id=$2 FOR UPDATE`;

// TD-MFG-013：沿用工单建单时写建议引用的机制；新增引用只接受本租户的采购类建议。
export async function assertPurchaseProposal(
  tx: SqlClient,
  id: string | undefined,
  context: Context,
) {
  if (id === undefined) return;
  const found = await tx.query<{
    id: string;
    quantity: string;
    item_version_id: string;
    due_at: string;
  }>(
    `SELECT p.id,p.quantity::text,p.item_version_id,to_char(p.due_at,'YYYY-MM-DD') due_at
     FROM mrp_proposals p
     JOIN mrp_proposal_effective_states state ON state.tenant_id=p.tenant_id AND state.proposal_id=p.id
     WHERE p.id=$1 AND p.tenant_id=$2 AND p.proposal_type='PURCHASE' AND state.state='RELEASED'
     FOR UPDATE OF p`,
    [id, context.actor.companyId],
  );
  const proposal = found.rows[0];
  if (!proposal)
    throw new DomainError('conflict', '来源建议必须是本公司的已释放采购类物料需求建议');
  return proposal;
}

const decimalMicros = (value: string): bigint => {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/u.exec(value);
  if (!match) throw new DomainError('conflict', '采购数量必须是最多六位小数的正数');
  return BigInt(match[1] ?? '0') * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0') || '0');
};
const microsDecimal = (value: bigint): string =>
  `${(value / 1_000_000n).toString()}.${String(value % 1_000_000n).padStart(6, '0')}`;

/** Persist the exact proposal capacity consumed by one PO line, preserving exploded sales-line provenance. */
export async function allocatePurchaseOrderLineMrpCapacity(
  tx: SqlClient,
  input: Readonly<{ proposalId: string; lineId: string; itemVersionId: string; quantity: string }>,
  context: Context,
) {
  const sources = await tx.query<{
    id: string;
    sales_order_line_id: string;
    proposal_unit_code: string;
    allocated_quantity: string;
    active_quantity: string;
  }>(PURCHASE_PROPOSAL_SOURCE_CAPACITY_SQL, [context.actor.companyId, input.proposalId]);
  const proposalCapacity = await tx.query<{ quantity: string; reserved: string }>(
    PURCHASE_PROPOSAL_CAPACITY_SQL,
    [input.proposalId, context.actor.companyId],
  );
  const proposal = proposalCapacity.rows[0];
  if (!proposal) throw new DomainError('conflict', '来源建议已失效，请重新计算物料需求');
  const requested = decimalMicros(input.quantity);
  const proposalRemaining = decimalMicros(proposal.quantity) - decimalMicros(proposal.reserved);
  if (requested <= 0n || requested > proposalRemaining)
    throw new DomainError('conflict', '采购数量超过来源建议的剩余可采购量');

  if (sources.rows.length === 0) {
    const unit = await tx.query<{ code: string }>(
      `SELECT i.base_unit_code code FROM manufacturing_item_versions v
        JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id
       WHERE v.id=$1 AND v.tenant_id=$2`,
      [input.itemVersionId, context.actor.companyId],
    );
    const unitCode = unit.rows[0]?.code;
    if (!unitCode) throw new DomainError('conflict', '采购物料单位不可用');
    await tx.query(
      `INSERT INTO purchase_order_line_mrp_allocations(
         tenant_id,purchase_order_line_id,mrp_proposal_id,allocated_quantity,proposal_unit_code,canonical_hash)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [
        context.actor.companyId,
        input.lineId,
        input.proposalId,
        input.quantity,
        unitCode,
        hash({
          lineId: input.lineId,
          proposalId: input.proposalId,
          quantity: input.quantity,
          unitCode,
        }),
      ],
    );
    return;
  }

  let remaining = requested;
  for (const source of sources.rows) {
    if (remaining === 0n) break;
    const free = decimalMicros(source.allocated_quantity) - decimalMicros(source.active_quantity);
    if (free <= 0n) continue;
    const allocated = free < remaining ? free : remaining;
    await tx.query(
      `INSERT INTO purchase_order_line_mrp_allocations(
         tenant_id,purchase_order_line_id,mrp_proposal_id,mrp_proposal_line_allocation_id,
         sales_order_line_id,allocated_quantity,proposal_unit_code,canonical_hash)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        context.actor.companyId,
        input.lineId,
        input.proposalId,
        source.id,
        source.sales_order_line_id,
        microsDecimal(allocated),
        source.proposal_unit_code,
        hash({
          lineId: input.lineId,
          proposalId: input.proposalId,
          sourceId: source.id,
          salesOrderLineId: source.sales_order_line_id,
          quantity: microsDecimal(allocated),
          unitCode: source.proposal_unit_code,
        }),
      ],
    );
    remaining -= allocated;
  }
  if (remaining > 0n)
    throw new DomainError('conflict', '来源销售订单行的建议数量已被其他采购单占用');
}

const SUPPLIER_LABELS: Readonly<Record<string, string>> = {
  ACTIVE: '已启用',
  ON_HOLD: '暂停',
  INACTIVE: '已停用',
};

// TD-PROC-016：与签发共用同一事务并锁住供应商行。setSupplierStatus 的 FOR UPDATE 与本锁互斥，
// 所以状态校验到采购单签发提交之间，供应商不能被另一笔事务暂停或停用。
// 供应商采用 NO KEY UPDATE：与 status 更新互斥，但兼容并发建单外键的 KEY SHARE，避免双建单锁升级死锁。
// 采购单自身仍用 FOR UPDATE 排他锁；不改查询/写入顺序、载荷或证据。
export async function lockActivePurchaseSupplier(tx: SqlClient, id: string, context: Context) {
  const supplier = (
    await tx.query<{ status: string }>(
      `SELECT s.status FROM suppliers s JOIN purchase_orders p ON p.supplier_id=s.id AND p.tenant_id=s.tenant_id
       WHERE p.id=$1 AND p.tenant_id=$2 AND p.status='DRAFT' FOR NO KEY UPDATE OF s FOR UPDATE OF p`,
      [id, context.actor.companyId],
    )
  ).rows[0];
  if (!supplier) throw new DomainError('not_found', 'Draft purchase-order not found');
  if (supplier.status !== 'ACTIVE')
    throw new DomainError(
      'conflict',
      `供应商当前为「${SUPPLIER_LABELS[supplier.status] ?? supplier.status}」，不能签发采购订单；请恢复为已启用后重试`,
    );
}

export function issueDraftPurchaseOrder(
  db: Db,
  id: string,
  context: Context,
  correlationId: string,
) {
  return db.transaction(async (tx) => {
    company(context);
    await lockActivePurchaseSupplier(tx, id, context);
    await tx.query(
      "UPDATE purchase_orders SET status='ISSUED',ordered_at=now() WHERE id=$1 AND tenant_id=$2 AND status='DRAFT'",
      [id, context.actor.companyId],
    );
    const result = json({ id, status: 'ISSUED' });
    await evidence(
      tx,
      'purchase-order.issued',
      'purchase-order',
      id,
      context,
      correlationId,
      result,
    );
    return result;
  });
}

// U3-PROC-3（ADR-0015）：采购单取消写路径（additive；主协调 U3-PROC-3 指令
// 「PUT 审批/发布」状态流转授权的合法迁移之一）——DRAFT/ISSUED → CANCELLED；
// PARTIALLY_RECEIVED/RECEIVED 已入收货状态机不开放取消；独立审批层缺失登记
// TD-PROC-003（schema 无 APPROVED 状态值，如需独立审批须迁移另批）。
export async function cancelOpenPurchaseOrder(
  db: Db,
  id: string,
  context: Context,
  correlationId: string,
) {
  return db.transaction(async (tx) => {
    company(context);
    const row = (
      await tx.query<{ id: string }>(
        `UPDATE purchase_orders SET status='CANCELLED' WHERE id=$1 AND tenant_id=$2 AND status IN('DRAFT','ISSUED') RETURNING id`,
        [id, context.actor.companyId],
      )
    ).rows[0];
    if (!row) throw new DomainError('not_found', 'Open purchase order not found');
    const result = json({ id, status: 'CANCELLED' });
    await evidence(
      tx,
      'purchase-order.cancelled',
      'purchase-order',
      id,
      context,
      correlationId,
      result,
    );
    return result;
  });
}

// Short-close one PO line's exact unreceived remainder. Receipt and short-close serialize
// on the purchase order and line; 0084 repeats the invariant in database triggers.
export function closeShortPurchaseOrderLine(
  db: Db,
  input: {
    purchaseOrderId: string;
    purchaseOrderLineId: string;
    reason: string;
    idempotencyKey: string;
  },
  context: Context,
  correlationId: string,
) {
  return db.transaction(async (tx) => {
    company(context);
    const tenantId = context.actor.companyId;
    const identity = {
      type: 'purchase-order-line.short-close',
      subjectId: input.purchaseOrderLineId,
      actorId: context.actor.employeeId,
      requestHash: hash({
        purchaseOrderId: input.purchaseOrderId,
        purchaseOrderLineId: input.purchaseOrderLineId,
        reason: input.reason,
      }),
    };
    await lockCommercialCommand(tx, tenantId, input.idempotencyKey);
    const replay = await replayCommercialCommandAfterLock<JsonObject>(
      tx,
      tenantId,
      input.idempotencyKey,
      identity,
    );
    if (replay) return replay;
    const order = (
      await tx.query<{ status: string }>(
        `SELECT status FROM purchase_orders WHERE id=$1 AND tenant_id=$2 AND status IN('ISSUED','PARTIALLY_RECEIVED') FOR UPDATE`,
        [input.purchaseOrderId, tenantId],
      )
    ).rows[0];
    if (!order)
      throw new DomainError('conflict', 'Short close requires an open issued purchase order');
    const line = (
      await tx.query<{
        quantity: string;
        received: string;
        closed: string;
        has_open_quantity: boolean;
      }>(
        `SELECT l.quantity::text,coalesce(r.quantity,0)::text received,coalesce(c.quantity,0)::text closed, l.quantity>coalesce(r.quantity,0)+coalesce(c.quantity,0) has_open_quantity
       FROM purchase_order_lines l
       LEFT JOIN LATERAL(SELECT sum(x.quantity) quantity FROM goods_receipt_lines x WHERE x.tenant_id=l.tenant_id AND x.purchase_order_line_id=l.id) r ON true
       LEFT JOIN LATERAL(SELECT sum(x.closed_quantity) quantity FROM purchase_order_line_short_closures x WHERE x.tenant_id=l.tenant_id AND x.purchase_order_line_id=l.id) c ON true
       WHERE l.id=$1 AND l.purchase_order_id=$2 AND l.tenant_id=$3 FOR UPDATE OF l`,
        [input.purchaseOrderLineId, input.purchaseOrderId, tenantId],
      )
    ).rows[0];
    if (!line) throw new DomainError('not_found', 'Open purchase order line not found');
    if (!line.has_open_quantity)
      throw new DomainError('conflict', 'Purchase order line has no remaining quantity to close');
    const inserted = (
      await tx.query<{ id: string; closed_quantity: string }>(
        `INSERT INTO purchase_order_line_short_closures(tenant_id,purchase_order_id,purchase_order_line_id,closed_quantity,reason,actor_id,correlation_id,idempotency_key,canonical_hash)
       VALUES($1,$2,$3,$4::numeric-$5::numeric-$6::numeric,$7,$8,$9,$10,$11) RETURNING id,closed_quantity::text`,
        [
          tenantId,
          input.purchaseOrderId,
          input.purchaseOrderLineId,
          line.quantity,
          line.received,
          line.closed,
          input.reason,
          context.actor.employeeId,
          correlationId,
          input.idempotencyKey,
          identity.requestHash,
        ],
      )
    ).rows[0];
    if (!inserted)
      throw new DomainError('conflict', 'Purchase order line has no remaining quantity to close');
    const open = await tx.query(
      `SELECT 1 FROM purchase_order_lines l WHERE l.purchase_order_id=$1 AND l.tenant_id=$2
       AND l.quantity>coalesce((SELECT sum(r.quantity) FROM goods_receipt_lines r WHERE r.purchase_order_line_id=l.id AND r.tenant_id=l.tenant_id),0)
        +coalesce((SELECT sum(c.closed_quantity) FROM purchase_order_line_short_closures c WHERE c.purchase_order_line_id=l.id AND c.tenant_id=l.tenant_id),0) LIMIT 1`,
      [input.purchaseOrderId, tenantId],
    );
    const status = open.rowCount
      ? order.status === 'PARTIALLY_RECEIVED'
        ? 'PARTIALLY_RECEIVED'
        : 'ISSUED'
      : 'RECEIVED';
    if (status !== order.status)
      await tx.query('UPDATE purchase_orders SET status=$1 WHERE id=$2 AND tenant_id=$3', [
        status,
        input.purchaseOrderId,
        tenantId,
      ]);
    const result = json({
      id: inserted.id,
      purchaseOrderId: input.purchaseOrderId,
      purchaseOrderLineId: input.purchaseOrderLineId,
      closedQuantity: inserted.closed_quantity,
      status,
      reason: input.reason,
    });
    await evidence(
      tx,
      'purchase-order-line.short-closed',
      'purchase-order-line',
      input.purchaseOrderLineId,
      context,
      correlationId,
      result,
    );
    await retainCommercialCommand(tx, tenantId, input.idempotencyKey, identity, result);
    return result;
  });
}
