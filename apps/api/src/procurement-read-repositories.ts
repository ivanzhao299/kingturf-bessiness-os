// U3-PROC-1..3（ADR-0015）：供应链域 additive 只读仓储（自 procurement-repositories
// 拆分——G1 ≤800 行纪律；方法体与投影 SQL 逐字节迁移，行为守恒）。写路径仍留在
// procurement-repositories.ts（PostgresProcurementRepository 继承本类）。
import { DomainError, type Actor, type ScopeAnchor } from '@kingturf/domain';
import type { Database, SqlClient } from '@kingturf/database';
import type { DataScope, JsonObject } from '@kingturf/types';

export type Db = SqlClient & Pick<Database, 'transaction'>;
export type Context = Readonly<{
  actor: Actor;
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
}>;
export type PurchaseProposalSource = Readonly<{
  id: string;
  number: string;
  itemVersionId: string;
  sku: string;
  itemName: string;
  quantity: string;
  unitCode: string;
  requiredAt: string;
}>;
export const company = (context: Context) => {
  if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP'))
    throw new DomainError('forbidden', 'Procurement and inventory require company scope');
};
export const json = (value: unknown) => value as JsonObject;

// U3-PROC-1：供应商行投影（to_jsonb 蛇形键 + qualifications 聚合）——list 与
// additive 分页/单行只读共用同一片段（字节一致，行为守恒）。
export const SUPPLIER_ITEM_PROJECTION = `to_jsonb(s)||jsonb_build_object('qualifications',coalesce((SELECT jsonb_agg(to_jsonb(q)||jsonb_build_object('sku',i.sku,'itemName',i.name,'itemVersion',v.version) ORDER BY q.created_at DESC) FROM supplier_item_qualifications q JOIN manufacturing_item_versions v ON v.id=q.item_version_id AND v.tenant_id=q.tenant_id JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id WHERE q.supplier_id=s.id AND q.tenant_id=s.tenant_id),'[]'::jsonb))`;

// U3-PROC-1（ADR-0015）：供应商分页只读过滤器——limit 缺省=全量（legacy list 无
// LIMIT，行为守恒）；cursor=supplier_number keyset（(tenant_id,supplier_number)
// 唯一，排序键 ORDER BY s.supplier_number 与 list 一致）；status 筛选枚举同表约束。
export type SupplierPageFilter = Readonly<{
  limit?: number;
  cursor?: string;
  status?: 'ACTIVE' | 'ON_HOLD' | 'INACTIVE';
}>;
export type SupplierPage = Readonly<{ items: readonly JsonObject[]; nextCursor: string | null }>;

// U3-PROC-2：RFQ 行投影（to_jsonb 蛇形键 + lines 聚合）——list 与 additive 只读
// 共用同一片段（字节一致，行为守恒）。
export const RFQ_ITEM_PROJECTION = `to_jsonb(r)||jsonb_build_object('lines',coalesce((SELECT jsonb_agg(to_jsonb(l)||jsonb_build_object('sku',i.sku,'itemName',i.name) ORDER BY l.line_number) FROM procurement_rfq_lines l JOIN manufacturing_item_versions v ON v.id=l.item_version_id AND v.tenant_id=l.tenant_id JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id WHERE l.rfq_id=r.id AND l.tenant_id=r.tenant_id),'[]'::jsonb))`;

// U3-PROC-2（ADR-0015）：RFQ 列表过滤器——status 枚举同 procurement_document_status；
// legacy 列表无 LIMIT/筛选，全量语义保持（filter 为空时与 list('rfqs') 逐字节一致）。
export type RfqListFilter = Readonly<{
  status?: 'DRAFT' | 'ISSUED' | 'PARTIALLY_RECEIVED' | 'RECEIVED' | 'CANCELLED';
}>;

// U3-PROC-4：收货单行投影（to_jsonb 蛇形键 + poNumber + lines 批次/库位聚合）——
// list 与 additive 只读共用同一片段（字节一致，行为守恒）。
export const GOODS_RECEIPT_ITEM_PROJECTION = `to_jsonb(g)||jsonb_build_object('poNumber',p.po_number,'lines',coalesce((SELECT jsonb_agg(to_jsonb(l)||jsonb_build_object('lotNumber',lot.lot_number,'locationCode',loc.code,'sku',i.sku) ORDER BY l.id) FROM goods_receipt_lines l JOIN inventory_lots lot ON lot.id=l.lot_id AND lot.tenant_id=l.tenant_id JOIN inventory_locations loc ON loc.id=l.location_id AND loc.tenant_id=l.tenant_id JOIN purchase_order_lines pol ON pol.id=l.purchase_order_line_id AND pol.tenant_id=l.tenant_id JOIN manufacturing_item_versions v ON v.id=pol.item_version_id AND v.tenant_id=pol.tenant_id JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id WHERE l.goods_receipt_id=g.id AND l.tenant_id=g.tenant_id),'[]'::jsonb))`;

