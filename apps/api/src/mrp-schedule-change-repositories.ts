import { createHash, randomUUID } from 'node:crypto';
import { canonicalize, DomainError, type Actor, type ScopeAnchor } from '@kingturf/domain';
import type { DataScope, JsonObject } from '@kingturf/types';
import type { SqlClient } from '@kingturf/database';
import { writeFixedVersionOneEvidence as evidence } from './audit-outbox.ts';
import { PostgresMrpReplanRepository } from './mrp-replan-repositories.ts';

type Context = Readonly<{
  actor: Actor;
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
}>;
type ScheduleChangeInput = Readonly<{
  salesOrderLineId: string;
  requestedRequiredAt: string;
  reason: string;
  idempotencyKey: string;
}>;
type EligibleLine = Readonly<{
  id: string;
  orderNumber: string;
  lineNumber: number;
  itemSku: string;
  originalRequiredAt: string;
  currentRequiredAt: string;
  currentApprovalId: string | null;
  baseQuantity: number;
  baseUnitCode: string;
}>;
type LockedLine = EligibleLine & Readonly<{ salesOrderId: string }>;
type RunRow = Readonly<{
  id: string;
  run_number: string;
  status: string;
  as_of: string;
  as_of_date: string;
  horizon_end: string;
}>;
type RequestRow = Readonly<{
  id: string;
  tenant_id: string;
  sales_order_id: string;
  sales_order_line_id: string;
  predecessor_run_id: string;
  from_approval_id: string | null;
  from_required_at: string | Date;
  requested_required_at: string | Date;
  base_quantity: string;
  base_unit_code: string;
  reason: string;
  requester_id: string;
  request_hash: string;
  canonical_hash: string;
}>;

const digest = (value: unknown): string =>
  createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
const json = (value: unknown): JsonObject => value as JsonObject;
const dateOnly = (value: string | Date): string => {
  if (typeof value === 'string') return value.slice(0, 10);
  const year = String(value.getFullYear()).padStart(4, '0');
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};
const company = (context: Context): void => {
  if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP'))
    throw new DomainError('forbidden', 'MRP planning requires company scope');
};
const admissionLock = (tx: SqlClient, tenantId: string): Promise<unknown> =>
  tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`mrp-replan:${tenantId}`]);

const LIST_CHANGES_QUERY = `
SELECT jsonb_build_object(
  'id',request.id,'salesOrderLineId',request.sales_order_line_id,
  'orderNumber',order_row.order_number,'lineNumber',line.line_number,
  'fromRequiredAt',request.from_required_at,'requestedRequiredAt',request.requested_required_at,
  'reason',request.reason,
  'status',CASE
    WHEN approval.id IS NOT NULL AND linkage.successor_run_id IS NOT NULL THEN 'APPROVED'
    WHEN approval.id IS NULL AND mrp_schedule_change_request_is_actionable(request.id) THEN 'PENDING'
    ELSE 'SUPERSEDED' END,
  'successorRunId',linkage.successor_run_id,'createdAt',request.created_at::text,
  'requesterId',request.requester_id,'approverId',approval.approver_id,
  'mayApprove',(
    $3::boolean AND approval.id IS NULL AND request.requester_id<>$4::uuid
    AND mrp_schedule_change_request_is_actionable(request.id)
  )
) item
FROM sales_order_line_schedule_requests request
JOIN sales_orders order_row ON order_row.id=request.sales_order_id AND order_row.tenant_id=request.tenant_id
JOIN sales_order_lines line ON line.id=request.sales_order_line_id AND line.tenant_id=request.tenant_id
LEFT JOIN sales_order_line_schedule_approvals approval
  ON approval.tenant_id=request.tenant_id AND approval.request_id=request.id
LEFT JOIN LATERAL(
  SELECT predecessor_run_id,successor_run_id FROM mrp_run_replans record
  WHERE record.tenant_id=request.tenant_id
    AND record.receipt->>'scheduleChangeRequestId'=request.id::text
) linkage ON true
WHERE request.tenant_id=$1 AND (
  request.predecessor_run_id=$2 OR linkage.successor_run_id=$2
)
ORDER BY request.created_at,request.id`;

