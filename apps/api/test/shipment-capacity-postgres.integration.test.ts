import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuthorizationContext } from '@kingturf/domain';
import type { ApiDependencies } from '../src/app.js';
import { PostgresComplaintRepository } from '../src/complaint-repositories.js';
import { PostgresQualityRepository } from '../src/quality-repositories.js';
import { PostgresShipmentRepository } from '../src/shipment-repositories.js';
import { dispatchFastifyRouteGroup } from '../src/routes/fastify/registry.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';
import { createShipmentProductionSource } from './fixtures/shipment-production-source.js';

const idOf = (row: Readonly<Record<string, unknown>>): string => {
  if (typeof row.id !== 'string') throw new Error('Expected a shipment fixture ID');
  return row.id;
};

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
        shipmentStageCount: 2,
      },
    });
  }, 30_000);

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it('serves quarantine and putaway choices through the shipment return grant and tenant scope', async () => {
    const { db, context } = requiredFixture();
    const otherTenant = randomUUID();
    const storageId = randomUUID();
    const quarantineId = randomUUID();
    await db.query(
      "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'SHIP-OTHER','Other company','COMPANY')",
      [otherTenant],
    );
    await db.query(
      `INSERT INTO inventory_locations(id,tenant_id,code,name,location_type,active) VALUES
         ($1,$3,'LOCAL-STORE','Local storage','STORAGE',true),
         ($2,$3,'LOCAL-QUARANTINE','Local quarantine','QUARANTINE',true),
         ($5,$3,'INACTIVE-STORE','Inactive storage','STORAGE',false),
         ($6,$4,'OTHER-STORE','Other tenant storage','STORAGE',true)`,
      [storageId, quarantineId, context.actor.companyId, otherTenant, randomUUID(), randomUUID()],
    );
    const dependencies = {
      shipments: new PostgresShipmentRepository(db),
      commercial: {},
    } as unknown as ApiDependencies;
    const authorization: AuthorizationContext = {
      actor: context.actor,
      permissions: new Map([
        ['shipment:return', { scopes: context.scopes, fields: ['id', 'code', 'name'] }],
      ]),
    };
    const read = (suffix: string, auth = authorization) =>
      dispatchFastifyRouteGroup(
        { method: 'GET', pathname: `/api/v1/shipment-return-${suffix}`, headers: {} },
        { authorization: auth, dependencies, correlationId: randomUUID() },
      );

    const putaway = await read('putaway-locations');
    expect(putaway?.statusCode).toBe(200);
    expect(putaway?.body).toEqual({
      items: [{ id: storageId, code: 'LOCAL-STORE', name: 'Local storage' }],
    });
    const quarantine = await read('locations');
    expect(quarantine?.statusCode).toBe(200);
    expect(quarantine?.body).toEqual({
      items: [{ id: quarantineId, code: 'LOCAL-QUARANTINE', name: 'Local quarantine' }],
    });
    const denied = await read('putaway-locations', { ...authorization, permissions: new Map() });
    expect(denied?.statusCode).toBe(403);
  }, 30_000);

  it('prevents concurrent double allocation and traces the winning delivery to its actual inspection', async () => {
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
        shipment_stages: 2,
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
    const drafts = await Promise.all(
      ['A', 'B'].map((label) =>
        warehouse.createWarehouseIssue(
          {
            issueNumber: `SHIP-CAP-ISSUE-${label}-${randomUUID()}`,
            releaseRequestId: request.id,
            locationId: source.locationId,
            reason: 'Issue the exact seven-unit roll',
            idempotencyKey: `SHIP-CAP-ISSUE-${randomUUID()}`,
          },
          context,
          randomUUID(),
        ),
      ),
    );
    const authorization: AuthorizationContext = {
      actor: context.actor,
      permissions: new Map([
        ['warehouse:issue', { scopes: context.scopes, fields: null, anchors: context.anchors }],
        ['shipment:read', { scopes: context.scopes, fields: null, anchors: context.anchors }],
      ]),
    };
    const dependencies = { shipments: warehouse, commercial: {} } as unknown as ApiDependencies;
    const postings = await Promise.all(
      drafts.map((draft) =>
        dispatchFastifyRouteGroup(
          {
            method: 'POST',
            pathname: `/api/v1/warehouse-issues/${draft.id}/post`,
            headers: {},
            body: {
              reason: 'Post the seven-unit warehouse issue',
              evidence: { source: 'shipment-capacity-postgres-integration' },
              idempotencyKey: `SHIP-CAP-POST-${randomUUID()}`,
            },
          },
          { authorization, dependencies, correlationId: randomUUID() },
        ),
      ),
    );
    expect(postings.map((response) => response?.statusCode).sort()).toEqual([200, 409]);
    expect(postings.find((response) => response?.statusCode === 409)?.body).toMatchObject({
      error: { code: 'conflict', message: '出库条件已变化，请刷新并核对放行状态、质量和库存。' },
    });
    const issue = drafts[postings.findIndex((response) => response?.statusCode === 200)];
    const rejectedIssue = drafts[postings.findIndex((response) => response?.statusCode === 409)];
    if (!issue || !rejectedIssue) throw new Error('Warehouse posting outcomes are missing');
    expect(
      (
        await db.query<{ state: string }>(
          'SELECT state FROM warehouse_issue_effective_states WHERE tenant_id=$1 AND warehouse_issue_id=$2',
          [context.actor.companyId, rejectedIssue.id],
        )
      ).rows,
    ).toEqual([{ state: 'DRAFT' }]);
    expect(
      (
        await db.query<{ warehouse_issue_id: string; quantity_delta: string }>(
          `SELECT source_id AS warehouse_issue_id,quantity_delta::text
           FROM inventory_movements WHERE tenant_id=$1 AND source_type='WAREHOUSE_ISSUE'
             AND source_id=ANY($2::uuid[])`,
          [context.actor.companyId, [issue.id, rejectedIssue.id]],
        )
      ).rows,
    ).toEqual([{ warehouse_issue_id: issue.id, quantity_delta: '-7.000000' }]);

    const preliminary = await warehouse.confirmShipment(
      request.id,
      {
        shipmentNumber: 'SHIP-CAP-CANCELLED',
        warehouseIssueId: issue.id,
        quantity: '7',
        carrierName: 'Synthetic carrier',
        trackingNumber: 'TRACK-CANCELLED',
        idempotencyKey: 'SHIP-CAP-CANCELLED',
      },
      context,
      randomUUID(),
    );
    await warehouse.cancelConfirmedShipment(
      preliminary.id,
      { reason: 'Free the undeparted reservation', idempotencyKey: 'SHIP-CAP-CANCEL' },
      context,
      randomUUID(),
    );
    expect(
      await db.query(
        `SELECT s.state, sh.payment_stage_number,
                (shipment_payment_gate($1,$3,'SHIPMENT')->>'stageNumber')::int AS next_stage
           FROM shipments sh JOIN shipment_effective_states s ON s.tenant_id=sh.tenant_id AND s.shipment_id=sh.id
          WHERE sh.tenant_id=$1 AND sh.id=$2`,
        [context.actor.companyId, preliminary.id, graph.orderId],
      ),
    ).toMatchObject({ rows: [{ state: 'CANCELLED', payment_stage_number: 2, next_stage: 2 }] });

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
      `WITH active_shipments AS (
         SELECT sh.* FROM shipments sh
           JOIN shipment_effective_states state ON state.tenant_id=sh.tenant_id AND state.shipment_id=sh.id
          WHERE sh.tenant_id=$1 AND sh.warehouse_issue_id=$2 AND state.state<>'CANCELLED'
       )
       SELECT
         (SELECT count(*)::int FROM active_shipments) AS shipment_count,
         (SELECT coalesce(sum(dispatched_quantity),0)::text FROM active_shipments) AS allocated_quantity,
         (SELECT count(*)::int FROM shipment_events e JOIN active_shipments s ON s.tenant_id=e.tenant_id AND s.id=e.shipment_id
           WHERE e.tenant_id=$1 AND e.state='CONFIRMED') AS confirmed_events,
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
    const threeUnitRoll = source.rolls[1];
    if (!threeUnitRoll) throw new Error('Three-unit physical roll was not created');
    const lastTicket = await confirmLastShipment(threeUnitRoll.id, source.locationId);
    expect(
      await db.query(`SELECT shipment_payment_gate($1,$2,'SHIPMENT')->>'reason' reason`, [
        context.actor.companyId,
        graph.orderId,
      ]),
    ).toMatchObject({ rows: [{ reason: 'PAYMENT_STAGE_NOT_AVAILABLE' }] });
    await expectDeliveredComplaintSource(winner.value.id, sevenUnitRoll.id, sevenUnitRoll.lotId);
    const lastDispatch = await warehouse.dispatchConfirmedShipment(
      lastTicket.id,
      {
        dispatchedAt: new Date().toISOString(),
        location: 'Synthetic warehouse',
        evidence: { reference: 'LAST-DISPATCH' },
        idempotencyKey: 'SHIP-CAP-DISPATCH-LAST',
      },
      context,
      randomUUID(),
    );
    expect(lastDispatch).toMatchObject({
      shipmentId: lastTicket.id,
      state: 'DISPATCHED',
      evidence: { paymentGate: { eligible: true, stageNumber: 3 } },
    });
    // Model a previously delivered ticket from before payment-stage fields existed.
    await db.transaction(async (tx) => {
      await tx.query('ALTER TABLE shipments DISABLE TRIGGER shipment_immutable');
      await tx.query(
        `UPDATE shipments SET warehouse_issue_id=NULL,dispatched_quantity=NULL,payment_plan_version_id=NULL,
           payment_stage_number=NULL,payment_stage_code=NULL,payment_gate_snapshot=NULL
          WHERE tenant_id=$1 AND id=$2`,
        [context.actor.companyId, winner.value.id],
      );
      await tx.query('ALTER TABLE shipments ENABLE TRIGGER shipment_immutable');
    });
    expect(
      await db.query(
        `SELECT (shipment_payment_gate($1,$2,'SHIPMENT')->>'reason') reason,
                (shipment_payment_gate($1,$2,'ORDER_RELEASE')->>'eligible')::boolean order_release_ok`,
        [context.actor.companyId, graph.orderId],
      ),
    ).toMatchObject({
      rows: [{ reason: 'HISTORICAL_SHIPMENT_STAGE_UNRESOLVED', order_release_ok: true }],
    });
  }, 60_000);

  async function confirmLastShipment(rollId: string, locationId: string) {
    const { db, context, graph } = requiredFixture();
    const warehouse = new PostgresShipmentRepository(db);
    const request = await warehouse.requestForRoll(
      {
        requestNumber: 'SHIP-CAP-LAST-REQUEST',
        salesOrderLineId: graph.orderLineId,
        productionRollId: rollId,
        reason: 'Release the remaining physical roll',
        idempotencyKey: 'SHIP-CAP-LAST-REQUEST',
      },
      context,
      randomUUID(),
    );
    await warehouse.transition(
      request.id,
      'RELEASED',
      { reason: 'Warehouse release', evidence: {}, idempotencyKey: 'SHIP-CAP-LAST-RELEASE' },
      context,
      randomUUID(),
    );
    const issue = await warehouse.createWarehouseIssue(
      {
        issueNumber: 'SHIP-CAP-LAST-ISSUE',
        releaseRequestId: request.id,
        locationId,
        reason: 'Post the remaining roll',
        idempotencyKey: 'SHIP-CAP-LAST-ISSUE',
      },
      context,
      randomUUID(),
    );
    await warehouse.postWarehouseIssue(
      issue.id,
      { reason: 'Post the remaining roll', evidence: {}, idempotencyKey: 'SHIP-CAP-LAST-POST' },
      context,
      randomUUID(),
    );
    return warehouse.confirmShipment(
      request.id,
      {
        shipmentNumber: 'SHIP-CAP-LAST-SHIPMENT',
        warehouseIssueId: issue.id,
        quantity: '3',
        carrierName: 'Synthetic carrier',
        trackingNumber: 'SHIP-CAP-LAST-TRACK',
        idempotencyKey: 'SHIP-CAP-LAST-CONFIRM',
      },
      context,
      randomUUID(),
    );
  }

  async function expectDeliveredComplaintSource(shipmentId: string, rollId: string, lotId: string) {
    const { db, context, graph, otherContext } = requiredFixture();
    const warehouse = new PostgresShipmentRepository(db);
    const complaints = new PostgresComplaintRepository(db);
    const quality = new PostgresQualityRepository(db);
    const tenant = context.actor.companyId;
    const inspection = (
      await db.query<{ id: string; inspection_number: string }>(
        `SELECT q.id,q.inspection_number
         FROM quality_inspections q JOIN inventory_lot_quality_events e
           ON e.tenant_id=q.tenant_id AND e.inspection_id=q.id AND e.state='RELEASED'
         WHERE q.tenant_id=$1 AND q.source_id=$2 AND q.lot_id=$3`,
        [tenant, rollId, lotId],
      )
    ).rows[0];
    if (!inspection) throw new Error('Expected the shipment roll’s real release inspection');
    expect(
      await db.query(
        `SELECT r.status, q.quality_status FROM production_rolls r
           JOIN inventory_lot_effective_quality q ON q.tenant_id=r.tenant_id AND q.lot_id=r.lot_id
          WHERE r.tenant_id=$1 AND r.id=$2`,
        [tenant, rollId],
      ),
    ).toMatchObject({ rows: [{ status: 'QUARANTINE', quality_status: 'RELEASED' }] });
    const listReinspectionRolls = () =>
      dispatchFastifyRouteGroup(
        {
          method: 'GET',
          pathname: '/api/v1/quality-inspection-sources',
          query: { kind: 'reinspection-rolls' },
          headers: {},
        },
        {
          authorization: {
            actor: context.actor,
            permissions: new Map([['quality:inspect', { scopes: context.scopes, fields: null }]]),
          },
          dependencies: { quality, commercial: {} } as unknown as ApiDependencies,
          correlationId: randomUUID(),
        },
      );
    const eligible = await listReinspectionRolls();
    expect(eligible?.statusCode).toBe(200);
    type ReinspectionOptions = { items: { rollId: string; lotId: string; shipmentId: string }[] };
    const eligibleOptions = eligible?.body as ReinspectionOptions;
    expect(eligibleOptions.items.find((item) => item.rollId === rollId)).toMatchObject({
      rollId,
      lotId,
      shipmentId,
    });
    expect(await complaints.listSourceOptions(context)).toEqual([]);
    const now = new Date().toISOString();
    const dispatchedAt = new Date().toISOString();
    const dispatchCorrelation = randomUUID();
    const dispatch = await warehouse.dispatchConfirmedShipment(
      shipmentId,
      {
        dispatchedAt,
        location: 'Synthetic warehouse',
        evidence: { reference: 'DISPATCH-01' },
        idempotencyKey: `SHIP-CAP-DISPATCH-${randomUUID()}`,
      },
      context,
      dispatchCorrelation,
    );
    expect(dispatch).toMatchObject({ shipmentId: shipmentId, state: 'DISPATCHED' });
    expect(dispatch).toMatchObject({
      evidence: { paymentGate: { eligible: true, stageNumber: 2 } },
    });
    const afterDeparture = await listReinspectionRolls();
    expect(afterDeparture?.statusCode).toBe(200);
    const remainingOptions = afterDeparture?.body as ReinspectionOptions;
    expect(remainingOptions.items.some((item) => item.rollId === rollId)).toBe(false);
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
        [context.actor.companyId, shipmentId, dispatchCorrelation],
      ),
    ).toMatchObject({
      rows: [{ state: 'DISPATCHED', dispatched_events: 1, audits: 1, outbox: 1 }],
    });
    await warehouse.track(
      shipmentId,
      'DELIVERED',
      {
        occurredAt: new Date(Date.now() + 1000).toISOString(),
        location: 'destination',
        evidence: { receiverName: 'Synthetic receiver', receivedAt: now, proofReference: 'POD-01' },
        idempotencyKey: randomUUID(),
      },
      context,
      randomUUID(),
    );
    const [source] = await complaints.listSourceOptions(context);
    expect(source).toMatchObject({
      shipmentId,
      inventoryLotId: lotId,
      salesOrderId: graph.orderId,
      qualityInspectionId: inspection.id,
      qualityInspectionNumber: inspection.inspection_number,
    });
    const [restricted] = await complaints.listSourceOptions(context, false);
    expect(restricted).toMatchObject({ shipmentId });
    expect(restricted).not.toHaveProperty('qualityInspectionId');
    expect(await complaints.listSourceOptions(otherContext)).toEqual([]);

    const latePlan = await quality.createPlan(
      {
        code: 'QP-POST-DISPATCH',
        name: 'Synthetic later inspection',
        itemVersionId: graph.itemVersionId,
        inspectionStage: 'FINAL',
        samplingMethod: '100_PERCENT',
        acceptanceRule: { minimumPassCount: 1 },
        effectiveAt: '2026-01-01T00:00:00Z',
        characteristics: [
          {
            code: 'IDENTITY',
            name: 'Identity',
            dataType: 'BOOLEAN',
            required: true,
            instructions: '',
          },
        ],
        publish: true,
      },
      context,
      randomUUID(),
    );
    const unrelated = await quality.openInspection(
      {
        inspectionNumber: 'QI-UNRELEASED-ON-SAME-ROLL',
        planVersionId: idOf(latePlan),
        lotId,
        sourceType: 'PRODUCTION_ROLL',
        sourceId: rollId,
        sampleSize: '1',
      },
      context,
      randomUUID(),
    );
    const policy = await complaints.createSlaPolicy(
      {
        policyCode: 'SLA-TRACE-DELIVERY',
        version: 1,
        severity: 'MAJOR',
        responseHours: 4,
        containmentHours: 8,
        rootCauseHours: 72,
        closureHours: 240,
        effectiveAt: '2026-01-01T00:00:00Z',
      },
      context,
      randomUUID(),
    );
    const input = {
      complaintNumber: 'CMP-TRACE-DELIVERY',
      customerId: graph.customerId,
      shipmentId,
      slaPolicyVersionId: idOf(policy),
      channel: 'CUSTOMER_SERVICE' as const,
      severity: 'MAJOR' as const,
      defectCategory: 'OTHER',
      occurredAt: now,
      reportedAt: now,
      description: 'Record the specific inspected roll in the actual delivery.',
      customerRequest: 'Verify the delivered roll quality.',
      initialSnapshot: { customerReference: 'POD-01' },
      idempotencyKey: randomUUID(),
    };
    const rejectedCorrelation = randomUUID();
    await expect(
      complaints.createComplaint(
        { ...input, qualityInspectionId: idOf(unrelated) },
        context,
        rejectedCorrelation,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    const created = await complaints.createComplaint(
      { ...input, qualityInspectionId: inspection.id },
      context,
      randomUUID(),
    );
    expect(await complaints.getById(idOf(created), context)).toMatchObject({
      shipment_id: shipmentId,
      inventory_lot_id: lotId,
      quality_inspection_id: inspection.id,
    });
    expect(
      await db.query(
        `SELECT (SELECT count(*)::int FROM customer_complaints WHERE tenant_id=$1 AND correlation_id=$2) writes,
                (SELECT count(*)::int FROM audit_events WHERE organization_id=$1 AND correlation_id=$2) audits,
                (SELECT count(*)::int FROM domain_event_outbox WHERE tenant_id=$1 AND correlation_id=$2) events`,
        [tenant, rejectedCorrelation],
      ),
    ).toMatchObject({ rows: [{ writes: 0, audits: 0, events: 0 }] });

    await expectInspectedReturnPutaway(shipmentId, idOf(latePlan));

    // Reproduce the missing source IDs of a pre-0091 shipment in this owned schema.
    // The originally recorded delivery, order and lot remain intact.
    await db.transaction(async (tx) => {
      await tx.query(
        'ALTER TABLE shipment_release_requests DISABLE TRIGGER shipment_release_request_immutable',
      );
      await tx.query(
        'ALTER TABLE shipment_release_requests DISABLE TRIGGER shipment_request_roll_source_guard',
      );
      await tx.query(
        `UPDATE shipment_release_requests r SET production_roll_id=NULL,sales_order_line_id=NULL
           FROM shipments sh WHERE r.tenant_id=$1 AND sh.tenant_id=r.tenant_id
             AND sh.id=$2 AND sh.release_request_id=r.id`,
        [tenant, shipmentId],
      );
      await tx.query(
        'ALTER TABLE shipment_release_requests ENABLE TRIGGER shipment_request_roll_source_guard',
      );
      await tx.query(
        'ALTER TABLE shipment_release_requests ENABLE TRIGGER shipment_release_request_immutable',
      );
    });
    const [legacy] = await complaints.listSourceOptions(context);
    expect(legacy).toMatchObject({ shipmentId, historicalWithoutRoll: true, rollNumber: null });
    expect(legacy).not.toHaveProperty('qualityInspectionId');
    const historical = await complaints.createComplaint(
      { ...input, complaintNumber: 'CMP-HISTORICAL-DELIVERY', idempotencyKey: randomUUID() },
      context,
      randomUUID(),
    );
    expect(await complaints.getById(idOf(historical), context)).toMatchObject({
      shipment_id: shipmentId,
      inventory_lot_id: lotId,
      quality_inspection_id: null,
    });
  }

  async function expectInspectedReturnPutaway(shipmentId: string, planVersionId: string) {
    const { db, context, reviewerEmployee } = requiredFixture();
    const tenantId = context.actor.companyId;
    const quarantineId = randomUUID();
    const storageId = randomUUID();
    await db.query(
      `INSERT INTO inventory_locations(id,tenant_id,code,name,location_type) VALUES
        ($1,$3,'RETURN-QA','Return quarantine','QUARANTINE'),
        ($2,$3,'RETURN-STORAGE','Return storage','STORAGE')`,
      [quarantineId, storageId, tenantId],
    );
    const warehouse = new PostgresShipmentRepository(db);
    const quality = new PostgresQualityRepository(db);
    const authorization: AuthorizationContext = {
      actor: context.actor,
      permissions: new Map([
        ['shipment:return', { scopes: context.scopes, fields: null }],
        ['shipment:read', { scopes: context.scopes, fields: null }],
      ]),
    };
    const callReturn = (pathname: string, correlationId: string, body: Record<string, unknown>) =>
      dispatchFastifyRouteGroup(
        { method: 'POST', pathname, headers: {}, body },
        {
          authorization,
          dependencies: { shipments: warehouse, commercial: {} } as unknown as ApiDependencies,
          correlationId,
        },
      );
    const received = await callReturn(`/api/v1/shipments/${shipmentId}/returns`, randomUUID(), {
      returnNumber: 'SHIP-CAP-RETURN',
      quantity: '2',
      quarantineLocationId: quarantineId,
      reason: 'Receive the original delivered product in quarantine',
      idempotencyKey: 'SHIP-CAP-RECEIVE-RETURN',
    });
    expect(received?.statusCode).toBe(200);
    expect(received?.body).toMatchObject({ state: 'RECEIVED' });
    const receipt = received?.body as { id: string; returnLotId: string };
    const putaway = {
      state: 'POSTED',
      putawayLocationId: storageId,
      reason: 'Store only after the return inspection passes',
      evidence: { reference: 'RETURN-QA' },
    };
    const path = `/api/v1/shipment-returns/${receipt.id}/disposition`;
    const early = await callReturn(path, randomUUID(), {
      ...putaway,
      idempotencyKey: 'SHIP-CAP-EARLY-RETURN',
    });
    expect(early?.statusCode).toBe(409);
    expect(early?.body).toMatchObject({
      error: { code: 'conflict', message: '退货批次须检验合格并放行后才可入库。' },
    });
    const movements = () =>
      db.query(
        `SELECT movement_type AS type,location_id,quantity_delta::text AS quantity
           FROM inventory_movements WHERE tenant_id=$1 AND source_id=$2 AND lot_id=$3
            AND source_type IN ('SHIPMENT_RETURN','SHIPMENT_RETURN_PUTAWAY') ORDER BY movement_type::text`,
        [tenantId, receipt.id, receipt.returnLotId],
      );
    const receivedMovement = { type: 'RETURN', location_id: quarantineId, quantity: '2.000000' };
    expect((await movements()).rows).toEqual([receivedMovement]);

    const inspector = { ...context, actor: { companyId: tenantId, employeeId: reviewerEmployee } };
    const inspection = await quality.openInspection(
      {
        inspectionNumber: 'QI-RETURN-CAPACITY',
        planVersionId,
        lotId: receipt.returnLotId,
        sourceType: 'SHIPMENT_RETURN',
        sourceId: receipt.id,
        sampleSize: '1',
      },
      inspector,
      randomUUID(),
    );
    const check = (
      await db.query<{ id: string }>(
        'SELECT id FROM quality_plan_characteristics WHERE tenant_id=$1 AND inspection_plan_version_id=$2',
        [tenantId, planVersionId],
      )
    ).rows[0];
    if (!check) throw new Error('Return plan characteristic missing');
    const transition = (state: 'SAMPLED' | 'COMPLETED') =>
      quality.transitionInspection(
        idOf(inspection),
        state,
        { reason: state, evidence: {}, idempotencyKey: `SHIP-CAP-RETURN-${state}` },
        inspector,
        randomUUID(),
      );
    await transition('SAMPLED');
    await quality.recordResult(
      idOf(inspection),
      {
        characteristicId: check.id,
        measuredBoolean: true,
        passed: true,
        notes: 'Return inspection passed',
        occurredAt: new Date().toISOString(),
        idempotencyKey: 'SHIP-CAP-RETURN-RESULT',
      },
      inspector,
      randomUUID(),
    );
    await transition('COMPLETED');
    await quality.dispose(
      idOf(inspection),
      'RELEASED',
      { reason: 'Release inspected return', evidence: {}, idempotencyKey: 'SHIP-CAP-RETURN-QA' },
      inspector,
      randomUUID(),
    );
    const attempts = ['A', 'B'].map((suffix) => ({
      correlationId: randomUUID(),
      command: { ...putaway, idempotencyKey: `SHIP-CAP-RETURN-PUTAWAY-${suffix}` },
    }));
    const responses = await Promise.all(
      attempts.map(({ command, correlationId }) => callReturn(path, correlationId, command)),
    );
    expect(responses.map((item) => item?.statusCode).sort()).toEqual([200, 409]);
    const winner = responses.findIndex((item) => item?.statusCode === 200);
    const loser = responses.findIndex((item) => item?.statusCode === 409);
    const winningAttempt = attempts[winner];
    const losingAttempt = attempts[loser];
    if (!winningAttempt || !losingAttempt) throw new Error('Concurrent return outcomes missing');
    const posted = responses[winner];
    const originalMovement = (
      await db.query<{ id: string }>(
        `SELECT id FROM inventory_movements WHERE tenant_id=$1 AND source_id=$2 AND lot_id=$3
           AND source_type='SHIPMENT_RETURN' AND movement_type='RETURN'`,
        [tenantId, receipt.id, receipt.returnLotId],
      )
    ).rows[0];
    if (!originalMovement) throw new Error('Original quarantine receipt movement missing');
    expect(posted?.body).toMatchObject({
      returnReceiptId: receipt.id,
      state: 'POSTED',
      inventoryMovementId: originalMovement.id,
    });
    expect((await callReturn(path, randomUUID(), winningAttempt.command))?.body).toEqual(
      posted?.body,
    );
    expect((await movements()).rows).toEqual([
      receivedMovement,
      { type: 'TRANSFER_IN', location_id: storageId, quantity: '2.000000' },
      { type: 'TRANSFER_OUT', location_id: quarantineId, quantity: '-2.000000' },
    ]);
    expect(
      await db.query(
        `SELECT (SELECT count(*)::int FROM shipment_return_events WHERE tenant_id=$1
                  AND return_receipt_id=$2 AND state='POSTED') AS events,
                (SELECT count(*)::int FROM audit_events WHERE organization_id=$1 AND target_id=$2
                  AND action='shipment.return-posted' AND outcome='SUCCESS') AS audits,
                (SELECT count(*)::int FROM domain_event_outbox WHERE tenant_id=$1 AND aggregate_id=$2
                  AND event_type='shipment.return-posted') AS outbox`,
        [tenantId, receipt.id],
      ),
    ).toMatchObject({ rows: [{ events: 1, audits: 1, outbox: 1 }] });
    expect(
      await db.query(
        `SELECT (SELECT count(*)::int FROM inventory_movements WHERE tenant_id=$1
                  AND correlation_id=$2 AND source_type='SHIPMENT_RETURN_PUTAWAY') AS movements,
                (SELECT count(*)::int FROM shipment_return_events WHERE tenant_id=$1
                  AND correlation_id=$2) AS events,
                (SELECT count(*)::int FROM audit_events WHERE organization_id=$1
                  AND correlation_id=$2 AND outcome='SUCCESS') AS audits,
                (SELECT count(*)::int FROM domain_event_outbox WHERE tenant_id=$1
                  AND correlation_id=$2) AS outbox`,
        [tenantId, losingAttempt.correlationId],
      ),
    ).toMatchObject({ rows: [{ movements: 0, events: 0, audits: 0, outbox: 0 }] });
  }

  function requiredFixture() {
    if (!fixture) throw new Error('Shipment capacity commercial fixture missing');
    return fixture;
  }
});