// U3-PROC-3：采购单行投影（to_jsonb 蛇形键 + supplierName + lines 含 receivedQuantity
// 聚合）——list 与 additive 只读共用同一片段（字节一致，行为守恒）。
export const PURCHASE_ORDER_ITEM_PROJECTION = `to_jsonb(p)||jsonb_build_object('supplierName',s.name,'lines',coalesce((SELECT jsonb_agg(to_jsonb(l)||jsonb_build_object('sku',i.sku,'itemName',i.name,'receivedQuantity',coalesce((SELECT sum(grl.quantity) FROM goods_receipt_lines grl WHERE grl.purchase_order_line_id=l.id AND grl.tenant_id=l.tenant_id),0),'shortClosedQuantity',coalesce((SELECT sum(sc.closed_quantity) FROM purchase_order_line_short_closures sc WHERE sc.purchase_order_line_id=l.id AND sc.tenant_id=l.tenant_id),0),'openQuantity',l.quantity-coalesce((SELECT sum(grl.quantity) FROM goods_receipt_lines grl WHERE grl.purchase_order_line_id=l.id AND grl.tenant_id=l.tenant_id),0)-coalesce((SELECT sum(sc.closed_quantity) FROM purchase_order_line_short_closures sc WHERE sc.purchase_order_line_id=l.id AND sc.tenant_id=l.tenant_id),0),'mrpAllocations',coalesce((SELECT jsonb_agg(to_jsonb(a)||jsonb_build_object('sourceSalesOrderNumber',o.order_number,'sourceSalesOrderLineNumber',sl.line_number,'sourceSalesQuantity',sl.quantity,'sourceSalesUnitCode',sl.sales_unit_code,'sourceBaseQuantity',sl.base_quantity,'sourceBaseUnitCode',sl.base_unit_code,'sourceRequiredAt',sl.required_at,'mrpTrace',pa.trace) ORDER BY sl.line_number,a.id) FROM purchase_order_mrp_source_allocations a LEFT JOIN mrp_proposal_line_allocations pa ON pa.id=a.mrp_proposal_line_allocation_id AND pa.tenant_id=a.tenant_id LEFT JOIN sales_order_lines sl ON sl.id=a.sales_order_line_id AND sl.tenant_id=a.tenant_id LEFT JOIN sales_orders o ON o.id=sl.sales_order_id AND o.tenant_id=sl.tenant_id WHERE a.tenant_id=l.tenant_id AND a.purchase_order_line_id=l.id),'[]'::jsonb)) ORDER BY l.line_number) FROM purchase_order_lines l JOIN manufacturing_item_versions v ON v.id=l.item_version_id AND v.tenant_id=l.tenant_id JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id WHERE l.purchase_order_id=p.id AND l.tenant_id=p.tenant_id),'[]'::jsonb))`;

export class PostgresProcurementReadRepository {
  public constructor(protected readonly db: Db) {}

