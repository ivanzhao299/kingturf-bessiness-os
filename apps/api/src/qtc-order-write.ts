/* eslint-disable @typescript-eslint/no-non-null-assertion -- INSERT/aggregate RETURNING rows are transaction invariants. */
import { createHash } from 'node:crypto';
import { canonicalize, DomainError, normalizeDecimal, type Actor } from '@kingturf/domain';
import type { JsonObject } from '@kingturf/types';
import type { SqlClient } from '@kingturf/database';
import { writeAuditOutbox as evidence } from './audit-outbox.ts';
import { allocateSignedDiscount } from './order-discount-allocation.ts';
import { orderBaseQuantity } from './order-base-quantity.ts';

export type QtcOrderInput = Readonly<{
  customerId: string;
  opportunityId: string;
  orderNumber: string;
  quoteRevisionId: string;
  quoteSnapshotId: string;
  creditDecisionId: string;
  contractRevisionId: string;
  signatureEvidenceId: string;
  currency: string;
  total: string;
  lines: readonly Readonly<{
    description: string;
    quantity: string;
    unitPrice: string;
    total: string;
    quoteLineId?: string;
    lineKind?: 'PRODUCT' | 'SERVICE';
    itemVersionId?: string;
    salesUnitCode?: string;
    baseUnitCode?: string;
    conversionFactor?: string;
    baseQuantity?: string;
    requiredAt?: string;
  }>[];
}>;
type OrderLine = QtcOrderInput['lines'][number];
type OrderContext = Readonly<{ actor: Actor }>;
const hash = (value: unknown) => createHash('sha256').update(canonicalize(value)).digest('hex');
const json = (value: unknown) => value as JsonObject;

function matchesDiscountAllocation(
  line: OrderLine,
  discounts: ReadonlyMap<string, { netTotal: string }>,
): boolean {
  const allocation = discounts.get(line.quoteLineId ?? '');
  return (
    allocation !== undefined &&
    normalizeDecimal(line.total) === normalizeDecimal(allocation.netTotal)
  );
}

async function rejectMixedFieldOrder(tx: SqlClient, input: QtcOrderInput, tenantId: string) {
  const field = (
    await tx.query<{ mixed_units: boolean }>(
      "SELECT s.snapshot ? 'fieldProject' AND (SELECT count(DISTINCT l->>'unit_code') FROM jsonb_array_elements(s.snapshot->'lines') l)>1 AS mixed_units FROM quote_issued_snapshots s WHERE s.id=$1 AND s.quote_revision_id=$2 AND s.tenant_id=$3",
      [input.quoteSnapshotId, input.quoteRevisionId, tenantId],
    )
  ).rows[0];
  if (field?.mixed_units)
    throw new DomainError('conflict', '销售订单尚不支持混合计量单位的场地报价');
}

