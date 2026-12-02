import { DomainError, type Actor, type ScopeAnchor } from '@kingturf/domain';
import type { SqlClient } from '@kingturf/database';
import { recordScopeSql } from './scope-sql.ts';
import type { DataScope, JsonObject } from '@kingturf/types';

export type ShipmentReadContext = Readonly<{
  actor: Actor;
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
}>;
export const requireShipmentCompany = (context: ShipmentReadContext) => {
  if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP'))
    throw new DomainError('forbidden', 'Shipment operations require company scope');
};

const SHIPMENT_RELEASE_SELECT = `SELECT to_jsonb(r)||jsonb_build_object('state',s.state,'orderNumber',o.order_number,'productionOrderNumber',p.order_number,'lotNumber',l.lot_number,
        'events',coalesce((SELECT jsonb_agg(to_jsonb(e) ORDER BY e.sequence) FROM shipment_release_events e WHERE e.tenant_id=r.tenant_id AND e.release_request_id=r.id),'[]'::jsonb),
        'warehouseIssues',coalesce((SELECT jsonb_agg(to_jsonb(wi)||jsonb_build_object('state',ws.state,'inventoryMovement',(SELECT to_jsonb(m) FROM inventory_movements m WHERE m.tenant_id=wi.tenant_id AND m.source_type='WAREHOUSE_ISSUE' AND m.source_id=wi.id AND m.movement_type='ISSUE')) ORDER BY wi.created_at) FROM warehouse_issues wi JOIN warehouse_issue_effective_states ws ON ws.tenant_id=wi.tenant_id AND ws.warehouse_issue_id=wi.id WHERE wi.tenant_id=r.tenant_id AND wi.release_request_id=r.id),'[]'::jsonb),
        'shipments',coalesce((SELECT jsonb_agg(to_jsonb(sh)||jsonb_build_object('state',ss.state,'events',coalesce((SELECT jsonb_agg(to_jsonb(se) ORDER BY se.sequence) FROM shipment_events se WHERE se.tenant_id=sh.tenant_id AND se.shipment_id=sh.id),'[]'::jsonb),'returns',coalesce((SELECT jsonb_agg(to_jsonb(ret)||jsonb_build_object('state',rs.state,'returnLotNumber',rl.lot_number,'returnLotQuality',rq.quality_status,'inventoryMovement',(SELECT to_jsonb(m) FROM inventory_movements m WHERE m.tenant_id=ret.tenant_id AND m.source_type='SHIPMENT_RETURN' AND m.source_id=ret.id AND m.movement_type='RETURN'),'putawayMovements',coalesce((SELECT jsonb_agg(to_jsonb(pm)||jsonb_build_object('locationCode',pl.code) ORDER BY pm.movement_type) FROM inventory_movements pm JOIN inventory_locations pl ON pl.tenant_id=pm.tenant_id AND pl.id=pm.location_id WHERE pm.tenant_id=ret.tenant_id AND pm.source_type='SHIPMENT_RETURN_PUTAWAY' AND pm.source_id=ret.id),'[]'::jsonb)) ORDER BY ret.created_at) FROM shipment_return_receipts ret JOIN shipment_return_effective_states rs ON rs.tenant_id=ret.tenant_id AND rs.return_receipt_id=ret.id JOIN inventory_lots rl ON rl.tenant_id=ret.tenant_id AND rl.id=ret.return_lot_id JOIN inventory_lot_effective_quality rq ON rq.tenant_id=rl.tenant_id AND rq.lot_id=rl.id WHERE ret.tenant_id=sh.tenant_id AND ret.shipment_id=sh.id),'[]'::jsonb)) ORDER BY sh.created_at) FROM shipments sh JOIN shipment_effective_states ss ON ss.tenant_id=sh.tenant_id AND ss.shipment_id=sh.id WHERE sh.tenant_id=r.tenant_id AND sh.release_request_id=r.id),'[]'::jsonb)) item
        FROM shipment_release_requests r JOIN shipment_release_effective_states s ON s.tenant_id=r.tenant_id AND s.release_request_id=r.id
        JOIN sales_orders o ON o.tenant_id=r.tenant_id AND o.id=r.sales_order_id JOIN production_orders p ON p.tenant_id=r.tenant_id AND p.id=r.production_order_id
        JOIN inventory_lots l ON l.tenant_id=r.tenant_id AND l.id=r.finished_lot_id WHERE r.tenant_id=$1`;