const ELIGIBLE_LINES_QUERY = `
SELECT line.id,order_row.order_number "orderNumber",line.line_number "lineNumber",item.sku "itemSku",
       line.required_at::text "originalRequiredAt",
       coalesce(current_schedule.requested_required_at,line.required_at)::text "currentRequiredAt",
       current_schedule.approval_id "currentApprovalId",
       line.base_quantity::float8 "baseQuantity",line.base_unit_code "baseUnitCode"
FROM mrp_runs run
JOIN mrp_demand_snapshots snapshot
  ON snapshot.tenant_id=run.tenant_id AND snapshot.mrp_run_id=run.id
JOIN mrp_demand_signals demand
  ON demand.tenant_id=snapshot.tenant_id AND demand.id=snapshot.demand_signal_id
JOIN mrp_demand_snapshot_line_allocations allocation
  ON allocation.tenant_id=snapshot.tenant_id AND allocation.demand_snapshot_id=snapshot.id
JOIN sales_order_lines line
  ON line.tenant_id=allocation.tenant_id AND line.id=allocation.sales_order_line_id
JOIN sales_orders order_row
  ON order_row.tenant_id=line.tenant_id AND order_row.id=line.sales_order_id
JOIN manufacturing_item_versions version
  ON version.tenant_id=line.tenant_id AND version.id=line.item_version_id
JOIN manufacturing_items item ON item.tenant_id=version.tenant_id AND item.id=version.item_id
LEFT JOIN LATERAL(
  SELECT request.requested_required_at,approval.id approval_id
  FROM sales_order_line_schedule_requests request
  JOIN sales_order_line_schedule_approvals approval
    ON approval.tenant_id=request.tenant_id AND approval.request_id=request.id
  WHERE request.tenant_id=line.tenant_id AND request.sales_order_line_id=line.id
  ORDER BY approval.revision DESC LIMIT 1
) current_schedule ON true
WHERE run.tenant_id=$1 AND run.id=$2 AND run.status='COMPUTED'
  AND demand.source_type IN ('SALES_ORDER','SALES-ORDER') AND demand.source_id=line.sales_order_id
  AND demand.item_version_id=line.item_version_id AND snapshot.item_version_id=line.item_version_id
  AND line.line_kind='PRODUCT' AND allocation.base_quantity=line.base_quantity
  AND allocation.base_unit_code=line.base_unit_code
  AND coalesce(current_schedule.requested_required_at,line.required_at)=snapshot.required_at
  AND allocation.schedule_approval_id IS NOT DISTINCT FROM current_schedule.approval_id
  AND NOT EXISTS(
    SELECT 1 FROM mrp_proposals proposal
    JOIN mrp_proposal_effective_states state
      ON state.tenant_id=proposal.tenant_id AND state.proposal_id=proposal.id
    WHERE proposal.tenant_id=run.tenant_id AND proposal.mrp_run_id=run.id
      AND state.state<>'PROPOSED'
  )
  AND NOT mrp_schedule_change_line_has_active_pending(line.tenant_id,line.id)
  AND NOT mrp_schedule_change_line_has_commitment(line.tenant_id,line.id)
ORDER BY order_row.order_number,line.line_number,line.id`;

