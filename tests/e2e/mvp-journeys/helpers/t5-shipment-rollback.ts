import { expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import type {
  EvidenceAssertion,
  EvidenceObservation,
  JourneyRunContext,
} from '../../journey-driver';
import { signInAsRole } from '../../journey-driver';
import { openJourneyOracleDatabase, type JourneyOracleDatabase } from './local-database';
import type { LogisticsSource } from './logistics-source';

export type T5LateEventRollbackFixture = Readonly<{
  lateEventRollbackKey: string;
  lateEventRollbackCorrelationId: string;
  lateEventRollbackHookName: string;
}>;

type Json = Record<string, unknown>;

const asRecord = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const stringField = (value: unknown): string => (typeof value === 'string' ? value : '');

const assertion = (
  name: string,
  expected: EvidenceAssertion['expected'],
  actual: EvidenceAssertion['actual'],
): EvidenceAssertion => ({ name, expected, actual });

async function readRollbackOracle(
  database: JourneyOracleDatabase,
  source: LogisticsSource,
  issueId: string,
  correlationId: string,
  hookName: string,
) {
  const result = await database.query<{
    state: string;
    movements: number;
    issueMovementQuantity: string;
    shipmentRows: number;
    eventRows: number;
    auditRows: number;
    outboxRows: number;
    hookRows: number;
  }>(
    `SELECT ws.state,
       (SELECT count(*)::int FROM inventory_movements m
         WHERE m.tenant_id=$1 AND m.source_type='WAREHOUSE_ISSUE' AND m.source_id=$2) AS movements,
       (SELECT coalesce(sum(-m.quantity_delta),0)::text FROM inventory_movements m
         WHERE m.tenant_id=$1 AND m.source_type='WAREHOUSE_ISSUE' AND m.source_id=$2) AS "issueMovementQuantity",
       (SELECT count(*)::int FROM shipments sh WHERE sh.tenant_id=$1 AND sh.correlation_id=$3) AS "shipmentRows",
       (SELECT count(*)::int FROM shipment_events se WHERE se.tenant_id=$1 AND se.correlation_id=$3) AS "eventRows",
       (SELECT count(*)::int FROM audit_events a WHERE a.organization_id=$1 AND a.correlation_id=$3) AS "auditRows",
       (SELECT count(*)::int FROM domain_event_outbox o WHERE o.tenant_id=$1 AND o.correlation_id=$3) AS "outboxRows",
       (SELECT count(*)::int FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
          WHERE NOT t.tgisinternal AND t.tgname=$4 AND p.proname=$4) AS "hookRows"
      FROM warehouse_issue_effective_states ws
      WHERE ws.tenant_id=$1 AND ws.warehouse_issue_id=$2`,
    [source.tenantId, issueId, correlationId, hookName],
  );
  expect(result.rows, 'rollback probe must retain its posted source issue').toHaveLength(1);
  return result.rows[0];
}

/**
 * Fails after the shipment row, CONFIRMED event, and audit row have been written,
 * at the outbox insert. The fixture hook is created by the isolated DB seeder;
 * the browser only submits the normal command and reads the resulting ledger.
 */
export async function probeT5LateEventRollback(
  journey: JourneyRunContext,
  fixture: T5LateEventRollbackFixture,
  source: LogisticsSource,
  releaseRequestId: string,
  warehouseIssueId: string,
): Promise<Readonly<{ observation: EvidenceObservation; assertions: EvidenceAssertion[] }>> {
  expect(fixture.lateEventRollbackCorrelationId).toMatch(/^[0-9a-f-]{36}$/iu);
  expect(fixture.lateEventRollbackKey).toMatch(/^T5-LATE-EVENT-[A-Za-z0-9-]+$/u);
  expect(fixture.lateEventRollbackHookName).toMatch(/^mvp_t5_late_event_[a-f0-9]{32}$/u);
  expect(
    Number(source.quantity),
    'rollback probe must use the exact posted roll quantity',
  ).toBeGreaterThan(0);
  const releaseProof = await signInAsRole(journey.page, 'KT_WAREHOUSE_SHIPMENT_RELEASER');

  const before = await fetchRollbackCommand(journey, {
    releaseRequestId,
    warehouseIssueId,
    quantity: source.quantity,
    fixture,
    releaseProof,
  });
  expect(before.status).toBe(500);
  expect(before.correlationId).toBe(fixture.lateEventRollbackCorrelationId);
  const rollbackErrorCode = stringField(asRecord(asRecord(before.body).error).code);
  expect(rollbackErrorCode).toBe('internal_error');

  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for T5 rollback oracle');
  const database = await openJourneyOracleDatabase(connection, journey);
  let after: Awaited<ReturnType<typeof readRollbackOracle>> | undefined;
  try {
    after = await readRollbackOracle(
      database,
      source,
      warehouseIssueId,
      fixture.lateEventRollbackCorrelationId,
      fixture.lateEventRollbackHookName,
    );
    expect(after).toMatchObject({
      state: 'POSTED',
      movements: 1,
      issueMovementQuantity: source.quantity,
      shipmentRows: 0,
      eventRows: 0,
      auditRows: 0,
      outboxRows: 0,
      hookRows: 1,
    });
  } finally {
    await database.close();
  }

  const observation: EvidenceObservation = {
    outcome: 'rolled-back',
    actorRole: 'KT_WAREHOUSE_SHIPMENT_RELEASER',
    objectId: releaseRequestId,
    requestId: fixture.lateEventRollbackCorrelationId,
    statusCode: before.status,
    errorCode: rollbackErrorCode.toUpperCase(),
  };
  const assertions = [
    assertion('late_event_error_code', 'internal_error', rollbackErrorCode),
    assertion(
      'late_event_failure_rolls_back_all_downstream_writes',
      '0/0/0/0',
      `${String(after?.shipmentRows)}/${String(after?.eventRows)}/${String(after?.auditRows)}/${String(after?.outboxRows)}`,
    ),
    assertion(
      'failed_shipment_keeps_prior_issue_posted',
      source.quantity,
      String(after?.issueMovementQuantity),
    ),
    assertion('rollback_hook_remains_installed_for_probe', 1, after?.hookRows ?? 0),
  ];
  return { observation, assertions };
}

/** Two independent UI-session commands compete for a 7-unit posted roll issue. */
export async function probeT5SevenUnitConfirmationRace(
  journey: JourneyRunContext,
  source: LogisticsSource,
  releaseRequestId: string,
  warehouseIssueId: string,
): Promise<readonly EvidenceObservation[]> {
  expect(Number(source.quantity), 'competition sample must be one real 7-unit roll').toBe(7);
  if (!source.shippingLocationId)
    throw new Error('7-unit race source has no active storage location');
  const releaseProof = await signInAsRole(journey.page, 'KT_WAREHOUSE_SHIPMENT_RELEASER');
  const attempts = [
    { key: `T5-CNF-7-A-${randomUUID().toUpperCase()}`, correlationId: randomUUID() },
    { key: `T5-CNF-7-B-${randomUUID().toUpperCase()}`, correlationId: randomUUID() },
  ] as const;
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  if (!connection) throw new Error('E2E_LOCAL_DATABASE_URL is required for T5 race oracle');
  const preflightDatabase = await openJourneyOracleDatabase(connection, journey);
  let before:
    | Readonly<{
        issue_state: string;
        issue_quantity: string;
        release_state: string;
        release_quantity: string;
        issue_movement_count: number;
        issue_movement_quantity: string;
        posted_shipment_count: number;
        posted_quantity: string;
        lot_balance: string;
        existing_shipment_count: number;
      }>
    | undefined;
  try {
    const result = await preflightDatabase.query<{
      issue_state: string;
      issue_quantity: string;
      release_state: string;
      release_quantity: string;
      issue_movement_count: number;
      issue_movement_quantity: string;
      posted_shipment_count: number;
      posted_quantity: string;
      lot_balance: string;
      existing_shipment_count: number;
    }>(
      `SELECT ws.state AS issue_state, wi.quantity::text AS issue_quantity,
         srs.state AS release_state, sr.requested_quantity::text AS release_quantity,
         (SELECT count(*)::int FROM inventory_movements m
           WHERE m.tenant_id=wi.tenant_id AND m.source_type='WAREHOUSE_ISSUE'
             AND m.source_id=wi.id AND m.lot_id=$3) AS issue_movement_count,
         (SELECT coalesce(sum(m.quantity_delta),0)::text FROM inventory_movements m
           WHERE m.tenant_id=wi.tenant_id AND m.source_type='WAREHOUSE_ISSUE'
             AND m.source_id=wi.id AND m.lot_id=$3) AS issue_movement_quantity,
         (SELECT count(*)::int FROM shipments sh
           JOIN shipment_effective_states ss ON ss.tenant_id=sh.tenant_id AND ss.shipment_id=sh.id
          WHERE sh.tenant_id=wi.tenant_id AND sh.warehouse_issue_id=wi.id AND ss.state<>'CANCELLED') AS posted_shipment_count,
         (SELECT coalesce(sum(sh.dispatched_quantity),0)::text FROM shipments sh
           JOIN shipment_effective_states ss ON ss.tenant_id=sh.tenant_id AND ss.shipment_id=sh.id
          WHERE sh.tenant_id=wi.tenant_id AND sh.warehouse_issue_id=wi.id AND ss.state<>'CANCELLED') AS posted_quantity,
         (SELECT coalesce(max(b.quantity),0)::text FROM inventory_balances b
           WHERE b.tenant_id=wi.tenant_id AND b.lot_id=$3 AND b.location_id=$4) AS lot_balance,
         (SELECT count(*)::int FROM shipments sh
           JOIN shipment_effective_states ss ON ss.tenant_id=sh.tenant_id AND ss.shipment_id=sh.id
          WHERE sh.tenant_id=wi.tenant_id AND sh.warehouse_issue_id=wi.id AND ss.state<>'CANCELLED') AS existing_shipment_count
       FROM warehouse_issues wi
       JOIN warehouse_issue_effective_states ws ON ws.tenant_id=wi.tenant_id AND ws.warehouse_issue_id=wi.id
       JOIN shipment_release_requests sr ON sr.tenant_id=wi.tenant_id AND sr.id=wi.release_request_id
       JOIN shipment_release_effective_states srs ON srs.tenant_id=sr.tenant_id AND srs.release_request_id=sr.id
       WHERE wi.tenant_id=$1 AND wi.id=$2`,
      [source.tenantId, warehouseIssueId, source.lotId, source.shippingLocationId],
    );
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0];
    if (!row) throw new Error('7-unit race preflight oracle is missing');
    before = row;
  } finally {
    await preflightDatabase.close();
  }
  expect(before.issue_state).toBe('POSTED');
  expect(before.issue_quantity).toBe('7.000000');
  expect(before.release_state).toBe('RELEASED');
  expect(before.release_quantity).toBe('7.000000');
  expect(before.issue_movement_count).toBe(1);
  expect(before.issue_movement_quantity).toBe('-7.000000');
  expect(Number(before.lot_balance)).toBe(0);
  expect(before.existing_shipment_count).toBe(0);
  const responses = await journey.page.evaluate(
    async ({ releaseRequestId, warehouseIssueId, attempts, releaseProof }) =>
      Promise.all(
        attempts.map(async ({ key, correlationId }) => {
          const response = await fetch(`/api/v1/shipment-releases/${releaseRequestId}/shipments`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'content-type': 'application/json',
              'x-kingturf-session-generation': releaseProof.generation,
              'x-kingturf-csrf': releaseProof.csrfToken,
              'x-correlation-id': correlationId,
              'idempotency-key': key,
            },
            body: JSON.stringify({
              shipmentNumber: key,
              warehouseIssueId,
              quantity: '7',
              carrierName: 'Synthetic carrier',
              trackingNumber: `${key}-TRACK`,
              idempotencyKey: key,
            }),
          });
          return {
            key,
            correlationId,
            status: response.status,
            body: (await response.json().catch(() => ({}))) as unknown,
            retryAfter: response.headers.get('retry-after'),
          };
        }),
      ),
    { releaseRequestId, warehouseIssueId, attempts, releaseProof },
  );
  const safeResponseSummary = responses.map((item) => {
    const code = stringField(asRecord(asRecord(item.body).error).code);
    const message = stringField(asRecord(asRecord(item.body).error).message);
    const messageCategory =
      message === 'warehouse issue gates changed'
        ? 'warehouse_issue_gates_changed'
        : message === 'shipment quota is already posted'
          ? 'shipment_quota_already_posted'
          : message === 'rate limit exceeded'
            ? 'rate_limited'
            : message
              ? 'other_business_error'
              : 'none';
    return { status: item.status, code, messageCategory, retryAfter: item.retryAfter };
  });
  const winnerIndex = responses.findIndex((item) => item.status === 200);
  const loserIndex = responses.findIndex((item) => item.status === 409);
  expect(
    winnerIndex,
    `safe race response summary: ${JSON.stringify(safeResponseSummary)}`,
  ).toBeGreaterThanOrEqual(0);
  expect(loserIndex).toBeGreaterThanOrEqual(0);
  expect(winnerIndex).not.toBe(loserIndex);
  const winner = responses[winnerIndex];
  const loser = responses[loserIndex];
  if (!winner || !loser) throw new Error('7-unit concurrent confirmation results are incomplete');
  const winnerData = asRecord(asRecord(winner.body).data ?? winner.body);
  const shipmentId = typeof winnerData.id === 'string' ? winnerData.id : '';
  expect(shipmentId).toMatch(/^[0-9a-f-]{36}$/iu);
  const loserErrorCode = stringField(asRecord(asRecord(loser.body).error).code);
  const loserErrorMessage = stringField(asRecord(asRecord(loser.body).error).message);
  expect(loserErrorCode).toBe('conflict');
  expect(loserErrorMessage).toBe('该出库单的可分配数量已被其他运单占用，请刷新后重试。');

  const database = await openJourneyOracleDatabase(connection, journey);
  try {
    const allocations = await database.query<{
      issue_quantity: string;
      line_quantity: string;
      source_roll_quantities: string[];
      source_roll_total: string;
      shipment_count: number;
      allocated_quantity: string;
      winner_events: number;
      winner_audits: number;
      winner_outbox: number;
      loser_shipments: number;
      loser_events: number;
      loser_audits: number;
      loser_outbox: number;
    }>(
      `SELECT wi.quantity::text AS issue_quantity,l.base_quantity::text AS line_quantity,
         (SELECT array_agg(pr.quantity::text ORDER BY pr.quantity)
            FROM production_roll_line_allocations ra
            JOIN production_rolls pr ON pr.tenant_id=ra.tenant_id AND pr.id=ra.production_roll_id
           WHERE ra.tenant_id=l.tenant_id AND ra.sales_order_line_id=l.id) AS source_roll_quantities,
         (SELECT coalesce(sum(pr.quantity),0)::text
            FROM production_roll_line_allocations ra
            JOIN production_rolls pr ON pr.tenant_id=ra.tenant_id AND pr.id=ra.production_roll_id
           WHERE ra.tenant_id=l.tenant_id AND ra.sales_order_line_id=l.id) AS source_roll_total,
         (SELECT count(*)::int FROM shipments sh JOIN shipment_effective_states ss ON ss.tenant_id=sh.tenant_id AND ss.shipment_id=sh.id WHERE sh.tenant_id=wi.tenant_id AND sh.warehouse_issue_id=wi.id AND ss.state<>'CANCELLED') AS shipment_count,
         (SELECT coalesce(sum(sh.dispatched_quantity),0)::text FROM shipments sh JOIN shipment_effective_states ss ON ss.tenant_id=sh.tenant_id AND ss.shipment_id=sh.id WHERE sh.tenant_id=wi.tenant_id AND sh.warehouse_issue_id=wi.id AND ss.state<>'CANCELLED') AS allocated_quantity,
         (SELECT count(*)::int FROM shipment_events e WHERE e.tenant_id=wi.tenant_id AND e.shipment_id=$3 AND e.state='CONFIRMED') AS winner_events,
         (SELECT count(*)::int FROM audit_events a WHERE a.organization_id=wi.tenant_id AND a.correlation_id=$4 AND a.target_id=$3 AND a.action='shipment.confirmed' AND a.outcome='SUCCESS') AS winner_audits,
         (SELECT count(*)::int FROM domain_event_outbox o WHERE o.tenant_id=wi.tenant_id AND o.correlation_id=$4 AND o.aggregate_id=$3 AND o.event_type='shipment.confirmed') AS winner_outbox,
         (SELECT count(*)::int FROM shipments sh WHERE sh.tenant_id=wi.tenant_id AND sh.idempotency_key=$5) AS loser_shipments,
         (SELECT count(*)::int FROM shipment_events e WHERE e.tenant_id=wi.tenant_id AND e.correlation_id=$6) AS loser_events,
         (SELECT count(*)::int FROM audit_events a WHERE a.organization_id=wi.tenant_id AND a.correlation_id=$6) AS loser_audits,
         (SELECT count(*)::int FROM domain_event_outbox o WHERE o.tenant_id=wi.tenant_id AND o.correlation_id=$6) AS loser_outbox
       FROM warehouse_issues wi JOIN shipment_release_requests sr ON sr.tenant_id=wi.tenant_id AND sr.id=wi.release_request_id
       JOIN sales_order_lines l ON l.tenant_id=sr.tenant_id AND l.id=sr.sales_order_line_id
       WHERE wi.tenant_id=$1 AND wi.id=$2`,
      [
        source.tenantId,
        warehouseIssueId,
        shipmentId,
        winner.correlationId,
        loser.key,
        loser.correlationId,
      ],
    );
    expect(allocations.rows).toEqual([
      {
        issue_quantity: '7.000000',
        line_quantity: '10.000000',
        source_roll_quantities: ['3.000000', '7.000000'],
        source_roll_total: '10.000000',
        shipment_count: 1,
        allocated_quantity: '7.000000',
        winner_events: 1,
        winner_audits: 1,
        winner_outbox: 1,
        loser_shipments: 0,
        loser_events: 0,
        loser_audits: 0,
        loser_outbox: 0,
      },
    ]);
    const receipt = await database.query<{ id: string }>(
      `SELECT id FROM audit_events WHERE organization_id=$1 AND correlation_id=$2
         AND target_id=$3 AND action='shipment.confirmed' AND outcome='SUCCESS'`,
      [source.tenantId, winner.correlationId, shipmentId],
    );
    expect(receipt.rows).toHaveLength(1);
    const receiptId = receipt.rows[0]?.id;
    if (!receiptId) throw new Error('Successful shipment confirmation audit receipt is missing');
    const paymentGate = await database.query<{ eligible: boolean }>(
      `SELECT (shipment_payment_gate($1::uuid,$2::uuid,'SHIPMENT')->>'eligible')::boolean AS eligible`,
      [source.tenantId, source.salesOrderId],
    );
    expect(paymentGate.rows).toEqual([{ eligible: true }]);
    const observations: EvidenceObservation[] = [
      {
        outcome: 'committed',
        actorRole: 'KT_WAREHOUSE_SHIPMENT_RELEASER',
        objectId: shipmentId,
        requestId: winner.correlationId,
        statusCode: winner.status,
        receiptId,
      },
      {
        outcome: 'rejected',
        actorRole: 'KT_WAREHOUSE_SHIPMENT_RELEASER',
        objectId: warehouseIssueId,
        requestId: loser.correlationId,
        statusCode: loser.status,
        errorCode: loserErrorCode.toUpperCase(),
      },
    ];
    const allocation = allocations.rows[0];
    if (!allocation) throw new Error('Concurrent confirmation allocation oracle is missing');
    journey.recordStep('shipment.confirm-same-7-roll-concurrency', observations, [
      assertion('losing_confirmation_error_code', 'conflict', loserErrorCode),
      assertion(
        'losing_confirmation_conflicts_with_posted_quantity',
        '该出库单的可分配数量已被其他运单占用，请刷新后重试。',
        loserErrorMessage,
      ),
      assertion(
        'competing_request_has_an_eligible_payment_stage',
        true,
        paymentGate.rows[0]?.eligible ?? false,
      ),
      assertion(
        'concurrent_confirmation_consumes_one_seven_unit_roll',
        '1 shipment/7 units',
        `${String(allocation.shipment_count)} shipment/${allocation.allocated_quantity.replaceAll(/\.0+$/gu, '')} units`,
      ),
      assertion(
        'losing_confirmation_has_no_downstream_writes',
        0,
        allocation.loser_shipments +
          allocation.loser_events +
          allocation.loser_audits +
          allocation.loser_outbox,
      ),
      assertion(
        'order_line_source_quantity_is_ten',
        '10',
        allocation.source_roll_total.replaceAll(/\.0+$/gu, ''),
      ),
    ]);
    return observations;
  } finally {
    await database.close();
  }
}