export type ShipmentPageFilter = Readonly<{
  limit: number;
  state?: string;
  query?: string;
  cursor?: string;
}>;
export type ShipmentSourceFilter = Readonly<{
  limit: number;
  query?: string;
  cursorLineId?: string;
  cursorRollId?: string;
}>;

export class PostgresShipmentReadRepository {
  public constructor(private readonly readDb: SqlClient) {}

  public async getOrderPaymentGate(
    orderId: string,
    dueEvent: 'ORDER_RELEASE' | 'SHIPMENT',
    context: ShipmentReadContext,
  ): Promise<JsonObject> {
    const secured = recordScopeSql(context.scopes, context.anchors, context.actor, 'c', 3);
    const result = await this.readDb.query<{ gate: JsonObject }>(
      `SELECT shipment_payment_gate($1,$2,$3) gate
       FROM sales_orders o JOIN customers c ON c.tenant_id=o.tenant_id AND c.id=o.customer_id
       WHERE o.tenant_id=$1 AND o.id=$2 AND ${secured.sql}`,
      [context.actor.companyId, orderId, dueEvent, ...secured.values],
    );
    const gate = result.rows[0]?.gate;
    if (!gate) throw new DomainError('not_found', 'Sales order not found');
    return gate;
  }

  public async listShipmentRequestSources(
    filter: ShipmentSourceFilter,
    context: ShipmentReadContext,
  ) {
    requireShipmentCompany(context);
    const { rows } = await this.readDb.query<{ item: JsonObject }>(
      `SELECT jsonb_build_object('salesOrderId',o.id,'salesOrderNumber',o.order_number,'salesOrderLineId',l.id,'lineDescription',l.description,'lineKind',l.line_kind,'itemVersionId',l.item_version_id,'baseQuantity',l.base_quantity,'salesUnitCode',l.sales_unit_code,'baseUnitCode',l.base_unit_code,'conversionFactor',l.conversion_factor,'productionOrderId',p.id,'productionOrderNumber',p.order_number,'productionRollId',r.id,'finishedLotId',r.lot_id,'rollNumber',r.roll_number,'lotNumber',lot.lot_number,'quantity',r.quantity,'sku',i.sku,'itemName',i.name) item
       FROM sales_order_lines l JOIN sales_orders o ON o.tenant_id=l.tenant_id AND o.id=l.sales_order_id
       JOIN production_roll_line_allocations ra ON ra.tenant_id=l.tenant_id AND ra.sales_order_line_id=l.id
       JOIN production_order_line_allocations a ON a.tenant_id=ra.tenant_id AND a.production_order_id=ra.production_order_id AND a.sales_order_line_id=ra.sales_order_line_id
       JOIN production_orders p ON p.tenant_id=a.tenant_id AND p.id=a.production_order_id AND p.item_version_id=l.item_version_id
       JOIN production_order_effective_states ps ON ps.tenant_id=p.tenant_id AND ps.production_order_id=p.id AND ps.state IN('COMPLETED','CLOSED')
       JOIN production_rolls r ON r.tenant_id=ra.tenant_id AND r.id=ra.production_roll_id AND r.production_order_id=p.id AND r.item_version_id=p.item_version_id
       JOIN inventory_lots lot ON lot.tenant_id=r.tenant_id AND lot.id=r.lot_id AND lot.item_version_id=r.item_version_id
       JOIN inventory_lot_effective_quality q ON q.tenant_id=lot.tenant_id AND q.lot_id=lot.id AND q.quality_status='RELEASED'
       JOIN manufacturing_item_versions iv ON iv.tenant_id=l.tenant_id AND iv.id=l.item_version_id
       JOIN manufacturing_items i ON i.tenant_id=iv.tenant_id AND i.id=iv.item_id
       JOIN production_cost_current_runs c ON c.tenant_id=p.tenant_id AND c.production_order_id=p.id AND c.state='APPROVED' AND c.bom_version_id IS NOT DISTINCT FROM c.order_bom_version_id
       WHERE l.tenant_id=$1 AND l.line_kind='PRODUCT' AND o.status='RELEASED'
         AND EXISTS(SELECT 1 FROM contract_signature_evidence e WHERE e.tenant_id=o.tenant_id AND e.id=o.signature_evidence_id)
         AND EXISTS(SELECT 1 FROM effective_credit_decisions cd WHERE cd.tenant_id=o.tenant_id AND cd.id=o.credit_decision_id AND cd.effective_status='APPROVED' AND cd.valid_until>now())
         AND NOT EXISTS(SELECT 1 FROM ar_documents d JOIN ar_open_item_balances b ON b.tenant_id=d.tenant_id AND b.ar_document_id=d.id WHERE d.tenant_id=o.tenant_id AND d.sales_order_id=o.id AND d.document_type<>'CREDIT_NOTE' AND b.due_at<now() AND b.remaining_amount>0)
         AND shipment_payment_gate_ok(o.tenant_id,o.id,'ORDER_RELEASE')
         AND r.quantity=ra.allocated_quantity
         AND (SELECT coalesce(sum(x.quantity),0) FROM inventory_balances x WHERE x.tenant_id=r.tenant_id AND x.lot_id=r.lot_id)>=r.quantity
         AND NOT EXISTS(SELECT 1 FROM shipment_release_requests sr JOIN shipment_release_effective_states ss ON ss.tenant_id=sr.tenant_id AND ss.release_request_id=sr.id WHERE sr.tenant_id=r.tenant_id AND sr.production_roll_id=r.id AND ss.state IN('RELEASED','READY','APPROVED','EXCEPTION_PENDING'))
         AND (SELECT coalesce(sum(sr.requested_quantity),0) FROM shipment_release_requests sr JOIN shipment_release_effective_states ss ON ss.tenant_id=sr.tenant_id AND ss.release_request_id=sr.id WHERE sr.tenant_id=l.tenant_id AND sr.sales_order_line_id=l.id AND ss.state='RELEASED') < l.base_quantity
         AND ($2::text IS NULL OR strpos(lower(concat_ws(' ',o.order_number,l.description,p.order_number,r.roll_number,lot.lot_number,i.sku,i.name)),lower($2))>0)
         AND ($3::uuid IS NULL OR (l.id,r.id)>($3::uuid,$4::uuid))
       ORDER BY l.id,r.id LIMIT $5`,
      [
        context.actor.companyId,
        filter.query ?? null,
        filter.cursorLineId ?? null,
        filter.cursorRollId ?? null,
        filter.limit + 1,
      ],
    );
    const page = rows.slice(0, filter.limit);
    const last = page.at(-1)?.item;
    return {
      items: page.map(({ item }) => item),
      nextCursor:
        rows.length > filter.limit &&
        last &&
        typeof last.salesOrderLineId === 'string' &&
        typeof last.productionRollId === 'string'
          ? `${last.salesOrderLineId}:${last.productionRollId}`
          : null,
    };
  }

