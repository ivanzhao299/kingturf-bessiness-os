import { expect } from '@playwright/test';
type LocalJourneyContext = Readonly<{ viewport: Readonly<{ id: string }> }>;
import { openJourneyOracleDatabase } from './local-database';

export type LogisticsSource = Readonly<{
  tenantId: string;
  productionOrderId: string;
  productionOrderNumber: string;
  salesOrderId: string;
  salesOrderLineId: string;
  productionRollId: string;
  rollNumber: string;
  lotId: string;
  lotNumber: string;
  itemVersionId: string;
  quantity: string;
  allocatedQuantity: string;
  qualityPlanVersionId: string | null;
  initialQualityPlanVersionId: string | null;
  qualityCharacteristicId: string | null;
  initialQualityCharacteristicId: string | null;
  shippingLocationId: string | null;
  quarantineLocationId: string | null;
}>;

/** Read-only oracle for the actual T2 UI-created order/roll. It never creates or alters fixture rows. */
export async function findLogisticsSourceByWorkOrder(
  journey: LocalJourneyContext,
  workOrderNumber: string,
  rollIndex = 0,
  quarantineLocationId?: string,
): Promise<LogisticsSource> {
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection)
    throw new Error('E2E_LOCAL_DATABASE_URL is required for logistics source lookup');
  const database = await openJourneyOracleDatabase(connection, journey);
  try {
    const result = await database.query<LogisticsSource>(
      `SELECT p.tenant_id AS "tenantId",p.id AS "productionOrderId",p.order_number AS "productionOrderNumber",
              l.sales_order_id AS "salesOrderId",ra.sales_order_line_id AS "salesOrderLineId",
              r.id AS "productionRollId",r.roll_number AS "rollNumber",r.lot_id AS "lotId",
              lot.lot_number AS "lotNumber",r.item_version_id AS "itemVersionId",
              r.quantity::text AS quantity,
              ra.allocated_quantity::text AS "allocatedQuantity",
              (SELECT pv.id FROM quality_inspection_plans qp
                 JOIN quality_inspection_plan_versions pv ON pv.tenant_id=qp.tenant_id AND pv.inspection_plan_id=qp.id
                WHERE qp.tenant_id=p.tenant_id AND qp.item_version_id=r.item_version_id
                  AND pv.status='PUBLISHED' AND qp.inspection_stage='FINAL'
                ORDER BY pv.version DESC LIMIT 1) AS "qualityPlanVersionId",
              (SELECT pv.id FROM quality_inspection_plans qp
                 JOIN quality_inspection_plan_versions pv ON pv.tenant_id=qp.tenant_id AND pv.inspection_plan_id=qp.id
                WHERE qp.tenant_id=p.tenant_id AND qp.item_version_id=r.item_version_id
                  AND pv.status='PUBLISHED' AND qp.inspection_stage='FINAL'
                ORDER BY pv.version DESC LIMIT 1 OFFSET 1) AS "initialQualityPlanVersionId",
              (SELECT c.id FROM quality_inspection_plans qp
                 JOIN quality_inspection_plan_versions pv ON pv.tenant_id=qp.tenant_id AND pv.inspection_plan_id=qp.id
                 JOIN quality_plan_characteristics c ON c.tenant_id=pv.tenant_id AND c.inspection_plan_version_id=pv.id AND c.required
                WHERE qp.tenant_id=p.tenant_id AND qp.item_version_id=r.item_version_id
                  AND pv.status='PUBLISHED' AND qp.inspection_stage='FINAL'
                ORDER BY pv.version DESC,c.sequence LIMIT 1) AS "qualityCharacteristicId",
              (SELECT c.id FROM quality_inspection_plans qp
                 JOIN quality_inspection_plan_versions pv ON pv.tenant_id=qp.tenant_id AND pv.inspection_plan_id=qp.id
                 JOIN quality_plan_characteristics c ON c.tenant_id=pv.tenant_id AND c.inspection_plan_version_id=pv.id AND c.required
                WHERE qp.tenant_id=p.tenant_id AND qp.item_version_id=r.item_version_id
                  AND pv.status='PUBLISHED' AND qp.inspection_stage='FINAL'
                ORDER BY pv.version DESC,c.sequence LIMIT 1 OFFSET 1) AS "initialQualityCharacteristicId",
              (SELECT il.id FROM inventory_balances b JOIN inventory_locations il ON il.tenant_id=b.tenant_id AND il.id=b.location_id
                WHERE b.tenant_id=p.tenant_id AND b.lot_id=r.lot_id AND b.quantity>0 AND il.location_type='STORAGE'
                ORDER BY il.code,il.id LIMIT 1) AS "shippingLocationId",
              (SELECT id FROM inventory_locations il WHERE il.tenant_id=p.tenant_id AND il.active
                AND il.location_type='QUARANTINE' AND ($2::uuid IS NULL OR il.id=$2::uuid)
                ORDER BY il.code,il.id LIMIT 1) AS "quarantineLocationId"
         FROM production_orders p
         JOIN production_rolls r ON r.tenant_id=p.tenant_id AND r.production_order_id=p.id
         JOIN production_roll_line_allocations ra ON ra.tenant_id=r.tenant_id AND ra.production_roll_id=r.id
         JOIN sales_order_lines l ON l.tenant_id=ra.tenant_id AND l.id=ra.sales_order_line_id
         JOIN inventory_lots lot ON lot.tenant_id=r.tenant_id AND lot.id=r.lot_id
        WHERE p.order_number=$1
        ORDER BY r.roll_number,r.id`,
      [workOrderNumber, quarantineLocationId ?? null],
    );
    expect(
      result.rows.length,
      `T2 UI-created work order ${workOrderNumber} must have actual allocated rolls`,
    ).toBeGreaterThan(rollIndex);
    const source = result.rows[rollIndex];
    expect(source?.productionRollId).toMatch(/^[0-9a-f-]{36}$/iu);
    expect(source?.salesOrderLineId).toMatch(/^[0-9a-f-]{36}$/iu);
    expect(source?.allocatedQuantity, '持久卷-订单行关系必须与实物卷数量一致').toBe(
      source?.quantity,
    );
    if (!source) throw new Error('Selected production roll source is missing');
    return source;
  } finally {
    await database.close();
  }
}
