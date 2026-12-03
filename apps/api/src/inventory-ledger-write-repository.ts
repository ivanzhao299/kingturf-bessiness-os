import { createHash } from 'node:crypto';
import { canonicalize } from '@kingturf/domain';
import type { JsonObject } from '@kingturf/types';
import { writeFixedVersionOneEvidence as evidence } from './audit-outbox.ts';
import { company, json, type Context, type Db } from './procurement-read-repositories.ts';

export type InventoryMovementInput = Readonly<{
  movementType:
    | 'ISSUE'
    | 'RETURN'
    | 'TRANSFER_IN'
    | 'TRANSFER_OUT'
    | 'ADJUSTMENT_IN'
    | 'ADJUSTMENT_OUT';
  itemVersionId: string;
  lotId: string;
  locationId: string;
  quantity: string;
  occurredAt: string;
  sourceType: string;
  sourceId: string;
}>;
export type InventoryLocationInput = Readonly<{ code: string; name: string; locationType: string }>;

const hash = (value: unknown) => createHash('sha256').update(canonicalize(value)).digest('hex');

export function moveInventory(
  db: Db,
  input: InventoryMovementInput,
  context: Context,
  correlationId: string,
) {
  return db.transaction(async (tx) => {
    company(context);
    const positive = ['RETURN', 'TRANSFER_IN', 'ADJUSTMENT_IN'].includes(input.movementType);
    const delta = positive ? input.quantity : `-${input.quantity}`;
    const content = { ...input, quantityDelta: delta };
    const row = (
      await tx.query<{ id: string; sequence: string }>(
        `INSERT INTO inventory_movements(tenant_id,movement_type,item_version_id,lot_id,location_id,quantity_delta,occurred_at,source_type,source_id,canonical_hash,actor_id,correlation_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id,sequence::text`,
        [
          context.actor.companyId,
          input.movementType,
          input.itemVersionId,
          input.lotId,
          input.locationId,
          delta,
          input.occurredAt,
          input.sourceType,
          input.sourceId,
          hash(content),
          context.actor.employeeId,
          correlationId,
        ],
      )
    ).rows[0];
    if (!row) throw new Error('Inventory movement insert failed');
    const result = json({
      id: row.id,
      sequence: row.sequence,
      canonicalHash: hash(content),
      ...content,
    });
    await evidence(
      tx,
      'inventory.moved',
      'inventory-movement',
      row.id,
      context,
      correlationId,
      result,
    );
    return result;
  });
}

export function createInventoryLocation(
  db: Db,
  input: InventoryLocationInput,
  context: Context,
  correlationId: string,
): Promise<JsonObject> {
  return db.transaction(async (tx) => {
    company(context);
    const row = (
      await tx.query<{ id: string }>(
        'INSERT INTO inventory_locations(tenant_id,code,name,location_type) VALUES($1,$2,$3,$4) RETURNING id',
        [context.actor.companyId, input.code, input.name, input.locationType],
      )
    ).rows[0];
    if (!row) throw new Error('Inventory location insert failed');
    const result = json({ id: row.id, active: true, ...input });
    await evidence(
      tx,
      'inventory-location.created',
      'inventory-location',
      row.id,
      context,
      correlationId,
      result,
    );
    return result;
  });
}