const REQUEST_REPLAY_QUERY = `
SELECT * FROM sales_order_line_schedule_requests
WHERE tenant_id=$1 AND requester_id=$2 AND idempotency_key=$3`;
const INSERT_SCHEDULE_REQUEST_QUERY = `
INSERT INTO sales_order_line_schedule_requests(
  id,tenant_id,sales_order_id,sales_order_line_id,predecessor_run_id,from_approval_id,
  from_required_at,requested_required_at,base_quantity,base_unit_code,reason,requester_id,correlation_id,
  idempotency_key,request_hash,canonical_hash)
VALUES($1,$2,$3,$4,$5,$6,$7::date,$8::date,$9,$10,$11,$12,$13,$14,$15,$16)
RETURNING *`;
const APPROVAL_REPLAY_QUERY = `
SELECT approval.request_id,record.receipt
FROM sales_order_line_schedule_approvals approval
JOIN mrp_run_replans record
  ON record.tenant_id=approval.tenant_id
 AND record.receipt->>'scheduleChangeRequestId'=approval.request_id::text
WHERE approval.tenant_id=$1 AND approval.approver_id=$2 AND approval.idempotency_key=$3`;
const REQUEST_FOR_UPDATE_QUERY = `
SELECT * FROM sales_order_line_schedule_requests
WHERE tenant_id=$1 AND predecessor_run_id=$2 AND id=$3 FOR UPDATE`;
const EXISTING_APPROVAL_QUERY = `
SELECT approver_id FROM sales_order_line_schedule_approvals WHERE tenant_id=$1 AND request_id=$2`;
const PROPOSALS_FOR_RUN_QUERY = `
SELECT proposal.id,state.sequence,state.state
FROM mrp_proposals proposal
JOIN mrp_proposal_effective_states state
  ON state.tenant_id=proposal.tenant_id AND state.proposal_id=proposal.id
WHERE proposal.tenant_id=$1 AND proposal.mrp_run_id=$2
ORDER BY proposal.id FOR UPDATE OF proposal`;
const INSERT_SCHEDULE_APPROVAL_QUERY = `
INSERT INTO sales_order_line_schedule_approvals(
  tenant_id,request_id,request_hash,approver_id,correlation_id,idempotency_key,canonical_hash)
VALUES($1,$2,$3,$4,$5,$6,$7)`;
const INSERT_CANCELLED_PROPOSAL_QUERY = `
INSERT INTO mrp_proposal_events(
  tenant_id,proposal_id,sequence,state,reason,evidence,actor_id,correlation_id,canonical_hash)
VALUES($1,$2,$3,'CANCELLED',$4,$5,$6,$7,$8)`;

const assertSuccessorHasNoOverlappingActiveRuns = async (
  tx: SqlClient,
  tenantId: string,
  predecessorRunId: string,
  successorRunId: string,
): Promise<void> => {
  const overlapping = (
    await tx.query<{ run_number: string }>(
      `SELECT DISTINCT other.run_number
         FROM mrp_demand_snapshots successor
         JOIN mrp_demand_snapshots overlap
           ON overlap.tenant_id=successor.tenant_id
          AND overlap.demand_signal_id=successor.demand_signal_id
          AND overlap.mrp_run_id<>successor.mrp_run_id
         JOIN mrp_runs other
           ON other.tenant_id=overlap.tenant_id AND other.id=overlap.mrp_run_id
         JOIN mrp_proposals proposal
           ON proposal.tenant_id=other.tenant_id AND proposal.mrp_run_id=other.id
         JOIN mrp_proposal_effective_states state
           ON state.tenant_id=proposal.tenant_id AND state.proposal_id=proposal.id
        WHERE successor.tenant_id=$1 AND successor.mrp_run_id=$2
          AND other.id<>$3 AND other.status IN('COMPUTED','APPROVED')
          AND state.state IN('PROPOSED','APPROVED','RELEASED')
        ORDER BY other.run_number`,
      [tenantId, successorRunId, predecessorRunId],
    )
  ).rows;
  if (overlapping.length)
    throw new DomainError(
      'conflict',
      'The schedule-change successor overlaps another active MRP batch',
    );
};

const receiptOf = (row: RequestRow, status: string, successorRunId?: string): JsonObject => ({
  id: row.id,
  salesOrderLineId: row.sales_order_line_id,
  predecessorRunId: row.predecessor_run_id,
  fromApprovalId: row.from_approval_id,
  fromRequiredAt: dateOnly(row.from_required_at),
  requestedRequiredAt: dateOnly(row.requested_required_at),
  reason: row.reason,
  status,
  ...(successorRunId ? { successorRunId } : {}),
  canonicalHash: row.canonical_hash,
});

