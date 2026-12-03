import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { JsonObject } from '@kingturf/types';
import { PostgresManufacturingRepository } from '../src/manufacturing-repositories.js';
import { PostgresMrpReplanRepository } from '../src/mrp-replan-repositories.js';
import { ownedPostgres } from './fixtures/owned-postgres.js';

const identifier = (value: JsonObject, key = 'id'): string => {
  const id = value[key];
  if (typeof id !== 'string') throw new Error(`Expected ${key} in MRP fixture result`);
  return id;
};

describe('J04 atomic MRP run replanning against PostgreSQL', () => {
  const migrationsDirectory = fileURLToPath(
    new URL('../../../packages/database/migrations/', import.meta.url),
  );
  let fixture: Awaited<ReturnType<typeof ownedPostgres>> | undefined;
  let manufacturing: PostgresManufacturingRepository;
  let mrp: PostgresMrpReplanRepository;
  let product: JsonObject;
  let run: JsonObject;
  let proposalId: string;

  const state = () => {
    if (!fixture) throw new Error('Owned MRP fixture is unavailable');
    return fixture;
  };

  beforeEach(async () => {
    fixture = await ownedPostgres('mrp_replan_pg', migrationsDirectory);
    manufacturing = new PostgresManufacturingRepository(state().db);
    mrp = new PostgresMrpReplanRepository(state().db);
    product = await manufacturing.createItem(
      {
        sku: `REPLAN-${randomUUID().slice(0, 8).toUpperCase()}`,
        name: 'Synthetic J04 planning item',
        itemType: 'FINISHED_GOOD',
        baseUnitCode: 'EA',
        specification: {},
        effectiveAt: '2025-01-01T00:00:00Z',
        publish: true,
      },
      state().context,
      randomUUID(),
    );
    await mrp.createPolicy(
      {
        itemVersionId: identifier(product),
        safetyStock: '0',
        minimumOrderQuantity: '1',
        orderMultiple: '1',
        leadTimeDays: 0,
        freezeWindowDays: 0,
        makeOrBuy: 'BUY',
        effectiveAt: '2025-01-01T00:00:00Z',
      },
      state().context,
      randomUUID(),
    );
    await mrp.createDemand(
      {
        itemVersionId: identifier(product),
        sourceType: 'TEST_J04_REPLAN',
        sourceId: randomUUID(),
        requiredAt: '2026-02-01',
        quantity: '10',
        priority: 100,
      },
      state().context,
      randomUUID(),
    );
    run = await mrp.run(
      {
        runNumber: `BASE-${randomUUID().slice(0, 8).toUpperCase()}`,
        asOf: '2026-01-01T00:00:00Z',
        horizonEnd: '2026-03-01',
      },
      state().context,
      randomUUID(),
    );
    const proposals = await state().db.query<{ id: string }>(
      `SELECT id FROM mrp_proposals WHERE tenant_id=$1 AND mrp_run_id=$2`,
      [state().company, identifier(run)],
    );
    proposalId = proposals.rows[0]?.id ?? '';
    if (!proposalId) throw new Error('Synthetic MRP proposal was not generated');
  }, 30_000);

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it('cancels the prior proposal and run, recomputes atomically, and replays the actor-bound receipt', async () => {
    const predecessorRunId = identifier(run);
    const originalSnapshot = await state().db.query<JsonObject>(
      `SELECT to_jsonb(s) snapshot FROM mrp_demand_snapshots s
        WHERE s.tenant_id=$1 AND s.mrp_run_id=$2`,
      [state().company, predecessorRunId],
    );
    const correlationId = randomUUID();
    const input = {
      reason: 'Updated inventory and capacity',
      idempotencyKey: 'j04-replan-key-001',
    };

    const result = await mrp.replan(predecessorRunId, input, state().context, correlationId);
    expect(result).toMatchObject({
      predecessorRunId,
      reason: input.reason,
      run: { status: 'COMPUTED', calculationCount: 1, proposalCount: 1 },
    });
    const successorRunId = identifier(result, 'successorRunId');
    expect(identifier(result, 'id')).toBeTruthy();

    const persisted = await state().db.query<{
      predecessor_status: string;
      successor_status: string;
      proposal_state: string;
      predecessor_snapshot: JsonObject;
    }>(
      `SELECT old.status predecessor_status,new.status successor_status,s.state proposal_state,
              (SELECT to_jsonb(x) FROM mrp_demand_snapshots x
                WHERE x.tenant_id=old.tenant_id AND x.mrp_run_id=old.id) predecessor_snapshot
         FROM mrp_runs old
         JOIN mrp_runs new ON new.tenant_id=old.tenant_id AND new.id=$3
         JOIN mrp_proposal_effective_states s ON s.tenant_id=old.tenant_id AND s.proposal_id=$4
        WHERE old.tenant_id=$1 AND old.id=$2`,
      [state().company, predecessorRunId, successorRunId, proposalId],
    );
    expect(persisted.rows[0]).toMatchObject({
      predecessor_status: 'CANCELLED',
      successor_status: 'COMPUTED',
      proposal_state: 'CANCELLED',
      predecessor_snapshot: originalSnapshot.rows[0]?.snapshot,
    });

    const replay = await mrp.replan(predecessorRunId, input, state().context, randomUUID());
    expect(replay).toEqual(result);
    await expect(
      mrp.replan(
        predecessorRunId,
        { ...input, reason: 'Different intent under the same key' },
        state().context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });

    const historyFromOld = await mrp.listReplansForRun(predecessorRunId, state().context);
    const historyFromNew = await mrp.listReplansForRun(successorRunId, state().context);
    expect(historyFromOld).toEqual(historyFromNew);
    expect(historyFromOld).toHaveLength(1);
    expect(historyFromOld[0]).toMatchObject({ predecessorRunId, successorRunId });
    await expect(
      mrp.transitionProposal(
        proposalId,
        'APPROVED',
        { reason: 'A cancelled proposal cannot re-enter approval', evidence: {} },
        state().context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'P0001' });
    await expect(
      state().db.query(
        `INSERT INTO mrp_run_replans(
           id,tenant_id,predecessor_run_id,successor_run_id,reason,actor_id,correlation_id,
           idempotency_key,request_hash,canonical_hash,receipt)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
                jsonb_set(jsonb_set($11::jsonb,'{id}',to_jsonb($1::uuid)),
                          '{cancelledProposalIds}','[]'::jsonb))`,
        [
          randomUUID(),
          state().company,
          predecessorRunId,
          successorRunId,
          input.reason,
          state().employee,
          randomUUID(),
          'j04-forged-receipt',
          'c'.repeat(64),
          identifier(result, 'canonicalHash'),
          result,
        ],
      ),
    ).rejects.toThrow(
      'MRP replan receipt proposal list does not match cancelled predecessor proposals',
    );
    const counts = await state().db.query<{ runs: number; replans: number }>(
      `SELECT (SELECT count(*)::int FROM mrp_runs WHERE tenant_id=$1) runs,
              (SELECT count(*)::int FROM mrp_run_replans WHERE tenant_id=$1) replans`,
      [state().company],
    );
    expect(counts.rows[0]).toEqual({ runs: 2, replans: 1 });
  });

  it('rejects a proposal after it enters approval without mutating the source run', async () => {
    await mrp.transitionProposal(
      proposalId,
      'APPROVED',
      { reason: 'Approve for concurrency guard', evidence: {} },
      state().context,
      randomUUID(),
    );
    await expect(
      mrp.replan(
        identifier(run),
        { reason: 'must not cancel approval', idempotencyKey: 'j04-replan-approved-01' },
        state().context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    const unchanged = await state().db.query<{
      run_status: string;
      proposal_state: string;
      replans: number;
    }>(
      `SELECT r.status run_status,s.state proposal_state,
              (SELECT count(*)::int FROM mrp_run_replans x WHERE x.tenant_id=r.tenant_id) replans
         FROM mrp_runs r JOIN mrp_proposal_effective_states s
           ON s.tenant_id=r.tenant_id AND s.proposal_id=$3
        WHERE r.tenant_id=$1 AND r.id=$2`,
      [state().company, identifier(run), proposalId],
    );
    expect(unchanged.rows[0]).toEqual({
      run_status: 'COMPUTED',
      proposal_state: 'APPROVED',
      replans: 0,
    });
  });

  it('rejects a source run while the same demand remains active in another run', async () => {
    await mrp.run(
      {
        runNumber: `OVERLAP-${randomUUID().slice(0, 8).toUpperCase()}`,
        asOf: '2026-01-01T00:00:00Z',
        horizonEnd: '2026-03-01',
      },
      state().context,
      randomUUID(),
    );
    await expect(
      mrp.replan(
        identifier(run),
        { reason: 'Duplicate active demand run', idempotencyKey: 'j04-replan-overlap-01' },
        state().context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    const unchanged = await state().db.query<{ run_status: string; proposal_state: string }>(
      `SELECT r.status run_status,s.state proposal_state
         FROM mrp_runs r JOIN mrp_proposal_effective_states s
           ON s.tenant_id=r.tenant_id AND s.proposal_id=$3
        WHERE r.tenant_id=$1 AND r.id=$2`,
      [state().company, identifier(run), proposalId],
    );
    expect(unchanged.rows[0]).toEqual({ run_status: 'COMPUTED', proposal_state: 'PROPOSED' });
  });

  it('rejects when the successor snapshot would absorb a new demand already active elsewhere', async () => {
    const newDemand = await mrp.createDemand(
      {
        itemVersionId: identifier(product),
        sourceType: 'TEST_J04_REPLAN',
        sourceId: randomUUID(),
        requiredAt: '2026-01-20',
        quantity: '5',
        priority: 100,
      },
      state().context,
      randomUUID(),
    );
    const newDemandId = identifier(newDemand);
    const otherRun = await mrp.run(
      {
        runNumber: `NEW-DEMAND-${randomUUID().slice(0, 8).toUpperCase()}`,
        asOf: '2026-01-15T00:00:00Z',
        horizonEnd: '2026-01-31',
      },
      state().context,
      randomUUID(),
    );
    const snapshots = await state().db.query<{ run_id: string; demand_signal_id: string }>(
      `SELECT mrp_run_id run_id,demand_signal_id FROM mrp_demand_snapshots
        WHERE tenant_id=$1 AND demand_signal_id=$2 ORDER BY mrp_run_id`,
      [state().company, newDemandId],
    );
    expect(snapshots.rows).toEqual([
      { run_id: identifier(otherRun), demand_signal_id: newDemandId },
    ]);

    const correlationId = randomUUID();
    await expect(
      mrp.replan(
        identifier(run),
        {
          reason: 'Successor would absorb already planned demand',
          idempotencyKey: 'j04-replan-late-demand-01',
        },
        state().context,
        correlationId,
      ),
    ).rejects.toMatchObject({ code: 'conflict' });

    const unchanged = await state().db.query<{
      run_status: string;
      proposal_state: string;
      run_count: number;
      snapshot_count: number;
      replan_count: number;
    }>(
      `SELECT old.status run_status,s.state proposal_state,
              (SELECT count(*)::int FROM mrp_runs WHERE tenant_id=$1) run_count,
              (SELECT count(*)::int FROM mrp_demand_snapshots WHERE tenant_id=$1) snapshot_count,
              (SELECT count(*)::int FROM mrp_run_replans WHERE tenant_id=$1) replan_count
         FROM mrp_runs old JOIN mrp_proposal_effective_states s
           ON s.tenant_id=old.tenant_id AND s.proposal_id=$3
        WHERE old.tenant_id=$1 AND old.id=$2`,
      [state().company, identifier(run), proposalId],
    );
    expect(unchanged.rows[0]).toEqual({
      run_status: 'COMPUTED',
      proposal_state: 'PROPOSED',
      run_count: 2,
      snapshot_count: 2,
      replan_count: 0,
    });
    const audit = await state().db.query<{ count: number }>(
      `SELECT (SELECT count(*)::int FROM audit_events WHERE correlation_id=$1)
            +(SELECT count(*)::int FROM domain_event_outbox WHERE correlation_id=$1) count`,
      [correlationId],
    );
    expect(audit.rows[0]?.count).toBe(0);
  });

  it('provisions replan to new demand-planner role clones without approval or release authority', async () => {
    const roles = await state().db.query<{
      template_replan: boolean;
      granted_replan: boolean;
      granted_run: boolean;
      granted_read: boolean;
      granted_approve: boolean;
      granted_release: boolean;
    }>(
      `SELECT
         EXISTS(SELECT 1 FROM atomic_role_template_permissions tp JOIN permissions p ON p.id=tp.permission_id
                 WHERE tp.role_code='KT_DEMAND_PLANNER' AND p.capability='mrp:replan') template_replan,
         EXISTS(SELECT 1 FROM roles r JOIN role_permission_grants g ON g.role_id=r.id JOIN permissions p ON p.id=g.permission_id
                 WHERE r.organization_id=$1 AND r.code='KT_DEMAND_PLANNER' AND p.capability='mrp:replan') granted_replan,
         EXISTS(SELECT 1 FROM roles r JOIN role_permission_grants g ON g.role_id=r.id JOIN permissions p ON p.id=g.permission_id
                 WHERE r.organization_id=$1 AND r.code='KT_DEMAND_PLANNER' AND p.capability='mrp:run') granted_run,
         EXISTS(SELECT 1 FROM roles r JOIN role_permission_grants g ON g.role_id=r.id JOIN permissions p ON p.id=g.permission_id
                 WHERE r.organization_id=$1 AND r.code='KT_DEMAND_PLANNER' AND p.capability='mrp:read') granted_read,
         EXISTS(SELECT 1 FROM roles r JOIN role_permission_grants g ON g.role_id=r.id JOIN permissions p ON p.id=g.permission_id
                 WHERE r.organization_id=$1 AND r.code='KT_DEMAND_PLANNER' AND p.capability='mrp:approve') granted_approve,
         EXISTS(SELECT 1 FROM roles r JOIN role_permission_grants g ON g.role_id=r.id JOIN permissions p ON p.id=g.permission_id
                 WHERE r.organization_id=$1 AND r.code='KT_DEMAND_PLANNER' AND p.capability='mrp:release') granted_release`,
      [state().company],
    );
    expect(roles.rows[0]).toEqual({
      template_replan: true,
      granted_replan: true,
      granted_run: true,
      granted_read: true,
      granted_approve: false,
      granted_release: false,
    });
  });

  it('serializes replan against approval so exactly one transition can commit', async () => {
    const predecessorRunId = identifier(run);
    let releaseApproval!: () => void;
    let signalProposalLock!: () => void;
    const approvalGate = new Promise<void>((resolve) => {
      releaseApproval = resolve;
    });
    const proposalLocked = new Promise<void>((resolve) => {
      signalProposalLock = resolve;
    });
    const correlationId = randomUUID();
    const approval = state().db.transaction(async (tx) => {
      const current = (
        await tx.query<{ sequence: number }>(
          `SELECT e.sequence FROM mrp_proposal_events e
            WHERE e.tenant_id=$1 AND e.proposal_id=$2
            ORDER BY e.sequence DESC LIMIT 1`,
          [state().company, proposalId],
        )
      ).rows[0];
      await tx.query('SELECT id FROM mrp_proposals WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
        state().company,
        proposalId,
      ]);
      signalProposalLock();
      await approvalGate;
      await tx.query(
        `INSERT INTO mrp_proposal_events(
           tenant_id,proposal_id,sequence,state,reason,evidence,actor_id,correlation_id,canonical_hash)
         VALUES($1,$2,$3,'APPROVED','Barrier-controlled approval','{}'::jsonb,$4,$5,$6)`,
        [
          state().company,
          proposalId,
          (current?.sequence ?? 0) + 1,
          state().employee,
          correlationId,
          'e'.repeat(64),
        ],
      );
    });
    await proposalLocked;
    const replan = mrp.replan(
      predecessorRunId,
      { reason: 'Concurrent replan', idempotencyKey: 'j04-replan-race-0001' },
      state().context,
      randomUUID(),
    );

    let observedLockWait = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await state().db.query<{ waiting: boolean }>(
        `SELECT EXISTS(
           SELECT 1 FROM pg_stat_activity
            WHERE pid<>pg_backend_pid() AND state='active' AND wait_event_type='Lock'
              AND query LIKE '%SELECT id FROM mrp_proposals%'
         ) waiting`,
      );
      if (waiting.rows[0]?.waiting) {
        observedLockWait = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!observedLockWait) releaseApproval();
    expect(observedLockWait).toBe(true);
    releaseApproval();
    await approval;
    await expect(replan).rejects.toMatchObject({ code: 'conflict' });

    const final = await state().db.query<{
      run_status: string;
      proposal_state: string;
      replan_count: number;
    }>(
      `SELECT r.status run_status,s.state proposal_state,
              (SELECT count(*)::int FROM mrp_run_replans x WHERE x.tenant_id=r.tenant_id) replan_count
         FROM mrp_runs r JOIN mrp_proposal_effective_states s
           ON s.tenant_id=r.tenant_id AND s.proposal_id=$3
        WHERE r.tenant_id=$1 AND r.id=$2`,
      [state().company, predecessorRunId, proposalId],
    );
    const row = final.rows[0];
    expect(row).toBeDefined();
    expect(row).toMatchObject({
      run_status: 'COMPUTED',
      proposal_state: 'APPROVED',
      replan_count: 0,
    });
  });

  it('makes ordinary run materialization hold the same tenant admission lock as replan', async () => {
    await state().db.query(`
      CREATE FUNCTION pause_j04_ordinary_run() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtextextended('j04-test-ordinary-run',0));
        RETURN NEW;
      END $$;
      CREATE TRIGGER pause_j04_ordinary_run BEFORE INSERT ON mrp_runs
        FOR EACH ROW EXECUTE FUNCTION pause_j04_ordinary_run();
    `);
    let releaseBarrier!: () => void;
    let signalBarrier!: () => void;
    const barrierGate = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const barrierLocked = new Promise<void>((resolve) => {
      signalBarrier = resolve;
    });
    const barrier = state().db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'j04-test-ordinary-run',
      ]);
      signalBarrier();
      await barrierGate;
    });
    await barrierLocked;

    const ordinaryRun = mrp.run(
      {
        runNumber: `BARRIER-${randomUUID().slice(0, 8).toUpperCase()}`,
        asOf: '2026-01-01T00:00:00Z',
        horizonEnd: '2026-03-01',
      },
      state().context,
      randomUUID(),
    );
    let ordinaryRunPaused = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await state().db.query<{ paused: boolean }>(
        `SELECT EXISTS(
           SELECT 1 FROM pg_stat_activity
            WHERE pid<>pg_backend_pid() AND state='active' AND wait_event_type='Lock'
              AND query LIKE '%INSERT INTO mrp_runs%'
         ) paused`,
      );
      if (waiting.rows[0]?.paused) {
        ordinaryRunPaused = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!ordinaryRunPaused) {
      releaseBarrier();
      await barrier;
      await ordinaryRun;
    }
    expect(ordinaryRunPaused).toBe(true);

    const replan = mrp.replan(
      identifier(run),
      { reason: 'Must wait for ordinary run', idempotencyKey: 'j04-replan-run-lock-01' },
      state().context,
      randomUUID(),
    );
    let bothBlocked = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await state().db.query<{ count: number }>(
        `SELECT count(*)::int count FROM pg_stat_activity
          WHERE pid<>pg_backend_pid() AND state='active' AND wait_event_type='Lock'
            AND (query LIKE '%INSERT INTO mrp_runs%' OR query LIKE '%pg_advisory_xact_lock%')`,
      );
      if ((waiting.rows[0]?.count ?? 0) >= 2) {
        bothBlocked = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    releaseBarrier();
    await barrier;
    await ordinaryRun;
    expect(bothBlocked).toBe(true);
    await expect(replan).rejects.toMatchObject({ code: 'conflict' });

    const unchanged = await state().db.query<{ run_status: string; proposal_state: string }>(
      `SELECT r.status run_status,s.state proposal_state
         FROM mrp_runs r JOIN mrp_proposal_effective_states s
           ON s.tenant_id=r.tenant_id AND s.proposal_id=$3
        WHERE r.tenant_id=$1 AND r.id=$2`,
      [state().company, identifier(run), proposalId],
    );
    expect(unchanged.rows[0]).toEqual({ run_status: 'COMPUTED', proposal_state: 'PROPOSED' });
  });

  it('rolls back old cancellations when successor computation fails', async () => {
    await state().db.query(`
      CREATE FUNCTION reject_j04_successor() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.run_number LIKE 'RPL-%' THEN RAISE EXCEPTION 'synthetic successor failure'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER reject_j04_successor BEFORE INSERT ON mrp_runs
        FOR EACH ROW EXECUTE FUNCTION reject_j04_successor();
    `);
    await expect(
      mrp.replan(
        identifier(run),
        { reason: 'Inject successor failure', idempotencyKey: 'j04-replan-rollback-01' },
        state().context,
        randomUUID(),
      ),
    ).rejects.toThrow('synthetic successor failure');

    const unchanged = await state().db.query<{
      run_status: string;
      proposal_state: string;
      event_count: number;
      replan_count: number;
    }>(
      `SELECT r.status run_status,s.state proposal_state,
              (SELECT count(*)::int FROM mrp_proposal_events e WHERE e.tenant_id=r.tenant_id AND e.proposal_id=$3) event_count,
              (SELECT count(*)::int FROM mrp_run_replans x WHERE x.tenant_id=r.tenant_id) replan_count
         FROM mrp_runs r JOIN mrp_proposal_effective_states s
           ON s.tenant_id=r.tenant_id AND s.proposal_id=$3
        WHERE r.tenant_id=$1 AND r.id=$2`,
      [state().company, identifier(run), proposalId],
    );
    expect(unchanged.rows[0]).toEqual({
      run_status: 'COMPUTED',
      proposal_state: 'PROPOSED',
      event_count: 1,
      replan_count: 0,
    });
  });
});