  public async listWarehouseIssueLocations(releaseRequestId: string, context: ShipmentReadContext) {
    requireShipmentCompany(context);
    const { rows } = await this.readDb.query<{ item: JsonObject }>(
      `SELECT jsonb_build_object('id',loc.id,'code',loc.code,'name',loc.name,'availableQuantity',b.quantity::text) item
       FROM shipment_release_requests r
       JOIN shipment_release_effective_states rs ON rs.tenant_id=r.tenant_id AND rs.release_request_id=r.id AND rs.state='RELEASED'
       JOIN inventory_balances b ON b.tenant_id=r.tenant_id AND b.lot_id=r.finished_lot_id AND b.quantity>=r.requested_quantity
       JOIN inventory_locations loc ON loc.tenant_id=b.tenant_id AND loc.id=b.location_id
       WHERE r.tenant_id=$1 AND r.id=$2 ORDER BY loc.code,loc.id`,
      [context.actor.companyId, releaseRequestId],
    );
    return rows.map(({ item }) => item);
  }

  public async listShipmentReturnLocations(context: ShipmentReadContext) {
    requireShipmentCompany(context);
    const { rows } = await this.readDb.query<{ item: JsonObject }>(
      `SELECT jsonb_build_object('id',id,'code',code,'name',name) item
       FROM inventory_locations WHERE tenant_id=$1 AND active AND location_type='QUARANTINE'
       ORDER BY code,id`,
      [context.actor.companyId],
    );
    return rows.map(({ item }) => item);
  }

  public async listShipmentReturnPutawayLocations(context: ShipmentReadContext) {
    requireShipmentCompany(context);
    const { rows } = await this.readDb.query<{ item: JsonObject }>(
      `SELECT jsonb_build_object('id',id,'code',code,'name',name) item
       FROM inventory_locations WHERE tenant_id=$1 AND active AND location_type='STORAGE'
       ORDER BY code,id`,
      [context.actor.companyId],
    );
    return rows.map(({ item }) => item);
  }