async function fetchRollbackCommand(
  journey: JourneyRunContext,
  input: Readonly<{
    releaseRequestId: string;
    warehouseIssueId: string;
    quantity: string;
    fixture: T5LateEventRollbackFixture;
    releaseProof: Readonly<{ generation: string; csrfToken: string }>;
  }>,
): Promise<Readonly<{ status: number; correlationId: string; body: unknown }>> {
  return journey.page.evaluate(
    async ({ releaseRequestId, warehouseIssueId, quantity, fixture, releaseProof }) => {
      const response = await fetch(`/api/v1/shipment-releases/${releaseRequestId}/shipments`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-kingturf-session-generation': releaseProof.generation,
          'x-kingturf-csrf': releaseProof.csrfToken,
          'x-correlation-id': fixture.lateEventRollbackCorrelationId,
          'idempotency-key': fixture.lateEventRollbackKey,
        },
        body: JSON.stringify({
          shipmentNumber: fixture.lateEventRollbackKey,
          warehouseIssueId,
          quantity,
          carrierName: 'Synthetic carrier',
          trackingNumber: `${fixture.lateEventRollbackKey}-TRACK`,
          idempotencyKey: fixture.lateEventRollbackKey,
        }),
      });
      return {
        status: response.status,
        correlationId: response.headers.get('x-correlation-id') ?? '',
        body: (await response.json().catch(() => ({}))) as unknown,
      };
    },
    input,
  );
}