export async function createOrderRecord(
  tx: SqlClient,
  input: QtcOrderInput,
  key: string,
  context: OrderContext,
  correlationId: string,
): Promise<JsonObject> {
  await rejectMixedFieldOrder(tx, input, context.actor.companyId);
  const signed = (
    await tx.query<{ payment_plan_version_id: string | null }>(
      'SELECT payment_plan_version_id FROM contract_signature_evidence WHERE id=$1 AND tenant_id=$2 AND contract_revision_id=$3',
      [input.signatureEvidenceId, context.actor.companyId, input.contractRevisionId],
    )
  ).rows[0];
  if (!signed) throw new DomainError('conflict', 'Signed contract evidence is missing');
  let discounts: Map<string, { allocatedDiscount: string; netTotal: string }> | null = null;
  const hasStructuredOrderLines = input.lines.some(
    (line) => line.quoteLineId !== undefined || line.lineKind !== undefined,
  );
  if (signed.payment_plan_version_id || hasStructuredOrderLines) {
    const quote = (
      await tx.query<{ discount: string }>(
        'SELECT discount FROM quote_revisions WHERE id=$1 AND tenant_id=$2',
        [input.quoteRevisionId, context.actor.companyId],
      )
    ).rows[0];
    const issuedLines = (
      await tx.query<{ id: string; line_number: number; total: string }>(
        'SELECT id,line_number,total FROM quote_lines WHERE tenant_id=$1 AND quote_revision_id=$2 ORDER BY line_number',
        [context.actor.companyId, input.quoteRevisionId],
      )
    ).rows;
    if (
      !quote ||
      issuedLines.length !== input.lines.length ||
      input.lines.some((line) => !line.quoteLineId || !line.lineKind)
    )
      throw new DomainError('invalid_request', 'New order requires every signed quote line');
    const assigned = allocateSignedDiscount(
      issuedLines.map((line) => ({
        quoteLineId: line.id,
        lineNumber: line.line_number,
        grossTotal: line.total,
      })),
      quote.discount,
    );
    const allocationByLine = new Map(assigned.map((line) => [line.quoteLineId, line]));
    discounts = allocationByLine;
    if (input.lines.some((line) => !matchesDiscountAllocation(line, allocationByLine)))
      throw new DomainError(
        'invalid_request',
        'Order net lines differ from signed quote allocation',
      );
  }
  const order = (
    await tx.query<{ id: string }>(
      'INSERT INTO sales_orders(tenant_id,customer_id,opportunity_id,order_number,quote_revision_id,quote_snapshot_id,credit_decision_id,contract_revision_id,signature_evidence_id,currency,total,canonical_input,canonical_hash,actor_id,correlation_id,idempotency_key,payment_plan_version_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id',
      [
        context.actor.companyId,
        input.customerId,
        input.opportunityId,
        input.orderNumber,
        input.quoteRevisionId,
        input.quoteSnapshotId,
        input.creditDecisionId,
        input.contractRevisionId,
        input.signatureEvidenceId,
        input.currency,
        input.total,
        input,
        hash(input),
        context.actor.employeeId,
        correlationId,
        key,
        signed.payment_plan_version_id,
      ],
    )
  ).rows[0]!;
  const materialLines: {
    id: string;
    itemVersionId: string;
    requiredAt: string;
    baseQuantity: string;
    baseUnitCode: string;
  }[] = [];
  for (const [index, line] of input.lines.entries()) {
    const baseQuantity =
      line.lineKind === 'PRODUCT' && line.conversionFactor
        ? orderBaseQuantity(line.quantity, line.conversionFactor)
        : line.baseQuantity;
    const inserted = await tx.query<{ id: string }>(
      'INSERT INTO sales_order_lines(tenant_id,sales_order_id,line_number,description,quantity,unit_price,total,quote_line_id,line_kind,item_version_id,sales_unit_code,base_unit_code,conversion_factor,base_quantity,required_at,allocated_discount) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id',
      [
        context.actor.companyId,
        order.id,
        index + 1,
        line.description,
        line.quantity,
        line.unitPrice,
        line.total,
        line.quoteLineId ?? null,
        line.lineKind ?? null,
        line.itemVersionId ?? null,
        line.salesUnitCode ?? null,
        line.baseUnitCode ?? null,
        line.conversionFactor ?? null,
        baseQuantity ?? null,
        line.requiredAt ?? null,
        discounts?.get(line.quoteLineId ?? '')?.allocatedDiscount ?? null,
      ],
    );
    if (
      line.lineKind === 'PRODUCT' &&
      line.itemVersionId &&
      line.requiredAt &&
      baseQuantity &&
      line.baseUnitCode
    ) {
      const lineId = inserted.rows[0]?.id;
      if (!lineId) throw new Error('Sales order line insert returned no ID');
      materialLines.push({
        id: lineId,
        itemVersionId: line.itemVersionId,
        requiredAt: line.requiredAt,
        baseQuantity,
        baseUnitCode: line.baseUnitCode,
      });
    }
  }
  const demandBuckets = new Map<string, typeof materialLines>();
  for (const line of materialLines) {
    const bucketKey = `${line.itemVersionId}:${line.requiredAt}`;
    const bucket = demandBuckets.get(bucketKey) ?? [];
    bucket.push(line);
    demandBuckets.set(bucketKey, bucket);
  }
  for (const lines of demandBuckets.values()) {
    const first = lines[0];
    if (!first) continue;
    const demandInput = {
      itemVersionId: first.itemVersionId,
      sourceType: 'SALES_ORDER',
      sourceId: order.id,
      requiredAt: first.requiredAt,
      lineIds: lines.map((line) => line.id),
    };
    const demand = (
      await tx.query<{ id: string; quantity: string }>(
        `INSERT INTO mrp_demand_signals(tenant_id,item_version_id,source_type,source_id,required_at,quantity,priority,created_by,canonical_hash)
         SELECT $1,$2,'SALES_ORDER',$3,$4,sum(base_quantity),100,$5,$6
         FROM sales_order_lines WHERE tenant_id=$1 AND sales_order_id=$3 AND id=ANY($7::uuid[])
         RETURNING id,quantity::text`,
        [
          context.actor.companyId,
          first.itemVersionId,
          order.id,
          first.requiredAt,
          context.actor.employeeId,
          hash(demandInput),
          demandInput.lineIds,
        ],
      )
    ).rows[0];
    if (!demand) throw new Error('Sales order demand insert returned no row');
    await tx.query(
      `INSERT INTO mrp_demand_line_allocations(tenant_id,demand_signal_id,sales_order_line_id,base_quantity,base_unit_code,canonical_hash)
       SELECT $1,$2::uuid,l.id,l.base_quantity,l.base_unit_code,encode(sha256(convert_to(concat_ws('|',$2::uuid::text,l.id::text,l.base_quantity::text,l.base_unit_code),'UTF8')),'hex')
       FROM sales_order_lines l WHERE l.tenant_id=$1 AND l.id=ANY($3::uuid[]) ORDER BY l.id`,
      [context.actor.companyId, demand.id, demandInput.lineIds],
    );
    await evidence(
      tx,
      'mrp-demand.created',
      'mrp-demand',
      demand.id,
      1,
      context.actor,
      correlationId,
      json({ ...demandInput, quantity: demand.quantity, salesOrderId: order.id }),
    );
  }
  const result = json({ id: order.id, status: 'RELEASED', ...input });
  await evidence(
    tx,
    'sales-order.released',
    'sales-order',
    order.id,
    1,
    context.actor,
    correlationId,
    result,
  );
  return result;
}
