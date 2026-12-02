import { createHash } from 'node:crypto';
import { canonicalize, DomainError } from '@kingturf/domain';
import type { Database, SqlClient } from '@kingturf/database';
import type { JsonObject } from '@kingturf/types';
import { writeNextVersionEvidence, writeShipmentReleaseAudit } from './audit-outbox.ts';
import {
  requireShipmentCompany as company,
  type ShipmentReadContext as Context,
} from './shipment-read-repositories.ts';
import { PostgresShipmentWarehouseRepository } from './shipment-warehouse-repositories.ts';

type Db = SqlClient & Pick<Database, 'transaction'>;
const digest = (value: unknown) => createHash('sha256').update(canonicalize(value)).digest('hex');

export class PostgresShipmentRepository extends PostgresShipmentWarehouseRepository {
  public constructor(db: Db) {
    super(db);
  }

  public requestForRoll(
    input: {
      requestNumber: string;
      salesOrderLineId: string;
      productionRollId: string;
      reason: string;
      idempotencyKey: string;
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const requestHash = digest(input);
      const existing = (
        await tx.query<{
          id: string;
          request_hash: string;
          state: string;
          gate_snapshot: JsonObject;
        }>(
          `SELECT r.id,r.request_hash,s.state,r.gate_snapshot FROM shipment_release_requests r JOIN shipment_release_effective_states s ON s.tenant_id=r.tenant_id AND s.release_request_id=r.id WHERE r.tenant_id=$1 AND r.idempotency_key=$2`,
          [context.actor.companyId, input.idempotencyKey],
        )
      ).rows[0];
      if (existing) {
        if (existing.request_hash !== requestHash)
          throw new DomainError(
            'conflict',
            'Idempotency key is already bound to another shipment request',
          );
        return { id: existing.id, state: existing.state, gateSnapshot: existing.gate_snapshot };
      }
      const source = (
        await tx.query<{
          sales_order_id: string;
          production_order_id: string;
          finished_lot_id: string;
          quantity: string;
          item_version_id: string;
        }>(
          `SELECT l.sales_order_id,r.production_order_id,r.lot_id finished_lot_id,r.quantity::text,r.item_version_id
        FROM sales_order_lines l
         JOIN production_roll_line_allocations ra ON ra.tenant_id=l.tenant_id AND ra.sales_order_line_id=l.id
         JOIN production_order_line_allocations a ON a.tenant_id=ra.tenant_id AND a.production_order_id=ra.production_order_id AND a.sales_order_line_id=ra.sales_order_line_id
         JOIN production_orders p ON p.tenant_id=a.tenant_id AND p.id=a.production_order_id AND p.item_version_id=l.item_version_id
         JOIN production_rolls r ON r.tenant_id=ra.tenant_id AND r.id=ra.production_roll_id AND r.production_order_id=p.id AND r.item_version_id=p.item_version_id
         JOIN inventory_lot_effective_quality q ON q.tenant_id=r.tenant_id AND q.lot_id=r.lot_id AND q.quality_status='RELEASED'
         WHERE l.tenant_id=$1 AND l.id=$2 AND r.id=$3 AND l.line_kind='PRODUCT'
           AND l.base_unit_code=a.base_unit_code AND r.quantity=ra.allocated_quantity`,
          [context.actor.companyId, input.salesOrderLineId, input.productionRollId],
        )
      ).rows[0];
      if (!source)
        throw new DomainError(
          'not_found',
          'Eligible sales line and released production roll not found',
        );
      const gates = (
        await tx.query<{ gates: JsonObject }>(
          'SELECT shipment_line_gates($1,$2,$3,$4,$5,$6,$7) AS gates',
          [
            context.actor.companyId,
            source.sales_order_id,
            input.salesOrderLineId,
            source.production_order_id,
            input.productionRollId,
            source.finished_lot_id,
            source.quantity,
          ],
        )
      ).rows[0]?.gates;
      const payment = (
        await tx.query<{ payment: JsonObject }>(
          "SELECT shipment_payment_gate($1,$2,'ORDER_RELEASE') AS payment",
          [context.actor.companyId, source.sales_order_id],
        )
      ).rows[0]?.payment;
      const available =
        (
          await tx.query<{ quantity: string }>(
            'SELECT coalesce(sum(quantity),0)::text AS quantity FROM inventory_balances WHERE tenant_id=$1 AND lot_id=$2',
            [context.actor.companyId, source.finished_lot_id],
          )
        ).rows[0]?.quantity ?? '0';
      if (!gates || !payment)
        throw new DomainError('conflict', 'Shipment gate evidence is unavailable');
      const checks = {
        ...gates,
        paymentOk: payment.eligible === true,
        inventoryOk: Number(available) >= Number(source.quantity),
      };
      const failures = Object.entries(checks)
        .filter(([, ok]) => !ok)
        .map(([name]) => name);
      if (failures.length)
        throw new DomainError('conflict', `Shipment release blocked: ${failures.join(', ')}`);
      const snapshot = {
        ...checks,
        payment,
        inventoryQuantity: available,
        evaluatedAt: new Date().toISOString(),
        formulaVersion: 'KT-SHIP-2E-V1',
        failures: [],
      } as JsonObject;
      const requiredAmount =
        typeof payment.requiredAmount === 'string' || typeof payment.requiredAmount === 'number'
          ? String(payment.requiredAmount)
          : '0';
      const row = (
        await tx.query<{ id: string }>(
          `INSERT INTO shipment_release_requests(tenant_id,request_number,sales_order_id,production_order_id,finished_lot_id,requested_quantity,required_payment_amount,gate_snapshot,gate_hash,created_by,correlation_id,idempotency_key,sales_order_line_id,production_roll_id,request_hash)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
          [
            context.actor.companyId,
            input.requestNumber,
            source.sales_order_id,
            source.production_order_id,
            source.finished_lot_id,
            source.quantity,
            requiredAmount,
            snapshot,
            digest(snapshot),
            context.actor.employeeId,
            correlationId,
            input.idempotencyKey,
            input.salesOrderLineId,
            input.productionRollId,
            requestHash,
          ],
        )
      ).rows[0];
      if (!row) throw new Error('Shipment release request insert failed');
      const event = {
        releaseRequestId: row.id,
        sequence: 1,
        state: 'READY',
        reason: input.reason,
        evidence: { failures: [] },
      };
      await tx.query(
        `INSERT INTO shipment_release_events(tenant_id,release_request_id,sequence,state,reason,evidence,actor_id,correlation_id,idempotency_key,canonical_hash) VALUES($1,$2,1,'READY',$3,$4,$5,$6,$7,$8)`,
        [
          context.actor.companyId,
          row.id,
          input.reason,
          { failures: [] },
          context.actor.employeeId,
          correlationId,
          `${input.idempotencyKey}:event`,
          digest(event),
        ],
      );
      await writeShipmentReleaseAudit(tx, context.actor, row.id, correlationId, snapshot);
      return { id: row.id, state: 'READY', gateSnapshot: snapshot };
    });
  }

  public request(
    input: {
      requestNumber: string;
      salesOrderId: string;
      productionOrderId: string;
      finishedLotId: string;
      requestedQuantity: string;
      requiredPaymentAmount: string;
      reason: string;
      idempotencyKey: string;
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const gate = (
        await tx.query<{
          contract_ok: boolean;
          credit_ok: boolean;
          payment_ok: boolean;
          overdue_ok: boolean;
          order_link_ok: boolean;
          quality_ok: boolean;
          production_ok: boolean;
          cost_ok: boolean;
          available_quantity: string;
        }>(
          `SELECT
          EXISTS(SELECT 1 FROM sales_orders o JOIN contract_signature_evidence e ON e.tenant_id=o.tenant_id AND e.id=o.signature_evidence_id WHERE o.tenant_id=$1 AND o.id=$2 AND o.status='RELEASED') contract_ok,
          EXISTS(SELECT 1 FROM sales_orders o JOIN effective_credit_decisions c ON c.tenant_id=o.tenant_id AND c.id=o.credit_decision_id WHERE o.tenant_id=$1 AND o.id=$2 AND c.effective_status='APPROVED' AND c.valid_until>now()) credit_ok,
          coalesce((SELECT sum(a.amount) FROM ar_documents d JOIN ar_open_items i ON i.tenant_id=d.tenant_id AND i.ar_document_id=d.id JOIN allocation_entries a ON a.tenant_id=i.tenant_id AND a.ar_open_item_id=i.id WHERE d.tenant_id=$1 AND d.sales_order_id=$2),0)>=$5::numeric payment_ok,
          NOT EXISTS(SELECT 1 FROM ar_documents d JOIN ar_open_item_balances b ON b.tenant_id=d.tenant_id AND b.ar_document_id=d.id WHERE d.tenant_id=$1 AND d.sales_order_id=$2 AND d.document_type='INVOICE' AND b.due_at<now() AND b.remaining_amount>0) overdue_ok,
          EXISTS(SELECT 1 FROM production_orders p JOIN mrp_proposals mp ON mp.tenant_id=p.tenant_id AND mp.id=p.mrp_proposal_id JOIN mrp_demand_snapshots d ON d.tenant_id=mp.tenant_id AND d.mrp_run_id=mp.mrp_run_id AND d.item_version_id=p.item_version_id WHERE p.tenant_id=$1 AND p.id=$3 AND d.source_type IN('SALES_ORDER','SALES-ORDER') AND d.source_id=$2) order_link_ok,
          EXISTS(SELECT 1 FROM inventory_lot_effective_quality q WHERE q.tenant_id=$1 AND q.lot_id=$4 AND q.quality_status='RELEASED') quality_ok,
          EXISTS(SELECT 1 FROM production_orders p JOIN production_order_effective_states s ON s.tenant_id=p.tenant_id AND s.production_order_id=p.id JOIN production_rolls r ON r.tenant_id=p.tenant_id AND r.production_order_id=p.id AND r.lot_id=$4 WHERE p.tenant_id=$1 AND p.id=$3 AND s.state IN('COMPLETED','CLOSED')) production_ok,
          EXISTS(SELECT 1 FROM production_cost_runs c JOIN production_cost_run_effective_states s ON s.tenant_id=c.tenant_id AND s.cost_run_id=c.id WHERE c.tenant_id=$1 AND c.production_order_id=$3 AND s.state='APPROVED') cost_ok,
          coalesce((SELECT sum(b.quantity) FROM inventory_balances b WHERE b.tenant_id=$1 AND b.lot_id=$4),0)::text available_quantity`,
          [
            context.actor.companyId,
            input.salesOrderId,
            input.productionOrderId,
            input.finishedLotId,
            input.requiredPaymentAmount,
          ],
        )
      ).rows[0];
      if (!gate) throw new DomainError('not_found', 'Shipment dependencies not found');
      const quantityOk = Number(gate.available_quantity) >= Number(input.requestedQuantity);
      const failures = Object.entries({
        contract: gate.contract_ok,
        credit: gate.credit_ok,
        payment: gate.payment_ok,
        overdue: gate.overdue_ok,
        orderLink: gate.order_link_ok,
        quality: gate.quality_ok,
        production: gate.production_ok,
        cost: gate.cost_ok,
        inventory: quantityOk,
      })
        .filter(([, ok]) => !ok)
        .map(([name]) => name);
      const snapshot = {
        ...gate,
        quantityOk,
        failures,
        evaluatedAt: new Date().toISOString(),
        formulaVersion: 'KT-L18-V1',
      };
      const row = (
        await tx.query<{ id: string }>(
          `INSERT INTO shipment_release_requests(tenant_id,request_number,sales_order_id,production_order_id,finished_lot_id,requested_quantity,required_payment_amount,gate_snapshot,gate_hash,created_by,correlation_id,idempotency_key)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [
            context.actor.companyId,
            input.requestNumber,
            input.salesOrderId,
            input.productionOrderId,
            input.finishedLotId,
            input.requestedQuantity,
            input.requiredPaymentAmount,
            snapshot,
            digest(snapshot),
            context.actor.employeeId,
            correlationId,
            input.idempotencyKey,
          ],
        )
      ).rows[0];
      if (!row) throw new Error('Shipment release request insert failed');
      const state = failures.length ? 'EXCEPTION_PENDING' : 'READY';
      const event = {
        releaseRequestId: row.id,
        sequence: 1,
        state,
        reason: input.reason,
        evidence: { failures },
      };
      await tx.query(
        `INSERT INTO shipment_release_events(tenant_id,release_request_id,sequence,state,reason,evidence,actor_id,correlation_id,idempotency_key,canonical_hash) VALUES($1,$2,1,$3,$4,$5,$6,$7,$8,$9)`,
        [
          context.actor.companyId,
          row.id,
          state,
          input.reason,
          { failures },
          context.actor.employeeId,
          correlationId,
          `${input.idempotencyKey}:event`,
          digest(event),
        ],
      );
      await writeShipmentReleaseAudit(tx, context.actor, row.id, correlationId, snapshot);
      return { id: row.id, state, gateSnapshot: snapshot };
    });
  }

  public transition(
    releaseRequestId: string,
    state: 'APPROVED' | 'REJECTED' | 'RELEASED',
    input: { reason: string; evidence: JsonObject; idempotencyKey: string },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const current = (
        await tx.query<{ sequence: number; created_by: string }>(
          'SELECT s.sequence,r.created_by FROM shipment_release_effective_states s JOIN shipment_release_requests r ON r.tenant_id=s.tenant_id AND r.id=s.release_request_id WHERE s.tenant_id=$1 AND s.release_request_id=$2',
          [context.actor.companyId, releaseRequestId],
        )
      ).rows[0];
      if (!current) throw new DomainError('not_found', 'Shipment release request not found');
      if (
        (state === 'APPROVED' || state === 'REJECTED') &&
        current.created_by === context.actor.employeeId
      )
        throw new DomainError('forbidden', 'Shipment requester cannot approve own exception');
      const event = {
        releaseRequestId,
        sequence: current.sequence + 1,
        state,
        reason: input.reason,
        evidence: input.evidence,
      };
      await tx.query(
        `INSERT INTO shipment_release_events(tenant_id,release_request_id,sequence,state,reason,evidence,actor_id,correlation_id,idempotency_key,canonical_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          context.actor.companyId,
          releaseRequestId,
          event.sequence,
          state,
          input.reason,
          input.evidence,
          context.actor.employeeId,
          correlationId,
          input.idempotencyKey,
          digest(event),
        ],
      );
      return event;
    });
  }

  public confirmShipment(
    releaseRequestId: string,
    input: {
      shipmentNumber: string;
      warehouseIssueId: string;
      quantity: string;
      carrierName: string;
      trackingNumber: string;
      idempotencyKey: string;
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const payload = { releaseRequestId, ...input };
      const requestHash = digest(payload);
      const replay = (
        await tx.query<{ id: string; canonical_hash: string; state: string }>(
          `SELECT sh.id,sh.canonical_hash,s.state FROM shipments sh
         JOIN shipment_effective_states s ON s.tenant_id=sh.tenant_id AND s.shipment_id=sh.id
         WHERE sh.tenant_id=$1 AND sh.idempotency_key=$2`,
          [context.actor.companyId, input.idempotencyKey],
        )
      ).rows[0];
      if (replay) {
        if (replay.canonical_hash !== requestHash)
          throw new DomainError('conflict', 'Idempotency key is already bound to another shipment');
        return { id: replay.id, state: replay.state };
      }
      const issue = (
        await tx.query<{
          quantity: string;
          release_request_id: string;
          state: string;
          sales_order_id: string;
        }>(
          `SELECT wi.quantity::text,wi.release_request_id,ws.state,r.sales_order_id
         FROM warehouse_issues wi
         JOIN warehouse_issue_effective_states ws ON ws.tenant_id=wi.tenant_id AND ws.warehouse_issue_id=wi.id
         JOIN shipment_release_requests r ON r.tenant_id=wi.tenant_id AND r.id=wi.release_request_id
         JOIN shipment_release_effective_states rs ON rs.tenant_id=r.tenant_id AND rs.release_request_id=r.id
         WHERE wi.tenant_id=$1 AND wi.id=$2 AND wi.release_request_id=$3 AND rs.state='RELEASED'
         FOR UPDATE OF wi`,
          [context.actor.companyId, input.warehouseIssueId, releaseRequestId],
        )
      ).rows[0];
      if (issue?.state !== 'POSTED')
        throw new DomainError(
          'conflict',
          'A posted warehouse issue is required before shipment confirmation',
        );
      const payment = (
        await tx.query<{ gate: JsonObject }>(
          "SELECT shipment_payment_gate($1,$2,'SHIPMENT') gate",
          [context.actor.companyId, issue.sales_order_id],
        )
      ).rows[0]?.gate;
      if (payment?.eligible !== true)
        throw new DomainError(
          'conflict',
          'The signed payment stage is not satisfied for shipment confirmation',
        );
      const planVersionId = typeof payment.planVersionId === 'string' ? payment.planVersionId : '';
      const stageNumber = Number(payment.stageNumber);
      const stageCode = typeof payment.stageCode === 'string' ? payment.stageCode : '';
      if (!planVersionId || !Number.isInteger(stageNumber) || !stageCode)
        throw new DomainError('conflict', 'The signed payment stage evidence is incomplete');
      const confirmedAt = new Date().toISOString();
      const row = (
        await tx.query<{ id: string }>(
          `INSERT INTO shipments(tenant_id,shipment_number,release_request_id,carrier_name,tracking_number,dispatched_at,actor_id,correlation_id,idempotency_key,canonical_hash,warehouse_issue_id,dispatched_quantity,payment_plan_version_id,payment_stage_number,payment_stage_code,payment_gate_snapshot)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
          [
            context.actor.companyId,
            input.shipmentNumber,
            releaseRequestId,
            input.carrierName,
            input.trackingNumber,
            null,
            context.actor.employeeId,
            correlationId,
            input.idempotencyKey,
            requestHash,
            input.warehouseIssueId,
            input.quantity,
            planVersionId,
            stageNumber,
            stageCode,
            payment,
          ],
        )
      ).rows[0];
      if (!row) throw new Error('Shipment confirmation insert failed');
      const event = {
        shipmentId: row.id,
        sequence: 1,
        state: 'CONFIRMED',
        occurredAt: confirmedAt,
        location: '待发运区',
        evidence: { allocatedQuantity: input.quantity },
      };
      await tx.query(
        `INSERT INTO shipment_events(tenant_id,shipment_id,sequence,state,occurred_at,location,evidence,actor_id,correlation_id,idempotency_key,canonical_hash)
         VALUES($1,$2,1,'CONFIRMED',$3,$4,$5,$6,$7,$8,$9)`,
        [
          context.actor.companyId,
          row.id,
          confirmedAt,
          event.location,
          event.evidence,
          context.actor.employeeId,
          correlationId,
          `${input.idempotencyKey}:confirmed`,
          digest(event),
        ],
      );
      await writeNextVersionEvidence(
        tx,
        'shipment',
        'shipment.confirmed',
        row.id,
        { actor: context.actor },
        correlationId,
        event,
      );
      return { id: row.id, ...event };
    });
  }

  public dispatchConfirmedShipment(
    shipmentId: string,
    input: { dispatchedAt: string; location: string; evidence: JsonObject; idempotencyKey: string },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const dispatchIntent = { shipmentId, ...input, state: 'DISPATCHED' };
      const dispatchHash = digest(dispatchIntent);
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `${context.actor.companyId}:shipment-dispatch:${input.idempotencyKey}`,
      ]);
      const replay = (
        await tx.query<{ canonical_hash: string }>(
          'SELECT canonical_hash FROM shipment_events WHERE tenant_id=$1 AND idempotency_key=$2',
          [context.actor.companyId, input.idempotencyKey],
        )
      ).rows[0];
      if (replay) {
        if (replay.canonical_hash !== dispatchHash)
          throw new DomainError(
            'conflict',
            'Idempotency key is already bound to another shipment event',
          );
        return dispatchIntent;
      }
      const current = (
        await tx.query<{ sequence: number; state: string; sales_order_id: string }>(
          `SELECT s.sequence,s.state,r.sales_order_id FROM shipments sh
         JOIN shipment_effective_states s ON s.tenant_id=sh.tenant_id AND s.shipment_id=sh.id
         JOIN shipment_release_requests r ON r.tenant_id=sh.tenant_id AND r.id=sh.release_request_id
         WHERE sh.tenant_id=$1 AND sh.id=$2 FOR UPDATE OF sh`,
          [context.actor.companyId, shipmentId],
        )
      ).rows[0];
      if (!current) throw new DomainError('not_found', 'Shipment not found');
      const payment = (
        await tx.query<{ gate: JsonObject }>(
          "SELECT shipment_payment_gate($1,$2,'SHIPMENT') gate",
          [context.actor.companyId, current.sales_order_id],
        )
      ).rows[0]?.gate;
      if (payment?.eligible !== true)
        throw new DomainError('conflict', 'The signed payment stage is not satisfied for dispatch');
      const evidence = { ...input.evidence, paymentGate: payment };
      const event = {
        shipmentId,
        sequence: current.sequence + 1,
        state: 'DISPATCHED',
        occurredAt: input.dispatchedAt,
        location: input.location,
        evidence,
      };
      if (current.state !== 'CONFIRMED')
        throw new DomainError('conflict', 'Only a confirmed shipment can depart');
      await tx.query(
        `INSERT INTO shipment_events(tenant_id,shipment_id,sequence,state,occurred_at,location,evidence,actor_id,correlation_id,idempotency_key,canonical_hash)
         VALUES($1,$2,$3,'DISPATCHED',$4,$5,$6,$7,$8,$9,$10)`,
        [
          context.actor.companyId,
          shipmentId,
          event.sequence,
          input.dispatchedAt,
          input.location,
          evidence,
          context.actor.employeeId,
          correlationId,
          input.idempotencyKey,
          dispatchHash,
        ],
      );
      await writeNextVersionEvidence(
        tx,
        'shipment',
        'shipment.dispatched',
        shipmentId,
        { actor: context.actor },
        correlationId,
        event,
      );
      return event;
    });
  }

  public cancelConfirmedShipment(
    shipmentId: string,
    input: { reason: string; idempotencyKey: string },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const cancelIntent = { shipmentId, state: 'CANCELLED', reason: input.reason };
      const cancelHash = digest(cancelIntent);
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `${context.actor.companyId}:shipment-cancel:${input.idempotencyKey}`,
      ]);
      const replay = (
        await tx.query<{ canonical_hash: string }>(
          'SELECT canonical_hash FROM shipment_events WHERE tenant_id=$1 AND idempotency_key=$2',
          [context.actor.companyId, input.idempotencyKey],
        )
      ).rows[0];
      if (replay) {
        if (replay.canonical_hash !== cancelHash)
          throw new DomainError(
            'conflict',
            'Idempotency key is already bound to another shipment action',
          );
        return cancelIntent;
      }
      const current = (
        await tx.query<{ sequence: number; state: string }>(
          `SELECT s.sequence,s.state FROM shipments sh
         JOIN shipment_effective_states s ON s.tenant_id=sh.tenant_id AND s.shipment_id=sh.id
         WHERE sh.tenant_id=$1 AND sh.id=$2 FOR UPDATE OF sh`,
          [context.actor.companyId, shipmentId],
        )
      ).rows[0];
      if (!current) throw new DomainError('not_found', 'Shipment not found');
      const event = {
        shipmentId,
        sequence: current.sequence + 1,
        state: 'CANCELLED',
        reason: input.reason,
        evidence: { allocationReleased: true },
      };
      if (current.state !== 'CONFIRMED')
        throw new DomainError('conflict', 'Only an undeparted shipment can be cancelled');
      await tx.query(
        `INSERT INTO shipment_events(tenant_id,shipment_id,sequence,state,occurred_at,location,evidence,actor_id,correlation_id,idempotency_key,canonical_hash)
         VALUES($1,$2,$3,'CANCELLED',now(),'待发运区',$4,$5,$6,$7,$8)`,
        [
          context.actor.companyId,
          shipmentId,
          event.sequence,
          { ...event.evidence, reason: input.reason },
          context.actor.employeeId,
          correlationId,
          input.idempotencyKey,
          cancelHash,
        ],
      );
      await writeNextVersionEvidence(
        tx,
        'shipment',
        'shipment.cancelled-before-dispatch',
        shipmentId,
        { actor: context.actor },
        correlationId,
        event,
      );
      return event;
    });
  }

  /** Compatibility path: older callers record confirmation and departure together. */
  public dispatch(
    releaseRequestId: string,
    input: {
      shipmentNumber: string;
      carrierName: string;
      trackingNumber: string;
      dispatchedAt: string;
      location: string;
      evidence: JsonObject;
      idempotencyKey: string;
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const payload = { releaseRequestId, ...input };
      const requestHash = digest(payload);
      const replay = (
        await tx.query<{ id: string; canonical_hash: string }>(
          'SELECT id,canonical_hash FROM shipments WHERE tenant_id=$1 AND idempotency_key=$2',
          [context.actor.companyId, input.idempotencyKey],
        )
      ).rows[0];
      if (replay) {
        if (replay.canonical_hash !== requestHash)
          throw new DomainError('conflict', 'Idempotency key is already bound to another shipment');
        return { id: replay.id, state: 'DISPATCHED' };
      }
      const issue = (
        await tx.query<{ id: string; quantity: string; sales_order_id: string }>(
          `SELECT wi.id,wi.quantity::text,r.sales_order_id FROM warehouse_issues wi
         JOIN warehouse_issue_effective_states ws ON ws.tenant_id=wi.tenant_id AND ws.warehouse_issue_id=wi.id AND ws.state='POSTED'
         JOIN shipment_release_requests r ON r.tenant_id=wi.tenant_id AND r.id=wi.release_request_id
         JOIN shipment_release_effective_states rs ON rs.tenant_id=r.tenant_id AND rs.release_request_id=r.id AND rs.state='RELEASED'
         WHERE wi.tenant_id=$1 AND wi.release_request_id=$2 FOR UPDATE OF wi`,
          [context.actor.companyId, releaseRequestId],
        )
      ).rows[0];
      if (!issue)
        throw new DomainError('conflict', 'A posted warehouse issue is required before dispatch');
      const payment = (
        await tx.query<{ gate: JsonObject }>(
          "SELECT shipment_payment_gate($1,$2,'SHIPMENT') gate",
          [context.actor.companyId, issue.sales_order_id],
        )
      ).rows[0]?.gate;
      if (payment?.eligible !== true)
        throw new DomainError('conflict', 'The signed payment stage is not satisfied for dispatch');
      const planVersionId = typeof payment.planVersionId === 'string' ? payment.planVersionId : '';
      const stageNumber = Number(payment.stageNumber);
      const stageCode = typeof payment.stageCode === 'string' ? payment.stageCode : '';
      if (!planVersionId || !Number.isInteger(stageNumber) || !stageCode)
        throw new DomainError('conflict', 'The signed payment stage evidence is incomplete');
      const row = (
        await tx.query<{ id: string }>(
          `INSERT INTO shipments(tenant_id,shipment_number,release_request_id,carrier_name,tracking_number,dispatched_at,actor_id,correlation_id,idempotency_key,canonical_hash,warehouse_issue_id,dispatched_quantity,payment_plan_version_id,payment_stage_number,payment_stage_code,payment_gate_snapshot)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
          [
            context.actor.companyId,
            input.shipmentNumber,
            releaseRequestId,
            input.carrierName,
            input.trackingNumber,
            input.dispatchedAt,
            context.actor.employeeId,
            correlationId,
            input.idempotencyKey,
            requestHash,
            issue.id,
            issue.quantity,
            planVersionId,
            stageNumber,
            stageCode,
            payment,
          ],
        )
      ).rows[0];
      if (!row) throw new Error('Shipment insert failed');
      const confirmed = {
        shipmentId: row.id,
        sequence: 1,
        state: 'CONFIRMED',
        occurredAt: input.dispatchedAt,
        location: '待发运区',
        evidence: { allocatedQuantity: issue.quantity },
      };
      const departure = {
        shipmentId: row.id,
        sequence: 2,
        state: 'DISPATCHED',
        occurredAt: input.dispatchedAt,
        location: input.location,
        evidence: { ...input.evidence, paymentGate: payment },
      };
      for (const [event, key] of [
        [confirmed, `${input.idempotencyKey}:confirmed`],
        [departure, `${input.idempotencyKey}:event`],
      ] as const) {
        await tx.query(
          `INSERT INTO shipment_events(tenant_id,shipment_id,sequence,state,occurred_at,location,evidence,actor_id,correlation_id,idempotency_key,canonical_hash)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            context.actor.companyId,
            row.id,
            event.sequence,
            event.state,
            event.occurredAt,
            event.location,
            event.evidence,
            context.actor.employeeId,
            correlationId,
            key,
            digest(event),
          ],
        );
      }
      return { id: row.id, ...departure };
    });
  }

  public track(
    shipmentId: string,
    state: 'IN_TRANSIT' | 'DELIVERED',
    input: { occurredAt: string; location: string; evidence: JsonObject; idempotencyKey: string },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const current = (
        await tx.query<{ sequence: number }>(
          'SELECT sequence FROM shipment_effective_states WHERE tenant_id=$1 AND shipment_id=$2',
          [context.actor.companyId, shipmentId],
        )
      ).rows[0];
      if (!current) throw new DomainError('not_found', 'Shipment not found');
      const event = {
        shipmentId,
        sequence: current.sequence + 1,
        state,
        occurredAt: input.occurredAt,
        location: input.location,
        evidence: input.evidence,
      };
      await tx.query(
        `INSERT INTO shipment_events(tenant_id,shipment_id,sequence,state,occurred_at,location,evidence,actor_id,correlation_id,idempotency_key,canonical_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          context.actor.companyId,
          shipmentId,
          event.sequence,
          state,
          input.occurredAt,
          input.location,
          input.evidence,
          context.actor.employeeId,
          correlationId,
          input.idempotencyKey,
          digest(event),
        ],
      );
      return event;
    });
  }
}
