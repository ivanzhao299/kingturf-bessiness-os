import { createHash } from 'node:crypto';
import { canonicalize, DomainError } from '@kingturf/domain';
import type { Database, SqlClient } from '@kingturf/database';
import type { JsonObject } from '@kingturf/types';
import { writeNextVersionEvidence } from './audit-outbox.ts';
import {
  PostgresShipmentReadRepository,
  requireShipmentCompany as company,
  type ShipmentReadContext as Context,
} from './shipment-read-repositories.ts';

type Db = SqlClient & Pick<Database, 'transaction'>;
const digest = (value: unknown) => createHash('sha256').update(canonicalize(value)).digest('hex');

export class PostgresShipmentWarehouseRepository extends PostgresShipmentReadRepository {
  protected constructor(protected readonly db: Db) {
    super(db);
  }
  public createWarehouseIssue(
    input: {
      issueNumber: string;
      releaseRequestId: string;
      locationId: string;
      reason: string;
      idempotencyKey: string;
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const payload = { ...input };
      const existing = (
        await tx.query<{ id: string; canonical_hash: string; state: string }>(
          `SELECT wi.id,wi.canonical_hash,s.state FROM warehouse_issues wi JOIN warehouse_issue_effective_states s ON s.tenant_id=wi.tenant_id AND s.warehouse_issue_id=wi.id WHERE wi.tenant_id=$1 AND wi.idempotency_key=$2`,
          [context.actor.companyId, input.idempotencyKey],
        )
      ).rows[0];
      if (existing && existing.canonical_hash !== digest(payload))
        throw new DomainError(
          'conflict',
          'Idempotency key is already bound to another warehouse issue',
        );
      if (existing) {
        return { id: existing.id, state: existing.state };
      }
      const request = (
        await tx.query<{
          sales_order_line_id: string;
          production_roll_id: string;
          item_version_id: string;
          finished_lot_id: string;
          requested_quantity: string;
          state: string;
        }>(
          `SELECT r.sales_order_line_id,r.production_roll_id,r.requested_quantity::text,r.finished_lot_id,s.state,p.item_version_id
         FROM shipment_release_requests r JOIN shipment_release_effective_states s ON s.tenant_id=r.tenant_id AND s.release_request_id=r.id
         JOIN production_orders p ON p.tenant_id=r.tenant_id AND p.id=r.production_order_id
         WHERE r.tenant_id=$1 AND r.id=$2`,
          [context.actor.companyId, input.releaseRequestId],
        )
      ).rows[0];
      if (request?.state !== 'RELEASED')
        throw new DomainError('conflict', 'Warehouse issue requires a released shipment quota');
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO warehouse_issues(tenant_id,issue_number,release_request_id,sales_order_line_id,production_roll_id,item_version_id,lot_id,location_id,quantity,created_by,correlation_id,idempotency_key,canonical_hash)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
        [
          context.actor.companyId,
          input.issueNumber,
          input.releaseRequestId,
          request.sales_order_line_id,
          request.production_roll_id,
          request.item_version_id,
          request.finished_lot_id,
          input.locationId,
          request.requested_quantity,
          context.actor.employeeId,
          correlationId,
          input.idempotencyKey,
          digest(payload),
        ],
      );
      const row = inserted.rows[0];
      if (!row) throw new Error('Warehouse issue insert failed');
      const event = {
        warehouseIssueId: row.id,
        sequence: 1,
        state: 'DRAFT',
        reason: input.reason,
        evidence: {},
      };
      await tx.query(
        `INSERT INTO warehouse_issue_events(tenant_id,warehouse_issue_id,sequence,state,reason,evidence,actor_id,correlation_id,idempotency_key,canonical_hash) VALUES($1,$2,1,'DRAFT',$3,'{}'::jsonb,$4,$5,$6,$7)`,
        [
          context.actor.companyId,
          row.id,
          input.reason,
          context.actor.employeeId,
          correlationId,
          `${input.idempotencyKey}:event`,
          digest(event),
        ],
      );
      await writeNextVersionEvidence(
        tx,
        'warehouse-issue',
        'warehouse.issue-created',
        row.id,
        { actor: context.actor },
        correlationId,
        payload,
      );
      return { id: row.id, state: 'DRAFT' };
    });
  }

  public postWarehouseIssue(
    id: string,
    input: { reason: string; evidence: JsonObject; idempotencyKey: string },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const current = (
        await tx.query<{ sequence: number; state: string }>(
          'SELECT s.sequence,s.state FROM warehouse_issues wi JOIN warehouse_issue_effective_states s ON s.tenant_id=wi.tenant_id AND s.warehouse_issue_id=wi.id WHERE wi.tenant_id=$1 AND wi.id=$2 FOR UPDATE OF wi',
          [context.actor.companyId, id],
        )
      ).rows[0];
      if (!current) throw new DomainError('not_found', 'Warehouse issue not found');
      const payload = {
        warehouseIssueId: id,
        state: 'POSTED',
        reason: input.reason,
        evidence: input.evidence,
      };
      const replay = (
        await tx.query<{ canonical_hash: string }>(
          'SELECT canonical_hash FROM warehouse_issue_events WHERE tenant_id=$1 AND idempotency_key=$2',
          [context.actor.companyId, input.idempotencyKey],
        )
      ).rows[0];
      if (replay && replay.canonical_hash !== digest(payload))
        throw new DomainError(
          'conflict',
          'Idempotency key is already bound to another warehouse issue action',
        );
      if (replay) {
        const movementResult = await tx.query<{ id: string }>(
          "SELECT id FROM inventory_movements WHERE tenant_id=$1 AND source_type='WAREHOUSE_ISSUE' AND source_id=$2 AND movement_type='ISSUE'",
          [context.actor.companyId, id],
        );
        const movement = movementResult.rows[0];
        return { ...payload, inventoryMovementId: movement?.id ?? '' };
      }
      if (current.state !== 'DRAFT')
        throw new DomainError('conflict', 'Only a draft warehouse issue can be posted');
      await tx.query(
        `INSERT INTO warehouse_issue_events(tenant_id,warehouse_issue_id,sequence,state,reason,evidence,actor_id,correlation_id,idempotency_key,canonical_hash) VALUES($1,$2,$3,'POSTED',$4,$5,$6,$7,$8,$9)`,
        [
          context.actor.companyId,
          id,
          current.sequence + 1,
          input.reason,
          input.evidence,
          context.actor.employeeId,
          correlationId,
          input.idempotencyKey,
          digest(payload),
        ],
      );
      const movement = (
        await tx.query<{ id: string }>(
          "SELECT id FROM inventory_movements WHERE tenant_id=$1 AND source_type='WAREHOUSE_ISSUE' AND source_id=$2 AND movement_type='ISSUE'",
          [context.actor.companyId, id],
        )
      ).rows[0];
      if (!movement) throw new Error('Warehouse issue stock movement missing');
      await writeNextVersionEvidence(
        tx,
        'warehouse-issue',
        'warehouse.issue-posted',
        id,
        { actor: context.actor },
        correlationId,
        { ...payload, inventoryMovementId: movement.id },
      );
      return { ...payload, inventoryMovementId: movement.id };
    });
  }

  public cancelWarehouseIssue(
    id: string,
    input: { reason: string; idempotencyKey: string },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const payload = { warehouseIssueId: id, state: 'CANCELLED', reason: input.reason };
      const replay = (
        await tx.query<{ canonical_hash: string }>(
          'SELECT canonical_hash FROM warehouse_issue_events WHERE tenant_id=$1 AND idempotency_key=$2',
          [context.actor.companyId, input.idempotencyKey],
        )
      ).rows[0];
      if (replay && replay.canonical_hash !== digest(payload))
        throw new DomainError(
          'conflict',
          'Idempotency key is already bound to another warehouse issue action',
        );
      if (replay) {
        return payload;
      }
      const current = (
        await tx.query<{ sequence: number; state: string }>(
          'SELECT s.sequence,s.state FROM warehouse_issues wi JOIN warehouse_issue_effective_states s ON s.tenant_id=wi.tenant_id AND s.warehouse_issue_id=wi.id WHERE wi.tenant_id=$1 AND wi.id=$2 FOR UPDATE OF wi',
          [context.actor.companyId, id],
        )
      ).rows[0];
      if (!current) throw new DomainError('not_found', 'Warehouse issue not found');
      if (current.state !== 'DRAFT')
        throw new DomainError('conflict', 'Only an unposted warehouse issue can be cancelled');
      await tx.query(
        `INSERT INTO warehouse_issue_events(tenant_id,warehouse_issue_id,sequence,state,reason,evidence,actor_id,correlation_id,idempotency_key,canonical_hash) VALUES($1,$2,$3,'CANCELLED',$4,'{}'::jsonb,$5,$6,$7,$8)`,
        [
          context.actor.companyId,
          id,
          current.sequence + 1,
          input.reason,
          context.actor.employeeId,
          correlationId,
          input.idempotencyKey,
          digest(payload),
        ],
      );
      await writeNextVersionEvidence(
        tx,
        'warehouse-issue',
        'warehouse.issue-cancelled',
        id,
        { actor: context.actor },
        correlationId,
        payload,
      );
      return payload;
    });
  }

  public receiveReturn(
    shipmentId: string,
    input: {
      returnNumber: string;
      quantity: string;
      quarantineLocationId: string;
      reason: string;
      idempotencyKey: string;
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const request = { shipmentId, ...input };
      const requestHash = digest(request);
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `${context.actor.companyId}:shipment-return:${input.idempotencyKey}`,
      ]);
      const replay = (
        await tx.query<{ id: string; request_hash: string; state: string; return_lot_id: string }>(
          `SELECT r.id,r.request_hash,s.state,r.return_lot_id
          FROM shipment_return_receipts r
          JOIN shipment_return_effective_states s ON s.tenant_id=r.tenant_id AND s.return_receipt_id=r.id
          WHERE r.tenant_id=$1 AND r.idempotency_key=$2`,
          [context.actor.companyId, input.idempotencyKey],
        )
      ).rows[0];
      if (replay && replay.request_hash !== requestHash)
        throw new DomainError(
          'conflict',
          'Idempotency key is already bound to another shipment return',
        );
      if (replay) {
        return { id: replay.id, state: replay.state, returnLotId: replay.return_lot_id };
      }
      const shipment = (
        await tx.query<{
          item_version_id: string;
          lot_id: string;
          lot_number: string;
        }>(
          `SELECT wi.item_version_id,wi.lot_id,l.lot_number
         FROM shipments sh JOIN warehouse_issues wi ON wi.tenant_id=sh.tenant_id AND wi.id=sh.warehouse_issue_id
         JOIN warehouse_issue_effective_states ws ON ws.tenant_id=wi.tenant_id AND ws.warehouse_issue_id=wi.id
         JOIN inventory_lots l ON l.tenant_id=wi.tenant_id AND l.id=wi.lot_id
         WHERE sh.tenant_id=$1 AND sh.id=$2 AND ws.state='POSTED'`,
          [context.actor.companyId, shipmentId],
        )
      ).rows[0];
      if (!shipment) throw new DomainError('not_found', 'Dispatched shipment was not found');
      const lot = (
        await tx.query<{ id: string }>(
          `INSERT INTO inventory_lots(tenant_id,lot_number,item_version_id,quality_status)
         VALUES($1,$2,$3,'QUARANTINE') RETURNING id`,
          [context.actor.companyId, input.returnNumber, shipment.item_version_id],
        )
      ).rows[0];
      if (!lot) throw new Error('Shipment return quarantine lot insert failed');
      const receiptResult = await tx.query<{ id: string }>(
        `INSERT INTO shipment_return_receipts(tenant_id,return_number,shipment_id,source_lot_id,return_lot_id,item_version_id,quantity,quarantine_location_id,reason,received_at,received_by,correlation_id,idempotency_key,request_hash)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),$10,$11,$12,$13) RETURNING id`,
        [
          context.actor.companyId,
          input.returnNumber,
          shipmentId,
          shipment.lot_id,
          lot.id,
          shipment.item_version_id,
          input.quantity,
          input.quarantineLocationId,
          input.reason,
          context.actor.employeeId,
          correlationId,
          input.idempotencyKey,
          requestHash,
        ],
      );
      const receipt = receiptResult.rows[0];
      if (!receipt) throw new Error('Shipment return receipt insert failed');
      const event = {
        returnReceiptId: receipt.id,
        sequence: 1,
        state: 'RECEIVED',
        reason: input.reason,
        returnLotId: lot.id,
      };
      await tx.query(
        `INSERT INTO shipment_return_events(tenant_id,return_receipt_id,sequence,state,reason,evidence,actor_id,correlation_id,idempotency_key,canonical_hash)
         VALUES($1,$2,1,'RECEIVED',$3,$4,$5,$6,$7,$8)`,
        [
          context.actor.companyId,
          receipt.id,
          input.reason,
          { sourceLotNumber: shipment.lot_number, returnLotId: lot.id },
          context.actor.employeeId,
          correlationId,
          `${input.idempotencyKey}:received`,
          digest(event),
        ],
      );
      await writeNextVersionEvidence(
        tx,
        'shipment-return',
        'shipment.return-received',
        receipt.id,
        { actor: context.actor },
        correlationId,
        event,
      );
      return { id: receipt.id, state: 'RECEIVED', returnLotId: lot.id };
    });
  }

  private async writeReturnPutaway(
    tx: SqlClient,
    returnReceiptId: string,
    putawayLocationId: string | undefined,
    context: Context,
    correlationId: string,
  ) {
    if (!putawayLocationId)
      throw new DomainError(
        'invalid_request',
        'A storage putaway location is required after return inspection',
      );
    const receiptResult = await tx.query<{
      return_lot_id: string;
      item_version_id: string;
      quantity: string;
      quarantine_location_id: string;
    }>(
      `SELECT return_lot_id,item_version_id,quantity::text,quarantine_location_id
          FROM shipment_return_receipts WHERE tenant_id=$1 AND id=$2`,
      [context.actor.companyId, returnReceiptId],
    );
    const receipt = receiptResult.rows[0];
    const locationResult = await tx.query<{ id: string }>(
      `SELECT id FROM inventory_locations WHERE tenant_id=$1 AND id=$2 AND active AND location_type='STORAGE'`,
      [context.actor.companyId, putawayLocationId],
    );
    const location = locationResult.rows[0];
    if (!receipt || !location)
      throw new DomainError(
        'invalid_request',
        'A valid active storage putaway location is required',
      );
    for (const [movementType, locationId, delta] of [
      ['TRANSFER_OUT', receipt.quarantine_location_id, `-${receipt.quantity}`],
      ['TRANSFER_IN', putawayLocationId, receipt.quantity],
    ] as const) {
      await tx.query(
        `INSERT INTO inventory_movements(tenant_id,movement_type,item_version_id,lot_id,location_id,quantity_delta,occurred_at,source_type,source_id,canonical_hash,actor_id,correlation_id)
          VALUES($1,$2,$3,$4,$5,$6,now(),'SHIPMENT_RETURN_PUTAWAY',$7,$8,$9,$10)`,
        [
          context.actor.companyId,
          movementType,
          receipt.item_version_id,
          receipt.return_lot_id,
          locationId,
          delta,
          returnReceiptId,
          digest({ returnReceiptId, movementType, locationId, delta }),
          context.actor.employeeId,
          correlationId,
        ],
      );
    }
  }

  public postReturn(
    returnReceiptId: string,
    input: {
      state: 'POSTED' | 'REJECTED';
      reason: string;
      evidence: JsonObject;
      putawayLocationId?: string;
      idempotencyKey: string;
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      if (input.state === 'POSTED' && !input.putawayLocationId)
        throw new DomainError(
          'invalid_request',
          'A storage putaway location is required after return inspection',
        );
      const payload = {
        returnReceiptId,
        state: input.state,
        reason: input.reason,
        evidence: {
          ...input.evidence,
          ...(input.putawayLocationId ? { putawayLocationId: input.putawayLocationId } : {}),
        },
      };
      const dispositionReceipt = async () => {
        if (input.state !== 'POSTED') return payload;
        const posted = await tx.query<{ id: string }>(
          `SELECT id FROM inventory_movements WHERE tenant_id=$1 AND source_type='SHIPMENT_RETURN' AND source_id=$2 AND movement_type='RETURN'`,
          [context.actor.companyId, returnReceiptId],
        );
        const movement = posted.rows[0]?.id;
        return { ...payload, ...(movement ? { inventoryMovementId: movement } : {}) };
      };
      const requestHash = digest(payload);
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `${context.actor.companyId}:shipment-return-event:${input.idempotencyKey}`,
      ]);
      const replay = (
        await tx.query<{ id: string; canonical_hash: string }>(
          'SELECT id,canonical_hash FROM shipment_return_events WHERE tenant_id=$1 AND idempotency_key=$2',
          [context.actor.companyId, input.idempotencyKey],
        )
      ).rows[0];
      if (replay && replay.canonical_hash !== requestHash)
        throw new DomainError(
          'conflict',
          'Idempotency key is already bound to another return decision',
        );
      if (replay) {
        return dispositionReceipt();
      }
      // Read the effective state in a fresh statement after waiting for the receipt lock.
      await tx.query(
        'SELECT id FROM shipment_return_receipts WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [context.actor.companyId, returnReceiptId],
      );
      const current = (
        await tx.query<{ sequence: number; state: string }>(
          `SELECT sequence,state FROM shipment_return_effective_states
            WHERE tenant_id=$1 AND return_receipt_id=$2`,
          [context.actor.companyId, returnReceiptId],
        )
      ).rows[0];
      if (!current) throw new DomainError('not_found', 'Shipment return was not found');
      if (current.state !== 'RECEIVED')
        throw new DomainError('conflict', 'Return has already been dispositioned');
      await tx.query(
        `INSERT INTO shipment_return_events(tenant_id,return_receipt_id,sequence,state,reason,evidence,actor_id,correlation_id,idempotency_key,canonical_hash)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          context.actor.companyId,
          returnReceiptId,
          current.sequence + 1,
          input.state,
          input.reason,
          payload.evidence,
          context.actor.employeeId,
          correlationId,
          input.idempotencyKey,
          requestHash,
        ],
      );
      if (input.state === 'POSTED')
        await this.writeReturnPutaway(
          tx,
          returnReceiptId,
          input.putawayLocationId,
          context,
          correlationId,
        );
      await writeNextVersionEvidence(
        tx,
        'shipment-return',
        input.state === 'POSTED' ? 'shipment.return-posted' : 'shipment.return-rejected',
        returnReceiptId,
        { actor: context.actor },
        correlationId,
        payload,
      );
      return dispositionReceipt();
    });
  }
}