/** Writes append-only, independently approved plan-date changes for released product lines. */
export class PostgresMrpScheduleChangeRepository extends PostgresMrpReplanRepository {
  public async listScheduleChanges(
    runId: string,
    context: Context,
    mayApprove: boolean,
    mayRequest: boolean,
  ): Promise<JsonObject> {
    company(context);
    const tenantId = context.actor.companyId;
    const run = (
      await this.db.query<{ id: string }>('SELECT id FROM mrp_runs WHERE tenant_id=$1 AND id=$2', [
        tenantId,
        runId,
      ])
    ).rows[0];
    if (!run) throw new DomainError('not_found', 'MRP run not found');
    const changes = await this.db.query<JsonObject>(LIST_CHANGES_QUERY, [
      tenantId,
      runId,
      mayApprove,
      context.actor.employeeId,
    ]);
    const eligible = await this.db.query<EligibleLine>(ELIGIBLE_LINES_QUERY, [tenantId, runId]);
    return json({
      items: changes.rows.map((row) => row.item),
      eligibleLines: mayRequest ? eligible.rows : [],
    });
  }

  public requestScheduleChange(
    runId: string,
    input: ScheduleChangeInput,
    context: Context,
    correlationId: string,
  ): Promise<JsonObject> {
    return this.db.transaction((tx) =>
      this.requestScheduleChangeInTransaction(tx, runId, input, context, correlationId),
    );
  }

  private async requestScheduleChangeInTransaction(
    tx: SqlClient,
    runId: string,
    input: ScheduleChangeInput,
    context: Context,
    correlationId: string,
  ): Promise<JsonObject> {
    company(context);
    const tenantId = context.actor.companyId;
    await admissionLock(tx, tenantId);
    const requestHash = digest({
      runId,
      salesOrderLineId: input.salesOrderLineId,
      requestedRequiredAt: input.requestedRequiredAt,
      reason: input.reason.trim(),
    });
    const replayResult = await tx.query<RequestRow>(REQUEST_REPLAY_QUERY, [
      tenantId,
      context.actor.employeeId,
      input.idempotencyKey,
    ]);
    const replay = replayResult.rows[0];
    if (replay) {
      if (replay.request_hash !== requestHash)
        throw new DomainError(
          'conflict',
          'Idempotency-Key is already used for another schedule request',
        );
      return receiptOf(replay, 'PENDING');
    }

    const run = await this.lockEligibleRun(tx, runId, tenantId);
    const line = await this.lockEligibleLine(tx, input.salesOrderLineId, runId, tenantId);
    const pending = await tx.query<{ blocked: boolean }>(
      `SELECT mrp_schedule_change_line_has_active_pending($1,$2) blocked`,
      [tenantId, line.id],
    );
    if (pending.rows[0]?.blocked)
      throw new DomainError(
        'conflict',
        'This sales order line already has a pending schedule change',
      );
    if (input.requestedRequiredAt > line.originalRequiredAt)
      throw new DomainError(
        'invalid_request',
        'Plan date cannot be later than the signed order date',
      );
    if (input.requestedRequiredAt === line.currentRequiredAt)
      throw new DomainError(
        'invalid_request',
        'Choose a date different from the current approved plan date',
      );
    if (input.requestedRequiredAt < run.as_of_date || input.requestedRequiredAt > run.horizon_end)
      throw new DomainError('invalid_request', 'Plan date must fall within the MRP batch horizon');
    await this.assertNoDownstreamCommitments(tx, input.salesOrderLineId, tenantId);
    const requestId = randomUUID();
    const canonical = {
      id: requestId,
      runId,
      salesOrderId: line.salesOrderId,
      salesOrderLineId: line.id,
      fromRequiredAt: line.currentRequiredAt,
      fromApprovalId: line.currentApprovalId,
      requestedRequiredAt: input.requestedRequiredAt,
      baseQuantity: line.baseQuantity,
      baseUnitCode: line.baseUnitCode,
      reason: input.reason.trim(),
      requesterId: context.actor.employeeId,
      correlationId,
    };
    const canonicalHash = digest(canonical);
    const insertResult = await tx.query<RequestRow>(INSERT_SCHEDULE_REQUEST_QUERY, [
      requestId,
      tenantId,
      line.salesOrderId,
      line.id,
      run.id,
      line.currentApprovalId,
      line.currentRequiredAt,
      input.requestedRequiredAt,
      line.baseQuantity,
      line.baseUnitCode,
      input.reason.trim(),
      context.actor.employeeId,
      correlationId,
      input.idempotencyKey,
      requestHash,
      canonicalHash,
    ]);
    const inserted = insertResult.rows[0];
    if (!inserted) throw new Error('Schedule change request was not persisted');
    const receipt = receiptOf(inserted, 'PENDING');
    await evidence(
      tx,
      'mrp.schedule-change.requested',
      'mrp-schedule-change',
      requestId,
      context,
      correlationId,
      receipt,
    );
    return receipt;
  }

