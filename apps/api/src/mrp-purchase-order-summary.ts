import type { SqlClient } from '@kingturf/database';
import type { JsonObject } from '@kingturf/types';

const PURCHASE_ORDER_EXECUTION_SUMMARY_SQL = `SELECT jsonb_build_object(
'proposalId',p.mrp_proposal_id,'orderId',p.id,'poNumber',p.po_number,'status',p.status,
'lines',coalesce((SELECT jsonb_agg(jsonb_build_object(
'lineNumber',pol.line_number,'itemVersionId',pol.item_version_id,'sku',i.sku,
'orderedQuantity',pol.quantity,'receivedQuantity',coalesce(receipts.quantity,0),
'shortClosedQuantity',coalesce(closures.quantity,0),
'openQuantity',pol.quantity-coalesce(receipts.quantity,0)-coalesce(closures.quantity,0),
'sourceAllocations',coalesce((SELECT jsonb_agg(jsonb_build_object(
'sourceSalesOrderLineId',a.sales_order_line_id,
'sourceSalesOrderLineNumber',sl.line_number,'sourceSalesQuantity',sl.quantity,
'sourceSalesUnitCode',sl.sales_unit_code,'sourceBaseQuantity',sl.base_quantity,
'sourceBaseUnitCode',sl.base_unit_code,'sourceConversionFactor',sl.conversion_factor,
'allocatedQuantity',a.allocated_quantity,'releasedQuantity',a.released_quantity,
'activeQuantity',a.active_quantity,'proposalUnitCode',a.proposal_unit_code,'mrpTrace',source.trace
) ORDER BY sl.line_number,a.id)
FROM purchase_order_mrp_source_allocations a
JOIN mrp_proposal_line_allocations source
ON source.id=a.mrp_proposal_line_allocation_id AND source.tenant_id=a.tenant_id
JOIN sales_order_lines sl ON sl.id=a.sales_order_line_id AND sl.tenant_id=a.tenant_id
WHERE a.tenant_id=pol.tenant_id AND a.purchase_order_line_id=pol.id),'[]'::jsonb)
) ORDER BY pol.line_number)
FROM purchase_order_lines pol
JOIN manufacturing_item_versions v ON v.id=pol.item_version_id AND v.tenant_id=pol.tenant_id
JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id
LEFT JOIN LATERAL(SELECT sum(grl.quantity) quantity FROM goods_receipt_lines grl
WHERE grl.tenant_id=pol.tenant_id AND grl.purchase_order_line_id=pol.id) receipts ON true
LEFT JOIN LATERAL(SELECT sum(sc.closed_quantity) quantity FROM purchase_order_line_short_closures sc
WHERE sc.tenant_id=pol.tenant_id AND sc.purchase_order_line_id=pol.id) closures ON true
WHERE pol.tenant_id=p.tenant_id AND pol.purchase_order_id=p.id),'[]'::jsonb)
) item
FROM purchase_orders p JOIN mrp_proposals m ON m.id=p.mrp_proposal_id AND m.tenant_id=p.tenant_id
WHERE p.tenant_id=$1 AND m.mrp_run_id=$2 ORDER BY p.created_at,p.id`;

/** MRP-only execution projection deliberately omits supplier, customer, and purchase-price data. */
export async function readPurchaseOrderExecutionSummary(
  db: SqlClient,
  scope: readonly unknown[],
): Promise<JsonObject[]> {
  const result = await db.query<{ item: JsonObject }>(PURCHASE_ORDER_EXECUTION_SUMMARY_SQL, scope);
  return result.rows.map((row) => row.item);
}