  public async listShipmentReturnSources(
    filter: { limit: number; query?: string; cursor?: string },
    context: ShipmentReadContext,
  ) {
    requireShipmentCompany(context);
    const { rows } = await this.readDb.query<{ item: JsonObject & { id: string } }>(
      `SELECT jsonb_build_object('id',r.id,'returnReceiptId',r.id,'returnNumber',r.return_number,'shipmentId',r.shipment_id,'shipmentNumber',sh.shipment_number,'returnLotId',r.return_lot_id,'lotNumber',l.lot_number,'itemVersionId',r.item_version_id,'itemName',i.name,'sku',i.sku,'quantity',r.quantity::text,'sourceType','SHIPMENT_RETURN') item
       FROM shipment_return_receipts r JOIN shipment_return_effective_states s ON s.tenant_id=r.tenant_id AND s.return_receipt_id=r.id AND s.state='RECEIVED'
       JOIN shipments sh ON sh.tenant_id=r.tenant_id AND sh.id=r.shipment_id
       JOIN inventory_lots l ON l.tenant_id=r.tenant_id AND l.id=r.return_lot_id
       JOIN manufacturing_item_versions iv ON iv.tenant_id=r.tenant_id AND iv.id=r.item_version_id
       JOIN manufacturing_items i ON i.tenant_id=iv.tenant_id AND i.id=iv.item_id
       WHERE r.tenant_id=$1 AND l.quality_status='QUARANTINE'
         AND ($2::text IS NULL OR strpos(lower(concat_ws(' ',r.return_number,sh.shipment_number,l.lot_number,i.sku,i.name)),lower($2))>0)
         AND ($3::uuid IS NULL OR r.id>$3::uuid)
       ORDER BY r.id LIMIT $4`,
      [context.actor.companyId, filter.query ?? null, filter.cursor ?? null, filter.limit + 1],
    );
    const page = rows.slice(0, filter.limit);
    return {
      items: page.map(({ item }) => item),
      nextCursor: rows.length > filter.limit ? (page.at(-1)?.item.id ?? null) : null,
    };
  }

  public async list(context: ShipmentReadContext) {
    requireShipmentCompany(context);
    const { rows } = await this.readDb.query<{ item: JsonObject }>(
      `${SHIPMENT_RELEASE_SELECT} ORDER BY r.created_at DESC`,
      [context.actor.companyId],
    );
    return rows.map(({ item }) => item);
  }

  public async listShipmentPage(filter: ShipmentPageFilter, context: ShipmentReadContext) {
    requireShipmentCompany(context);
    const { rows } = await this.readDb.query<{ item: JsonObject }>(
      `${SHIPMENT_RELEASE_SELECT}
       AND ($2::text IS NULL OR s.state::text=$2)
       AND ($3::text IS NULL OR strpos(lower(concat_ws(' ',r.request_number,o.order_number,p.order_number,l.lot_number)),lower($3))>0)
       AND ($4::uuid IS NULL OR (r.created_at,r.id) < (SELECT c.created_at,c.id
         FROM shipment_release_requests c WHERE c.tenant_id=$1 AND c.id=$4::uuid))
       ORDER BY r.created_at DESC,r.id DESC LIMIT $5`,
      [
        context.actor.companyId,
        filter.state ?? null,
        filter.query ?? null,
        filter.cursor ?? null,
        filter.limit + 1,
      ],
    );
    const items = rows.slice(0, filter.limit).map(({ item }) => item);
    const cursor = items.at(-1)?.id;
    return {
      items,
      nextCursor: rows.length > filter.limit && typeof cursor === 'string' ? cursor : null,
    };
  }

  public async findShipmentRelease(id: string, context: ShipmentReadContext) {
    requireShipmentCompany(context);
    const { rows } = await this.readDb.query<{ item: JsonObject }>(
      `${SHIPMENT_RELEASE_SELECT} AND r.id=$2`,
      [context.actor.companyId, id],
    );
    return rows[0]?.item ?? null;
  }

  public async shipmentCounts(context: ShipmentReadContext) {
    requireShipmentCompany(context);
    const { rows } = await this.readDb.query<{
      requests: string;
      exceptions: string;
      released: string;
      delivered: string;
    }>(
      `SELECT count(*)::text AS requests,
         count(*) FILTER (WHERE state='EXCEPTION_PENDING')::text AS exceptions,
         count(*) FILTER (WHERE state='RELEASED')::text AS released,
         (SELECT count(*)::text FROM shipment_effective_states WHERE tenant_id=$1 AND state='DELIVERED') AS delivered
       FROM shipment_release_effective_states WHERE tenant_id=$1`,
      [context.actor.companyId],
    );
    return rows[0] ?? { requests: '0', exceptions: '0', released: '0', delivered: '0' };
  }
}