  public approveScheduleChange(
    runId: string,
    requestId: string,
    idempotencyKey: string,
    context: Context,
    correlationId: string,
  ): Promise<JsonObject> {
    return this.db.transaction((tx) =>
      this.approveScheduleChangeInTransaction(
        tx,
        runId,
        requestId,
        idempotencyKey,
        context,
        correlationId,
      ),
    );
  }

  private async approveScheduleChangeInTransaction(
    tx: SqlClient,
    runId: string,
    requestId: string,
    idempotencyKey: string,
    context: Context,
    correlationId: string,
  ): Promise<JsonObject> {
    company(context);
    const tenantId = context.actor.companyId;
    await admissionLock(tx, tenantId);
    const commandHash = digest({ runId, requestId });
    const priorResult = await tx.query<{ request_id: string; receipt: JsonObject }>(
      APPROVAL_REPLAY_QUERY,
      [tenantId, context.actor.employeeId, idempotencyKey],
    );
    const prior = priorResult.rows[0];
    if (prior) {
      if (prior.request_id !== requestId)
        throw new DomainError(
          'conflict',
          'Idempotency-Key is already used for another schedule approval',
        );
      return prior.receipt;
    }
    const run = await this.lockEligibleRun(tx, runId, tenantId);
    const request = (
      await tx.query<RequestRow>(REQUEST_FOR_UPDATE_QUERY, [tenantId, runId, requestId])
    ).rows[0];
    if (!request) throw new DomainError('not_found', 'Schedule change request not found');
    if (request.requester_id === context.actor.employeeId)
      throw new DomainError('forbidden', 'A different employee must approve this schedule change');
    const line = await this.lockEligibleLine(tx, request.sales_order_line_id, runId, tenantId);
    if (
      line.currentRequiredAt !== dateOnly(request.from_required_at) ||
      line.currentApprovalId !== request.from_approval_id ||
      dateOnly(request.requested_required_at) > line.originalRequiredAt ||
      dateOnly(request.requested_required_at) === dateOnly(request.from_required_at) ||
      dateOnly(request.requested_required_at) < run.as_of_date ||
      dateOnly(request.requested_required_at) > run.horizon_end
    )
      throw new DomainError(
        'conflict',
        'Schedule change is stale relative to the current plan date',
      );
    await this.assertNoDownstreamCommitments(tx, request.sales_order_line_id, tenantId);
    const existingApprovalResult = await tx.query<{ approver_id: string }>(
      EXISTING_APPROVAL_QUERY,
      [tenantId, request.id],
    );
    const existingApproval = existingApprovalResult.rows[0];
    if (existingApproval)
      throw new DomainError('conflict', 'Schedule change request has already been approved');
    const proposals = await tx.query<{ id: string; sequence: number; state: string }>(
      PROPOSALS_FOR_RUN_QUERY,
      [tenantId, runId],
    );
    const nonPending = proposals.rows.some((proposal) => proposal.state !== 'PROPOSED');
    if (nonPending)
      throw new DomainError('conflict', 'MRP batch is no longer eligible for schedule change');
    await tx.query(INSERT_SCHEDULE_APPROVAL_QUERY, [
      tenantId,
      request.id,
      request.request_hash,
      context.actor.employeeId,
      correlationId,
      idempotencyKey,
      digest({
        requestId,
        requester: request.requester_id,
        approver: context.actor.employeeId,
        requestHash: request.request_hash,
        correlationId,
      }),
    ]);
    for (const proposal of proposals.rows) {
      const event = {
        id: proposal.id,
        state: 'CANCELLED',
        sequence: proposal.sequence + 1,
        reason: `Schedule change: ${request.reason}`,
        predecessorRunId: runId,
        scheduleChangeRequestId: request.id,
      };
      await tx.query(INSERT_CANCELLED_PROPOSAL_QUERY, [
        tenantId,
        proposal.id,
        proposal.sequence + 1,
        event.reason,
        json({ scheduleChangeRequestId: request.id, predecessorRunId: runId }),
        context.actor.employeeId,
        correlationId,
        digest(event),
      ]);
    }
    await tx.query(`UPDATE mrp_runs SET status='CANCELLED' WHERE tenant_id=$1 AND id=$2`, [
      tenantId,
      runId,
    ]);
    const successor = await this.runInTransaction(
      tx,
      {
        runNumber: `SCH-${randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()}`,
        asOf: run.as_of,
        horizonEnd: run.horizon_end,
      },
      context,
      correlationId,
    );
    if (typeof successor.id !== 'string')
      throw new Error('Schedule change successor run ID missing');
    const successorRunId = successor.id;
    await assertSuccessorHasNoOverlappingActiveRuns(tx, tenantId, runId, successorRunId);
    const linkId = randomUUID();
    const cancelledProposalIds = proposals.rows.map((proposal) => proposal.id).sort();
    const result = json({
      id: linkId,
      predecessorRunId: runId,
      successorRunId,
      scheduleChangeRequestId: request.id,
      salesOrderLineId: request.sales_order_line_id,
      orderNumber: line.orderNumber,
      lineNumber: line.lineNumber,
      fromRequiredAt: dateOnly(request.from_required_at),
      requestedRequiredAt: dateOnly(request.requested_required_at),
      reason: request.reason,
      status: 'APPROVED',
      cancelledProposalIds,
      run: successor,
    });
    const canonicalHash = digest(result);
    const receipt = json({ ...result, canonicalHash });
    await tx.query(
      `INSERT INTO mrp_run_replans(
          id,tenant_id,predecessor_run_id,successor_run_id,reason,actor_id,correlation_id,
          idempotency_key,request_hash,canonical_hash,receipt)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        linkId,
        tenantId,
        runId,
        successorRunId,
        request.reason,
        context.actor.employeeId,
        correlationId,
        `SCH-${request.id}`,
        commandHash,
        canonicalHash,
        receipt,
      ],
    );
    await evidence(
      tx,
      'mrp.schedule-change.approved',
      'mrp-schedule-change',
      request.id,
      context,
      correlationId,
      receipt,
    );
    return receipt;
  }

  private async lockEligibleRun(tx: SqlClient, runId: string, tenantId: string): Promise<RunRow> {
    const run = (
      await tx.query<RunRow>(
        `SELECT id,run_number,status,as_of::text,as_of::date::text as as_of_date,horizon_end::text FROM mrp_runs
          WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
        [tenantId, runId],
      )
    ).rows[0];
    if (!run) throw new DomainError('not_found', 'MRP run not found');
    if (run.status !== 'COMPUTED')
      throw new DomainError(
        'conflict',
        'Schedule change requires an unapproved computed MRP batch',
      );
    const states = await tx.query<{ total: number; processed: number }>(
      `SELECT count(*)::int total,count(*) FILTER(WHERE state.state<>'PROPOSED')::int processed
         FROM mrp_proposals proposal JOIN mrp_proposal_effective_states state
           ON state.tenant_id=proposal.tenant_id AND state.proposal_id=proposal.id
        WHERE proposal.tenant_id=$1 AND proposal.mrp_run_id=$2`,
      [tenantId, runId],
    );
    if ((states.rows[0]?.processed ?? 0) > 0)
      throw new DomainError(
        'conflict',
        'Schedule change requires all batch proposals to remain unapproved',
      );
    return run;
  }

  private async lockEligibleLine(
    tx: SqlClient,
    lineId: string,
    runId: string,
    tenantId: string,
  ): Promise<LockedLine> {
    const line = (await tx.query<LockedLine>(LOCK_ELIGIBLE_LINE_QUERY, [tenantId, lineId, runId]))
      .rows[0];
    if (!line)
      throw new DomainError(
        'not_found',
        'Eligible released product line was not found in this MRP batch',
      );
    return line;
  }

  private async assertNoDownstreamCommitments(
    tx: SqlClient,
    lineId: string,
    tenantId: string,
  ): Promise<void> {
    const exists = (
      await tx.query<{ exists: boolean }>(
        'SELECT mrp_schedule_change_line_has_commitment($1,$2) exists',
        [tenantId, lineId],
      )
    ).rows[0]?.exists;
    if (exists)
      throw new DomainError(
        'conflict',
        'This order line has downstream purchasing, production, quality, or shipment records',
      );
  }
}