  // Buyer-safe MRP source picker: fixed projection, one tenant, released purchase
  // proposals with positive transferable quantity. No MRP explanation, demand,
  // customer, quote, or proposal event data is read or returned.
  public async listPurchaseProposalSources(context: Context, query?: string) {
    company(context);
    const keyword = query?.trim() ?? null;
    const result = await this.db.query<PurchaseProposalSource>(
      `SELECT p.id,r.run_number number,p.item_version_id "itemVersionId",i.sku,i.name "itemName",
       GREATEST(CASE WHEN EXISTS(
         SELECT 1 FROM mrp_proposal_line_allocations source
         WHERE source.tenant_id=p.tenant_id AND source.proposal_id=p.id
       ) THEN LEAST(p.quantity-proposal_usage.active_quantity,source_capacity.available_quantity)
       ELSE p.quantity-proposal_usage.active_quantity END,0)::text quantity,
       i.base_unit_code "unitCode",to_char(p.due_at,'YYYY-MM-DD') "requiredAt"
FROM mrp_proposals p
JOIN mrp_proposal_effective_states state ON state.tenant_id=p.tenant_id AND state.proposal_id=p.id
JOIN mrp_runs r ON r.tenant_id=p.tenant_id AND r.id=p.mrp_run_id
JOIN manufacturing_item_versions v ON v.tenant_id=p.tenant_id AND v.id=p.item_version_id
JOIN manufacturing_items i ON i.tenant_id=v.tenant_id AND i.id=v.item_id
LEFT JOIN LATERAL(
  SELECT coalesce(sum(a.allocated_quantity-coalesce(releases.quantity,0)),0) active_quantity
  FROM purchase_order_line_mrp_allocations a
  LEFT JOIN LATERAL(
    SELECT sum(x.released_quantity) quantity FROM purchase_order_line_mrp_releases x
    WHERE x.tenant_id=a.tenant_id AND x.purchase_order_line_mrp_allocation_id=a.id
  ) releases ON true
  WHERE a.tenant_id=p.tenant_id AND a.mrp_proposal_id=p.id
) proposal_usage ON true
LEFT JOIN LATERAL(
  SELECT coalesce(sum(source.allocated_quantity-coalesce(source_usage.active_quantity,0)),0) available_quantity
  FROM mrp_proposal_line_allocations source
  LEFT JOIN LATERAL(
    SELECT coalesce(sum(a.allocated_quantity-coalesce(releases.quantity,0)),0) active_quantity
    FROM purchase_order_line_mrp_allocations a
    LEFT JOIN LATERAL(
      SELECT sum(x.released_quantity) quantity FROM purchase_order_line_mrp_releases x
      WHERE x.tenant_id=a.tenant_id AND x.purchase_order_line_mrp_allocation_id=a.id
    ) releases ON true
    WHERE a.tenant_id=source.tenant_id AND a.mrp_proposal_line_allocation_id=source.id
  ) source_usage ON true
  WHERE source.tenant_id=p.tenant_id AND source.proposal_id=p.id
) source_capacity ON true
WHERE p.tenant_id=$1 AND p.proposal_type='PURCHASE' AND state.state='RELEASED'
  AND GREATEST(CASE WHEN EXISTS(
    SELECT 1 FROM mrp_proposal_line_allocations source
    WHERE source.tenant_id=p.tenant_id AND source.proposal_id=p.id
  ) THEN LEAST(p.quantity-proposal_usage.active_quantity,source_capacity.available_quantity)
  ELSE p.quantity-proposal_usage.active_quantity END,0)>0
  AND ($2::text IS NULL OR position(lower($2) in lower(r.run_number))>0
    OR position(lower($2) in lower(i.sku))>0 OR position(lower($2) in lower(i.name))>0
    OR position(lower($2) in lower(p.id::text))>0)
ORDER BY p.due_at,r.run_number,i.sku,p.id
LIMIT 21`,
      [context.actor.companyId, keyword],
    );
    return {
      items: result.rows.slice(0, 20),
      hasMore: result.rows.length > 20,
    };
  }

  // TD-MFG-013：MRP 派生信息只在路由取得 mrp:read 的公司级、未裁字段授权后查询。
  // 引用自身属于采购单；建议编号沿既有工单表单口径为 UUID，不生成新的业务编号。
  public async withMrpOrigins(
    items: readonly JsonObject[],
    context: Context,
  ): Promise<readonly JsonObject[]> {
    company(context);
    const ids = items
      .map((item) => item.mrp_proposal_id)
      .filter((id): id is string => typeof id === 'string');
    if (!ids.length) return items;
    const origins = await this.db.query<{ id: string; mrp_run_id: string }>(
      'SELECT id,mrp_run_id FROM mrp_proposals WHERE tenant_id=$1 AND id=ANY($2::uuid[])',
      [context.actor.companyId, ids],
    );
    const byId = new Map(origins.rows.map((row) => [row.id, row]));
    return items.map((item) => {
      const origin =
        typeof item.mrp_proposal_id === 'string' ? byId.get(item.mrp_proposal_id) : undefined;
      return origin
        ? { ...item, mrpProposalNumber: origin.id, mrp_run_id: origin.mrp_run_id }
        : item;
    });
  }

