import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PostgresShipmentRepository } from '../src/shipment-repositories.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';
import { createShipmentProductionSource } from './fixtures/shipment-production-source.js';

describe('ten-unit product shipment capacity on real PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof ownedCommercialGraph>> | undefined;

  beforeEach(async () => {
    fixture = await ownedCommercialGraph({
      shipmentProduct: {
        sku: `SHIP-CAP-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`,
        name: 'Independent shipment capacity product',
        baseUnitCode: 'M2',
        requiredAt: '2026-12-15',
        quantity: '10',
      },
    });
  }, 30_000);

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it('prevents concurrent double allocation and dispatches the posted seven-unit roll', async () => {
    const { db, context, graph, reviewerEmployee } = requiredFixture();
    expect(graph.orderLineId).toMatch(/^[0-9a-f-]{36}$/iu);
    expect(graph.itemVersionId).toMatch(/^[0-9a-f-]{36}$/iu);
    expect(graph.requiredAt).toBe('2026-12-15');

    const orderEvidence = await db.query<{
      status: string;
      line_kind: string;
      quantity: string;
      base_quantity: string;
      item_version_id: string;
      required_at: string;
      ar_amount: string;
      allocated_amount: string;
      ar_remaining: string;
      ar_due_at: string;
    }>(
      `SELECT o.status,l.line_kind,l.quantity::text,l.base_quantity::text,l.item_version_id,
              l.required_at::text,
              (SELECT coalesce(sum(d.amount),0)::text FROM ar_documents d
                WHERE d.tenant_id=o.tenant_id AND d.sales_order_id=o.id) AS ar_amount,
              (SELECT coalesce(sum(a.amount),0)::text FROM ar_documents d
                JOIN ar_open_items i ON i.tenant_id=d.tenant_id AND i.ar_document_id=d.id
                JOIN allocation_entries a ON a.tenant_id=i.tenant_id AND a.ar_open_item_id=i.id
               WHERE d.tenant_id=o.tenant_id AND d.sales_order_id=o.id) AS allocated_amount,
              (SELECT coalesce(sum(b.remaining_amount),0)::text FROM ar_documents d
                JOIN ar_open_item_balances b ON b.tenant_id=d.tenant_id AND b.ar_document_id=d.id
               WHERE d.tenant_id=o.tenant_id AND d.sales_order_id=o.id) AS ar_remaining,
              (SELECT min(b.due_at)::date::text FROM ar_documents d
                JOIN ar_open_item_balances b ON b.tenant_id=d.tenant_id AND b.ar_document_id=d.id
               WHERE d.tenant_id=o.tenant_id AND d.sales_order_id=o.id) AS ar_due_at
         FROM sales_orders o JOIN sales_order_lines l ON l.tenant_id=o.tenant_id AND l.sales_order_id=o.id
        WHERE o.tenant_id=$1 AND o.id=$2 AND l.id=$3`,
      [context.actor.companyId, graph.orderId, graph.orderLineId],
    );
    expect(orderEvidence.rows).toEqual([
      {
        status: 'RELEASED',
        line_kind: 'PRODUCT',
        quantity: '10.000000',
        base_quantity: '10.000000',
        item_version_id: graph.itemVersionId,
        required_at: graph.requiredAt,
        ar_amount: '950000.000000',
        allocated_amount: '950000.000000',
        ar_remaining: '0.000000',
        ar_due_at: '2099-12-31',
      },
    ]);
    const shipmentPlan = await db.query<{
      shipment_stages: number;
      minimum_shipment_due: string;
      maximum_shipment_due: string;
    }>(
      `SELECT count(*) FILTER (WHERE s.due_event='SHIPMENT')::int AS shipment_stages,
              min(s.cumulative_due_amount)::text AS minimum_shipment_due,
              max(s.cumulative_due_amount)::text AS maximum_shipment_due
         FROM sales_orders o
         JOIN contract_payment_plan_versions p ON p.tenant_id=o.tenant_id AND p.id=o.payment_plan_version_id
         JOIN contract_payment_plan_stages s ON s.tenant_id=p.tenant_id AND s.plan_version_id=p.id
        WHERE o.tenant_id=$1 AND o.id=$2 AND s.due_event='SHIPMENT'`,
      [context.actor.companyId, graph.orderId],
    );
    expect(shipmentPlan.rows).toEqual([
      {
        shipment_stages: 3,
        minimum_shipment_due: '950000.000000',
        maximum_shipment_due: '950000.000000',
      },
    ]);
    const paidStages = await db.query<{
      order_release_eligible: boolean;
      shipment_eligible: boolean;
    }>(
      `SELECT (shipment_payment_gate($1,$2,'ORDER_RELEASE')->>'eligible')::boolean AS order_release_eligible,
              (shipment_payment_gate($1,$2,'SHIPMENT')->>'eligible')::boolean AS shipment_eligible`,
      [context.actor.companyId, graph.orderId],
    );
    expect(paidStages.rows).toEqual([{ order_release_eligible: true, shipment_eligible: true }]);

    const source = await createShipmentProductionSource(db, context, {
      orderId: graph.orderId,
      orderLineId: graph.orderLineId,
      itemVersionId: graph.itemVersionId,
      requiredAt: graph.requiredAt,
      costApprover: {
        actor: { companyId: context.actor.companyId, employeeId: reviewerEmployee },
        scopes: ['COMPANY'],
        anchors: [],
      },
    });
    expect(source.rolls.map((roll) => roll.quantity)).toEqual(['7', '3']);
    const sevenUnitRoll = source.rolls[0];
    if (!sevenUnitRoll) throw new Error('Seven-unit physical roll was not created');

    const warehouse = new PostgresShipmentRepository(db);
    const request = await warehouse.requestForRoll(
      {
        requestNumber: `SHIP-CAP-REQUEST-${randomUUID()}`,
        salesOrderLineId: graph.orderLineId,
        productionRollId: sevenUnitRoll.id,
        reason: 'Request whole seven-unit physical roll',
        idempotencyKey: `SHIP-CAP-REQUEST-${randomUUID()}`,
      },
      context,
      randomUUID(),
    );
    expect(request.state).toBe('READY');
    await warehouse.transition(
      request.id,
      'RELEASED',
      {
        reason: 'Release eligible seven-unit shipment request',
        evidence: { source: 'shipment-capacity-postgres-integration' },
        idempotencyKey: `SHIP-CAP-RELEASE-${randomUUID()}`,
      },
      context,
      randomUUID(),
    );
    const issue = await warehouse.createWarehouseIssue(
      {
        issueNumber: `SHIP-CAP-ISSUE-${randomUUID()}`,
        releaseRequestId: request.id,
        locationId: source.locationId,
        reason: 'Issue the exact seven-unit roll',
        idempotencyKey: `SHIP-CAP-ISSUE-${randomUUID()}`,
      },
      context,
      randomUUID(),
    );
    await warehouse.postWarehouseIssue(
      issue.id,
      {
        reason: 'Post the seven-unit warehouse issue',
        evidence: { source: 'shipment-capacity-postgres-integration' },
        idempotencyKey: `SHIP-CAP-POST-${randomUUID()}`,
      },
      context,
      randomUUID(),
    );

    const attempts = [
      { correlationId: randomUUID(), key: `SHIP-CAP-CONFIRM-A-${randomUUID()}` },
      { correlationId: randomUUID(), key: `SHIP-CAP-CONFIRM-B-${randomUUID()}` },
    ] as const;
    const confirmations = await Promise.allSettled(
      attempts.map(({ key, correlationId }) =>
        warehouse.confirmShipment(
          request.id,
          {
            shipmentNumber: `SHIP-CAP-NUM-${key}`,
            warehouseIssueId: issue.id,
            quantity: '7',
            carrierName: 'Synthetic carrier',
            trackingNumber: `TRACK-${key}`,
            idempotencyKey: key,
          },
          context,
          correlationId,
        ),
      ),
    );
    const winners = confirmations.filter((result) => result.status === 'fulfilled');
    const losers = confirmations.filter((result) => result.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    if (losers[0]?.status !== 'rejected')
      throw new Error('Concurrent losing request was not rejected');
    expect((losers[0].reason as { code?: string }).code).toBe('P0001');

    const winnerIndex = confirmations.findIndex((result) => result.status === 'fulfilled');
    const winner = winners[0];
    if (winner?.status !== 'fulfilled')
      throw new Error('Successful shipment confirmation is missing');
    const winnerAttempt = attempts[winnerIndex];
    if (!winnerAttempt) throw new Error('Successful shipment command correlation is missing');
    const loserAttempt = attempts[1 - winnerIndex];
    if (!loserAttempt) throw new Error('Rejected shipment command correlation is missing');
    const after = await db.query<{
      shipment_count: number;
      allocated_quantity: string;
      confirmed_events: number;
      winner_matches: number;
      winner_audits: number;
      winner_outbox: number;
      rejected_rows: number;
      rejected_events: number;
      rejected_audits: number;
      rejected_outbox: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM shipments WHERE tenant_id=$1 AND warehouse_issue_id=$2) AS shipment_count,
         (SELECT coalesce(sum(dispatched_quantity),0)::text FROM shipments WHERE tenant_id=$1 AND warehouse_issue_id=$2) AS allocated_quantity,
         (SELECT count(*)::int FROM shipment_events e JOIN shipments s ON s.tenant_id=e.tenant_id AND s.id=e.shipment_id
           WHERE e.tenant_id=$1 AND s.warehouse_issue_id=$2 AND e.state='CONFIRMED') AS confirmed_events,
         (SELECT count(*)::int FROM shipments s JOIN shipment_events e ON e.tenant_id=s.tenant_id AND e.shipment_id=s.id
         JOIN audit_events a ON a.organization_id=s.tenant_id AND a.correlation_id=s.correlation_id
           AND a.target_id=s.id AND a.actor_id=s.actor_id
           JOIN domain_event_outbox o ON o.tenant_id=s.tenant_id AND o.correlation_id=s.correlation_id AND o.aggregate_id=s.id
          WHERE s.tenant_id=$1 AND s.id=$3 AND s.idempotency_key=$4 AND s.actor_id=$5 AND s.correlation_id=$6
            AND e.state='CONFIRMED' AND e.actor_id=$5 AND e.correlation_id=$6
            AND a.action='shipment.confirmed' AND a.outcome='SUCCESS' AND a.actor_id=$5
            AND o.event_type='shipment.confirmed') AS winner_matches,
         (SELECT count(*)::int FROM audit_events a WHERE a.organization_id=$1 AND a.correlation_id=$6
           AND a.action='shipment.confirmed' AND a.outcome='SUCCESS') AS winner_audits,
         (SELECT count(*)::int FROM domain_event_outbox o WHERE o.tenant_id=$1 AND o.correlation_id=$6
           AND o.event_type='shipment.confirmed') AS winner_outbox,
         (SELECT count(*)::int FROM shipments s WHERE s.tenant_id=$1 AND s.idempotency_key=$7) AS rejected_rows,
         (SELECT count(*)::int FROM shipment_events e WHERE e.tenant_id=$1 AND e.correlation_id=$8) AS rejected_events,
         (SELECT count(*)::int FROM audit_events a WHERE a.organization_id=$1 AND a.correlation_id=$8) AS rejected_audits,
         (SELECT count(*)::int FROM domain_event_outbox o WHERE o.tenant_id=$1 AND o.correlation_id=$8) AS rejected_outbox`,
      [
        context.actor.companyId,
        issue.id,
        winner.value.id,
        winnerAttempt.key,
        context.actor.employeeId,
        winnerAttempt.correlationId,
        loserAttempt.key,
        loserAttempt.correlationId,
      ],
    );
    expect(after.rows).toEqual([
      {
        shipment_count: 1,
        allocated_quantity: '7.000000',
        confirmed_events: 1,
        winner_matches: 1,
        winner_audits: 1,
        winner_outbox: 1,
        rejected_rows: 0,
        rejected_events: 0,
        rejected_audits: 0,
        rejected_outbox: 0,
      },
    ]);
    const dispatchedAt = new Date().toISOString();
    const dispatchCorrelation = randomUUID();
    const dispatch = await warehouse.dispatchConfirmedShipment(
      winner.value.id,
      {
        dispatchedAt,
        location: 'Synthetic warehouse',
        evidence: { reference: 'DISPATCH-01' },
        idempotencyKey: `SHIP-CAP-DISPATCH-${randomUUID()}`,
      },
      context,
      dispatchCorrelation,
    );
    expect(dispatch).toMatchObject({ shipmentId: winner.value.id, state: 'DISPATCHED' });
    expect(
      await db.query(
        `SELECT s.state,
                (SELECT count(*)::int FROM shipment_events WHERE tenant_id=$1 AND shipment_id=$2
                   AND state='DISPATCHED' AND correlation_id=$3) AS dispatched_events,
                (SELECT count(*)::int FROM audit_events WHERE organization_id=$1 AND target_id=$2
                   AND action='shipment.dispatched' AND correlation_id=$3 AND outcome='SUCCESS') AS audits,
                (SELECT count(*)::int FROM domain_event_outbox WHERE tenant_id=$1 AND aggregate_id=$2
                   AND event_type='shipment.dispatched' AND correlation_id=$3) AS outbox
             FROM shipment_effective_states s WHERE s.tenant_id=$1 AND s.shipment_id=$2`,
        [context.actor.companyId, winner.value.id, dispatchCorrelation],
      ),
    ).toMatchObject({
      rows: [{ state: 'DISPATCHED', dispatched_events: 1, audits: 1, outbox: 1 }],
    });
  }, 60_000);

  function requiredFixture() {
    if (!fixture) throw new Error('Shipment capacity commercial fixture missing');
    return fixture;
  }
});
