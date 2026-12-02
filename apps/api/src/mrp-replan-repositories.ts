import { createHash, randomUUID } from 'node:crypto';
import { canonicalize, DomainError, type Actor, type ScopeAnchor } from '@kingturf/domain';
import type { SqlClient } from '@kingturf/database';
import type { DataScope, JsonObject } from '@kingturf/types';
import { writeFixedVersionOneEvidence as evidence } from './audit-outbox.ts';
import { PostgresMrpRepository } from './mrp-repositories.ts';

type Context = Readonly<{
  actor: Actor;
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
}>;

const digest = (value: unknown) =>
  createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
const json = (value: unknown) => value as JsonObject;

const requireCompany = (context: Context) => {
  if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP'))
    throw new DomainError('forbidden', 'MRP planning requires company scope');
};

type ExistingReceipt = Readonly<{
  request_hash: string;
  receipt: JsonObject;
}>;
type LockedRun = Readonly<{
  id: string;
  run_number: string;
  status: string;
  as_of: string;
  horizon_end: string;
}>;
type LockedProposal = Readonly<{
  id: string;
  sequence: number;
  state: string;
}>;
export type MrpReplanHistoryItem = Readonly<{
  id: string;
  predecessorRunId: string;
  successorRunId: string;
  reason: string;
  createdAt: string;
  correlationId: string;
  canonicalHash: string;
}>;

const readReceipt = async (
  tx: SqlClient,
  tenantId: string,
  actorId: string,
  key: string,
  requestHash: string,
): Promise<JsonObject | null> => {
  const prior = (
    await tx.query<ExistingReceipt>(
      `SELECT request_hash,receipt FROM mrp_run_replans
        WHERE tenant_id=$1 AND actor_id=$2 AND idempotency_key=$3`,
      [tenantId, actorId, key],
    )
  ).rows[0];
  if (!prior) return null;
  if (prior.request_hash !== requestHash)
    throw new DomainError(
      'conflict',
      'Idempotency-Key has already been used for another replan request',
    );
  return prior.receipt;
};

const lockRun = async (tx: SqlClient, runId: string, tenantId: string): Promise<LockedRun> => {
  const run = (
    await tx.query<LockedRun>(
      `SELECT id,run_number,status,as_of::text,horizon_end::text
         FROM mrp_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
      [runId, tenantId],
    )
  ).rows[0];
  if (!run) throw new DomainError('not_found', 'MRP run not found');
  if (run.status !== 'COMPUTED')
    throw new DomainError('conflict', 'Only a computed MRP run can be replanned');
  return run;
};

const lockAndReadProposals = async (
  tx: SqlClient,
  tenantId: string,
  runId: string,
): Promise<LockedProposal[]> => {
  await tx.query(
    `SELECT id FROM mrp_proposals
      WHERE tenant_id=$1 AND mrp_run_id=$2
      ORDER BY id FOR UPDATE`,
    [tenantId, runId],
  );
  const proposals = (
    await tx.query<LockedProposal>(
      `SELECT p.id,s.sequence,s.state
         FROM mrp_proposals p
         JOIN mrp_proposal_effective_states s
           ON s.tenant_id=p.tenant_id AND s.proposal_id=p.id
        WHERE p.tenant_id=$1 AND p.mrp_run_id=$2
        ORDER BY p.id`,
      [tenantId, runId],
    )
  ).rows;
  if (proposals.some((proposal) => proposal.state !== 'PROPOSED'))
    throw new DomainError(
      'conflict',
      'This MRP run has approved, released, rejected, or cancelled proposals and cannot be replanned',
    );
  return proposals;
};

const assertNoDownstreamCommitments = async (
  tx: SqlClient,
  tenantId: string,
  runId: string,
): Promise<void> => {
  const committed = (
    await tx.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM mrp_proposals p
          WHERE p.tenant_id=$1 AND p.mrp_run_id=$2 AND (
          EXISTS(SELECT 1 FROM purchase_orders po WHERE po.tenant_id=p.tenant_id AND po.mrp_proposal_id=p.id)
          OR EXISTS(SELECT 1 FROM purchase_order_line_mrp_allocations a WHERE a.tenant_id=p.tenant_id AND a.mrp_proposal_id=p.id)
          OR EXISTS(SELECT 1 FROM production_orders wo WHERE wo.tenant_id=p.tenant_id AND wo.mrp_proposal_id=p.id)
          )
       ) exists`,
      [tenantId, runId],
    )
  ).rows[0]?.exists;
  if (committed)
    throw new DomainError(
      'conflict',
      'This MRP run already has purchase or production execution records and cannot be replanned',
    );
};