  // TD-PROC-022：库存来源只需工单 ID/编号；复用库存公司范围门，不读取完整生产聚合。
  // 候选状态与原 workOrderChoices 一致，排序沿 legacy 工单列表 created_at DESC。
  public async listInventoryMovementSources(context: Context) {
    company(context);
    const result = await this.db.query<{ value: string; label: string }>(
      `SELECT o.id AS value,o.order_number AS label
       FROM production_orders o
       JOIN production_order_effective_states s ON s.tenant_id=o.tenant_id AND s.production_order_id=o.id
       JOIN manufacturing_item_versions v ON v.tenant_id=o.tenant_id AND v.id=o.item_version_id
       JOIN manufacturing_items i ON i.tenant_id=v.tenant_id AND i.id=v.item_id
       WHERE o.tenant_id=$1 AND s.state IN('DRAFT','RELEASED','IN_PROGRESS') ORDER BY o.created_at DESC`,
      [context.actor.companyId],
    );
    return result.rows;
  }

  // U3-PROC-1（ADR-0015）：供应商 keyset cursor 分页只读（additive）——投影与排序
  // 键（supplier_number）与 list('suppliers') 一致；无 limit 时全量（nextCursor
  // 恒 null——默认路径与 legacy 逐字节一致），显式 limit 才启用分页窗口。
  public async listSupplierPage(
    context: Context,
    filter: SupplierPageFilter,
  ): Promise<SupplierPage> {
    company(context);
    const values: unknown[] = [context.actor.companyId];
    const add = (value: unknown): string => {
      values.push(value);
      return `$${String(values.length)}`;
    };
    const clauses: string[] = [];
    if (filter.status !== undefined) clauses.push(`s.status=${add(filter.status)}`);
    // (tenant_id,supplier_number) 唯一——键集游标可直接比较文本，无需回表子查询。
    if (filter.cursor !== undefined) clauses.push(`s.supplier_number>${add(filter.cursor)}`);
    let limitClause = '';
    let limit: number | null = null;
    if (filter.limit !== undefined) {
      limit = Math.min(Math.max(filter.limit, 1), 500);
      values.push(limit + 1);
      limitClause = ` LIMIT $${String(values.length)}`;
    }
    const rows = (
      await this.db.query<{ item: JsonObject }>(
        `SELECT ${SUPPLIER_ITEM_PROJECTION} item FROM suppliers s WHERE s.tenant_id=$1${clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : ''} ORDER BY s.supplier_number${limitClause}`,
        values,
      )
    ).rows;
    const items = (limit === null ? rows : rows.slice(0, limit)).map((row) => row.item);
    const last = limit === null ? null : rows.length > limit ? items[limit - 1] : null;
    return {
      items,
      nextCursor: typeof last?.supplier_number === 'string' ? last.supplier_number : null,
    };
  }

  // U3-PROC-1（ADR-0015）：供应商单行只读（additive；list 同投影单行）。
  public async findSupplier(id: string, context: Context): Promise<JsonObject | null> {
    company(context);
    const row = (
      await this.db.query<{ item: JsonObject }>(
        `SELECT ${SUPPLIER_ITEM_PROJECTION} item FROM suppliers s WHERE s.tenant_id=$1 AND s.id=$2`,
        [context.actor.companyId, id],
      )
    ).rows[0];
    return row?.item ?? null;
  }

  // U3-PROC-2（ADR-0015）：RFQ 列表只读（additive）——投影/排序键（created_at DESC）
  // 与 list('rfqs') 一致；filter 为空时 items 与 legacy 全量逐字节一致，status 筛选
  // 参数化；页对象形态（nextCursor 恒 null——legacy 无 LIMIT，无分页窗口）。
  public async listRfqs(
    context: Context,
    filter: RfqListFilter,
  ): Promise<Readonly<{ items: readonly JsonObject[]; nextCursor: null }>> {
    company(context);
    const values: unknown[] = [context.actor.companyId];
    let statusClause = '';
    if (filter.status !== undefined) {
      values.push(filter.status);
      statusClause = ` AND r.status=$2`;
    }
    return {
      items: (
        await this.db.query<{ item: JsonObject }>(
          `SELECT ${RFQ_ITEM_PROJECTION} item FROM procurement_rfqs r WHERE r.tenant_id=$1${statusClause} ORDER BY r.created_at DESC`,
          values,
        )
      ).rows.map((row) => row.item),
      nextCursor: null,
    };
  }