const LOCK_ELIGIBLE_LINE_QUERY = `
SELECT line.id,line.sales_order_id "salesOrderId",order_row.order_number "orderNumber",
       line.line_number "lineNumber",item.sku "itemSku",
       line.required_at::text "originalRequiredAt",
       coalesce(current_schedule.requested_required_at,line.required_at)::text "currentRequiredAt",
       current_schedule.approval_id "currentApprovalId",
       line.base_quantity::float8 "baseQuantity",line.base_unit_code "baseUnitCode"
FROM sales_order_lines line
JOIN sales_orders order_row ON order_row.tenant_id=line.tenant_id AND order_row.id=line.sales_order_id
JOIN manufacturing_item_versions version ON version.tenant_id=line.tenant_id AND version.id=line.item_version_id
JOIN manufacturing_items item ON item.tenant_id=version.tenant_id AND item.id=version.item_id
LEFT JOIN LATERAL (
  SELECT request.requested_required_at,approval.id approval_id
  FROM sales_order_line_schedule_requests request
  JOIN sales_order_line_schedule_approvals approval
    ON approval.tenant_id=request.tenant_id AND approval.request_id=request.id
  WHERE request.tenant_id=line.tenant_id AND request.sales_order_line_id=line.id
  ORDER BY approval.revision DESC LIMIT 1
) current_schedule ON true
WHERE line.tenant_id=$1 AND line.id=$2 AND line.line_kind='PRODUCT'
  AND order_row.status='RELEASED'
  AND EXISTS (
    SELECT 1 FROM mrp_demand_snapshots snapshot
    JOIN mrp_demand_signals demand
      ON demand.tenant_id=snapshot.tenant_id AND demand.id=snapshot.demand_signal_id
    JOIN mrp_demand_snapshot_line_allocations allocation
      ON allocation.tenant_id=snapshot.tenant_id AND allocation.demand_snapshot_id=snapshot.id
    WHERE snapshot.tenant_id=line.tenant_id AND snapshot.mrp_run_id=$3
      AND allocation.sales_order_line_id=line.id AND allocation.base_quantity=line.base_quantity
      AND allocation.base_unit_code=line.base_unit_code AND demand.source_id=line.sales_order_id
      AND demand.source_type IN('SALES_ORDER','SALES-ORDER')
      AND demand.item_version_id=line.item_version_id AND snapshot.item_version_id=line.item_version_id
      AND coalesce(current_schedule.requested_required_at,line.required_at)=snapshot.required_at
      AND allocation.schedule_approval_id IS NOT DISTINCT FROM current_schedule.approval_id
  )
FOR UPDATE OF line`;