const assertNoOverlappingActiveRuns = async (
  tx: SqlClient,
  tenantId: string,
  runId: string,
): Promise<void> => {
  const overlapping = (
    await tx.query<{ run_number: string; run_id: string }>(
      `SELECT DISTINCT other.id run_id,other.run_number
         FROM mrp_demand_snapshots source
         JOIN mrp_demand_snapshots overlap
           ON overlap.tenant_id=source.tenant_id
          AND overlap.demand_signal_id=source.demand_signal_id
          AND overlap.mrp_run_id<>source.mrp_run_id
         JOIN mrp_runs other
           ON other.tenant_id=overlap.tenant_id AND other.id=overlap.mrp_run_id
         JOIN mrp_proposals p
           ON p.tenant_id=other.tenant_id AND p.mrp_run_id=other.id
         JOIN mrp_proposal_effective_states s
           ON s.tenant_id=p.tenant_id AND s.proposal_id=p.id
        WHERE source.tenant_id=$1 AND source.mrp_run_id=$2
          AND other.status IN('COMPUTED','APPROVED')
          AND s.state IN('PROPOSED','APPROVED','RELEASED')
        ORDER BY other.id`,
      [tenantId, runId],
    )
  ).rows;
  if (overlapping.length > 0)
    throw new DomainError(
      'conflict',
      `The same demand already has active proposals in another MRP run (${overlapping.map((row) => row.run_number).join(', ')})`,
    );
};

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
         JOIN mrp_proposals p
           ON p.tenant_id=other.tenant_id AND p.mrp_run_id=other.id
         JOIN mrp_proposal_effective_states s
           ON s.tenant_id=p.tenant_id AND s.proposal_id=p.id
        WHERE successor.tenant_id=$1 AND successor.mrp_run_id=$2
          AND other.id<>$3
          AND other.status IN('COMPUTED','APPROVED')
          AND s.state IN('PROPOSED','APPROVED','RELEASED')
        ORDER BY other.run_number`,
      [tenantId, successorRunId, predecessorRunId],
    )
  ).rows;
  if (overlapping.length > 0)
    throw new DomainError(
      'conflict',
      `The successor would duplicate active demand in another MRP run (${overlapping.map((row) => row.run_number).join(', ')})`,
    );
};

const cancelProposedRun = async (
  tx: SqlClient,
  tenantId: string,
  runId: string,
  proposals: readonly LockedProposal[],
  reason: string,
  context: Context,
  correlationId: string,
): Promise<string[]> => {
  const cancelled: string[] = [];
  for (const proposal of proposals) {
    const event = {
      id: proposal.id,
      state: 'CANCELLED',
      sequence: proposal.sequence + 1,
      reason: `Replanned: ${reason}`,
      predecessorRunId: runId,
    };
    await tx.query(
      `INSERT INTO mrp_proposal_events(
         tenant_id,proposal_id,sequence,state,reason,evidence,actor_id,correlation_id,canonical_hash)
       VALUES($1,$2,$3,'CANCELLED',$4,$5,$6,$7,$8)`,
      [
        tenantId,
        proposal.id,
        proposal.sequence + 1,
        event.reason,
        json({ replan: true, predecessorRunId: runId }),
        context.actor.employeeId,
        correlationId,
        digest(event),
      ],
    );
    cancelled.push(proposal.id);
  }
  await tx.query(`UPDATE mrp_runs SET status='CANCELLED' WHERE id=$1 AND tenant_id=$2`, [
    runId,
    tenantId,
  ]);
  return cancelled;
};

/**
 * J04 safe MVP: recompute only an unapproved MRP run with no downstream
 * commitments. The original run, its snapshots, and commercial order rows are
 * never edited. The shared MRP repository supplies the normal calculation
 * inside this transaction so cancellation and the replacement are atomic.
 */
export class PostgresMrpReplanRepository extends PostgresMrpRepository {
  public async listReplansForRun(runId: string, context: Context): Promise<MrpReplanHistoryItem[]> {
    requireCompany(context);
    const exists = (
      await this.db.query<{ found: boolean }>(
        'SELECT EXISTS(SELECT 1 FROM mrp_runs WHERE tenant_id=$1 AND id=$2) found',
        [context.actor.companyId, runId],
      )
    ).rows[0]?.found;
    if (!exists) throw new DomainError('not_found', 'MRP run not found');
    const rows = await this.db.query<{
      id: string;
      predecessor_run_id: string;
      successor_run_id: string;
      reason: string;
      created_at: string;
      correlation_id: string;
      canonical_hash: string;
    }>(
      `SELECT id,predecessor_run_id,successor_run_id,reason,created_at::text,correlation_id,canonical_hash
         FROM mrp_run_replans
        WHERE tenant_id=$1 AND (predecessor_run_id=$2 OR successor_run_id=$2)
        ORDER BY created_at,id`,
      [context.actor.companyId, runId],
    );
    return rows.rows.map((row) => ({
      id: row.id,
      predecessorRunId: row.predecessor_run_id,
      successorRunId: row.successor_run_id,
      reason: row.reason,
      createdAt: row.created_at,
      correlationId: row.correlation_id,
      canonicalHash: row.canonical_hash,
    }));
  }

  public replan(
    runId: string,
    input: Readonly<{ reason: string; idempotencyKey: string }>,
    context: Context,
    correlationId: string,
  ): Promise<JsonObject> {
    return this.db.transaction((tx) =>
      this.replanInTransaction(tx, runId, input, context, correlationId),
    );
  }

  private async replanInTransaction(
    tx: SqlClient,
    runId: string,
    input: Readonly<{ reason: string; idempotencyKey: string }>,
    context: Context,
    correlationId: string,
  ): Promise<JsonObject> {
    requireCompany(context);
    const tenantId = context.actor.companyId;
    const reason = input.reason.trim();
    const requestHash = digest({ runId, reason });
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `mrp-replan:${tenantId}`,
    ]);
    const replay = await readReceipt(
      tx,
      tenantId,
      context.actor.employeeId,
      input.idempotencyKey,
      requestHash,
    );
    if (replay) return replay;

    const predecessor = await lockRun(tx, runId, tenantId);
    const proposals = await lockAndReadProposals(tx, tenantId, runId);
    await assertNoDownstreamCommitments(tx, tenantId, runId);
    await assertNoOverlappingActiveRuns(tx, tenantId, runId);
    const cancelledProposalIds = await cancelProposedRun(
      tx,
      tenantId,
      runId,
      proposals,
      reason,
      context,
      correlationId,
    );
    return this.createSuccessorAndReceipt(
      tx,
      predecessor,
      input.idempotencyKey,
      requestHash,
      reason,
      cancelledProposalIds,
      context,
      correlationId,
    );
  }

  private async createSuccessorAndReceipt(
    tx: SqlClient,
    predecessor: LockedRun,
    idempotencyKey: string,
    requestHash: string,
    reason: string,
    cancelledProposalIds: string[],
    context: Context,
    correlationId: string,
  ): Promise<JsonObject> {
    const successor = await this.runInTransaction(
      tx,
      {
        runNumber: `RPL-${randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()}`,
        asOf: predecessor.as_of,
        horizonEnd: predecessor.horizon_end,
      },
      context,
      correlationId,
    );
    if (typeof successor.id !== 'string') throw new Error('MRP successor run did not return an ID');
    const successorRunId = successor.id;
    await assertSuccessorHasNoOverlappingActiveRuns(
      tx,
      context.actor.companyId,
      predecessor.id,
      successorRunId,
    );
    const replanId = randomUUID();
    const receiptBody = json({
      id: replanId,
      predecessorRunId: predecessor.id,
      successorRunId,
      run: successor,
      cancelledProposalIds,
      reason,
    });
    const canonicalHash = digest(receiptBody);
    const result = json({ ...receiptBody, canonicalHash });
    await tx.query(
      `INSERT INTO mrp_run_replans(
         id,tenant_id,predecessor_run_id,successor_run_id,reason,actor_id,correlation_id,
         idempotency_key,request_hash,canonical_hash,receipt)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        replanId,
        context.actor.companyId,
        predecessor.id,
        successorRunId,
        reason,
        context.actor.employeeId,
        correlationId,
        idempotencyKey,
        requestHash,
        canonicalHash,
        result,
      ],
    );
    await evidence(
      tx,
      'mrp.run.replanned',
      'mrp-run-replan',
      replanId,
      context,
      correlationId,
      result,
    );
    return result;
  }
}