  // U3-PROC-2（ADR-0015）：RFQ 详情只读（additive）——根行（list 同投影字段）+
  // 行项（同 lines 聚合）+ 报价对比（quotes：报价头 + 逐行单价/承诺日/MOQ，
  // 供比价呈现；supplier_quote_lines.unit_price 经 additive 只读暴露）。
  public async findRfq(id: string, context: Context): Promise<JsonObject | null> {
    company(context);
    const row = (
      await this.db.query<{ item: JsonObject }>(
        `SELECT to_jsonb(r)
          ||jsonb_build_object('lines',coalesce((SELECT jsonb_agg(to_jsonb(l)||jsonb_build_object('sku',i.sku,'itemName',i.name) ORDER BY l.line_number) FROM procurement_rfq_lines l JOIN manufacturing_item_versions v ON v.id=l.item_version_id AND v.tenant_id=l.tenant_id JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id WHERE l.rfq_id=r.id AND l.tenant_id=r.tenant_id),'[]'::jsonb))
          ||jsonb_build_object('quotes',coalesce((SELECT jsonb_agg(to_jsonb(q)||jsonb_build_object('supplierName',s.name,'lines',coalesce((SELECT jsonb_agg(to_jsonb(l)||jsonb_build_object('lineNumber',rl.line_number,'sku',i.sku) ORDER BY l.id) FROM supplier_quote_lines l JOIN procurement_rfq_lines rl ON rl.id=l.rfq_line_id AND rl.tenant_id=l.tenant_id JOIN manufacturing_item_versions v ON v.id=rl.item_version_id AND v.tenant_id=rl.tenant_id JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id WHERE l.supplier_quote_id=q.id AND l.tenant_id=q.tenant_id),'[]'::jsonb)) ORDER BY q.received_at) FROM supplier_quotes q JOIN suppliers s ON s.id=q.supplier_id AND s.tenant_id=q.tenant_id WHERE q.rfq_id=r.id AND q.tenant_id=r.tenant_id),'[]'::jsonb)) item
        FROM procurement_rfqs r WHERE r.tenant_id=$1 AND r.id=$2`,
        [context.actor.companyId, id],
      )
    ).rows[0];
    return row?.item ?? null;
  }

  // U3-PROC-3（ADR-0015）：采购单列表只读（additive）——投影/排序键（created_at DESC）
  // 与 list('orders') 一致；filter 为空时 items 与 legacy 全量逐字节一致，status 筛选
  // 参数化；页对象形态（nextCursor 恒 null——legacy 无 LIMIT，无分页窗口）。
  public async listPurchaseOrders(
    context: Context,
    filter: RfqListFilter,
  ): Promise<Readonly<{ items: readonly JsonObject[]; nextCursor: null }>> {
    company(context);
    const values: unknown[] = [context.actor.companyId];
    let statusClause = '';
    if (filter.status !== undefined) {
      values.push(filter.status);
      statusClause = ` AND p.status=$2`;
    }
    return {
      items: (
        await this.db.query<{ item: JsonObject }>(
          `SELECT ${PURCHASE_ORDER_ITEM_PROJECTION} item FROM purchase_orders p JOIN suppliers s ON s.id=p.supplier_id AND s.tenant_id=p.tenant_id WHERE p.tenant_id=$1${statusClause} ORDER BY p.created_at DESC`,
          values,
        )
      ).rows.map((row) => row.item),
      nextCursor: null,
    };
  }

  // U3-PROC-3（ADR-0015）：采购单详情只读（additive）——根行（list 同投影字段）+
  // 行项（含 receivedQuantity 收货状态）+ 关联收货单（收货进度：批次/库位/数量）。
  public async findPurchaseOrder(id: string, context: Context): Promise<JsonObject | null> {
    company(context);
    const row = (
      await this.db.query<{ item: JsonObject }>(
        `SELECT ${PURCHASE_ORDER_ITEM_PROJECTION}
          ||jsonb_build_object('receipts',coalesce((SELECT jsonb_agg(to_jsonb(g)||jsonb_build_object('lines',coalesce((SELECT jsonb_agg(to_jsonb(l)||jsonb_build_object('lotNumber',lot.lot_number,'locationCode',loc.code,'sku',i.sku) ORDER BY l.id) FROM goods_receipt_lines l JOIN inventory_lots lot ON lot.id=l.lot_id AND lot.tenant_id=l.tenant_id JOIN inventory_locations loc ON loc.id=l.location_id AND loc.tenant_id=l.tenant_id JOIN purchase_order_lines pol ON pol.id=l.purchase_order_line_id AND pol.tenant_id=l.tenant_id JOIN manufacturing_item_versions v ON v.id=pol.item_version_id AND v.tenant_id=pol.tenant_id JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id WHERE l.goods_receipt_id=g.id AND l.tenant_id=g.tenant_id),'[]'::jsonb)) ORDER BY g.received_at) FROM goods_receipts g WHERE g.purchase_order_id=p.id AND g.tenant_id=p.tenant_id),'[]'::jsonb)) item
        FROM purchase_orders p JOIN suppliers s ON s.id=p.supplier_id AND s.tenant_id=p.tenant_id WHERE p.tenant_id=$1 AND p.id=$2`,
        [context.actor.companyId, id],
      )
    ).rows[0];
    return row?.item ?? null;
  }

