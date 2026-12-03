import { randomUUID } from 'node:crypto';
import type { Database } from '@kingturf/database';

/**
 * 复制一张已释放订单（沿用同一商业图的全部钉定与行项），得到同客户的另一张未开票订单。
 * 写法同 mrp-source-postgres.integration.test.ts 的直接 SQL 复制：数据库触发器
 * （validate_qtc_pins / enforce_order_credit_capacity / 合计约束）照常把关。
 */
export async function copyReleasedOrder(
  db: Database,
  source: Readonly<{ orderId: string; companyId: string }>,
  orderNumber: string,
  status: 'RELEASED' | 'CANCELLED' = 'RELEASED',
): Promise<string> {
  const id = randomUUID();
  await db.transaction(async (tx) => {
    await tx.query(
      'INSERT INTO sales_orders(id,tenant_id,customer_id,opportunity_id,order_number,quote_revision_id,quote_snapshot_id,credit_decision_id,contract_revision_id,signature_evidence_id,payment_plan_version_id,status,currency,total,canonical_input,canonical_hash,actor_id,correlation_id,idempotency_key) SELECT $1,tenant_id,customer_id,opportunity_id,$2,quote_revision_id,quote_snapshot_id,credit_decision_id,contract_revision_id,signature_evidence_id,payment_plan_version_id,$3::sales_order_status,currency,total,canonical_input,canonical_hash,actor_id,$4,$5 FROM sales_orders WHERE id=$6 AND tenant_id=$7',
      [id, orderNumber, status, randomUUID(), randomUUID(), source.orderId, source.companyId],
    );
    await tx.query(
      'INSERT INTO sales_order_lines(tenant_id,sales_order_id,line_number,description,quantity,unit_price,total,quote_line_id,line_kind,item_version_id,sales_unit_code,base_unit_code,conversion_factor,base_quantity,required_at,allocated_discount) SELECT tenant_id,$1,line_number,description,quantity,unit_price,total,quote_line_id,line_kind,item_version_id,sales_unit_code,base_unit_code,conversion_factor,base_quantity,required_at,allocated_discount FROM sales_order_lines WHERE sales_order_id=$2 AND tenant_id=$3',
      [id, source.orderId, source.companyId],
    );
    await tx.query(
      "INSERT INTO mrp_demand_signals(tenant_id,item_version_id,source_type,source_id,required_at,quantity,created_by,canonical_hash) SELECT l.tenant_id,l.item_version_id,'SALES_ORDER',$1,l.required_at,sum(l.base_quantity),o.actor_id,repeat('a',64) FROM sales_order_lines l JOIN sales_orders o ON o.id=l.sales_order_id AND o.tenant_id=l.tenant_id WHERE l.sales_order_id=$1 AND l.tenant_id=$2 AND l.line_kind='PRODUCT' GROUP BY l.tenant_id,l.item_version_id,l.required_at,o.actor_id",
      [id, source.companyId],
    );
    await tx.query(
      "INSERT INTO mrp_demand_line_allocations(tenant_id,demand_signal_id,sales_order_line_id,base_quantity,base_unit_code,canonical_hash) SELECT l.tenant_id,s.id,l.id,l.base_quantity,l.base_unit_code,repeat('a',64) FROM sales_order_lines l JOIN mrp_demand_signals s ON s.tenant_id=l.tenant_id AND s.source_type='SALES_ORDER' AND s.source_id=l.sales_order_id AND s.item_version_id=l.item_version_id AND s.required_at=l.required_at WHERE l.sales_order_id=$1 AND l.tenant_id=$2 AND l.line_kind='PRODUCT'",
      [id, source.companyId],
    );
  });
  return id;
}