  // U3-PROC-4（ADR-0015）：收货单列表只读（additive）——投影/排序键（received_at DESC）
  // 与 list('receipts') 一致，页对象形态（收货单不可变事实，无筛选/分页窗口）。
  public async listGoodsReceipts(
    context: Context,
  ): Promise<Readonly<{ items: readonly JsonObject[]; nextCursor: null }>> {
    company(context);
    return {
      items: (
        await this.db.query<{ item: JsonObject }>(
          `SELECT ${GOODS_RECEIPT_ITEM_PROJECTION} item FROM goods_receipts g JOIN purchase_orders p ON p.id=g.purchase_order_id AND p.tenant_id=g.tenant_id WHERE g.tenant_id=$1 ORDER BY g.received_at DESC`,
          [context.actor.companyId],
        )
      ).rows.map((row) => row.item),
      nextCursor: null,
    };
  }

  // U3-PROC-4（ADR-0015）：收货单详情只读（additive）——根行（list 同投影字段）+
  // 批次行项（lot/location/sku/quantity）+ 关联采购单数量核对（poNumber/status/
  // 行项 quantity vs receivedQuantity）。
  public async findGoodsReceipt(id: string, context: Context): Promise<JsonObject | null> {
    company(context);
    const row = (
      await this.db.query<{ item: JsonObject }>(
        `SELECT to_jsonb(g)
          ||jsonb_build_object('poNumber',p.po_number,'poStatus',p.status,'lines',coalesce((SELECT jsonb_agg(to_jsonb(l)||jsonb_build_object('lotNumber',lot.lot_number,'locationCode',loc.code,'sku',i.sku) ORDER BY l.id) FROM goods_receipt_lines l JOIN inventory_lots lot ON lot.id=l.lot_id AND lot.tenant_id=l.tenant_id JOIN inventory_locations loc ON loc.id=l.location_id AND loc.tenant_id=l.tenant_id JOIN purchase_order_lines pol ON pol.id=l.purchase_order_line_id AND pol.tenant_id=l.tenant_id JOIN manufacturing_item_versions v ON v.id=pol.item_version_id AND v.tenant_id=pol.tenant_id JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id WHERE l.goods_receipt_id=g.id AND l.tenant_id=g.tenant_id),'[]'::jsonb))
          ||jsonb_build_object('purchaseOrder',jsonb_build_object('id',p.id,'poNumber',p.po_number,'status',p.status,'lines',coalesce((SELECT jsonb_agg(to_jsonb(pol)||jsonb_build_object('sku',i.sku,'itemName',i.name,'quantity',pol.quantity,'receivedQuantity',coalesce((SELECT sum(grl.quantity) FROM goods_receipt_lines grl WHERE grl.purchase_order_line_id=pol.id AND grl.tenant_id=pol.tenant_id),0)) ORDER BY pol.line_number) FROM purchase_order_lines pol JOIN manufacturing_item_versions v ON v.id=pol.item_version_id AND v.tenant_id=pol.tenant_id JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id WHERE pol.purchase_order_id=p.id AND pol.tenant_id=p.tenant_id),'[]'::jsonb))) item
        FROM goods_receipts g JOIN purchase_orders p ON p.id=g.purchase_order_id AND p.tenant_id=g.tenant_id WHERE g.tenant_id=$1 AND g.id=$2`,
        [context.actor.companyId, id],
      )
    ).rows[0];
    return row?.item ?? null;
  }
}
