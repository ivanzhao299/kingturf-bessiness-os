import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { JsonObject } from '@kingturf/types';
import { PostgresManufacturingRepository } from '../src/manufacturing-repositories.js';
import { PostgresMrpRepository } from '../src/mrp-repositories.js';
import { PostgresMrpReplanRepository } from '../src/mrp-replan-repositories.js';
import { PostgresMrpScheduleChangeRepository } from '../src/mrp-schedule-change-repositories.js';
import { PostgresQuoteToCashRepository } from '../src/qtc-repositories.js';
import { allocateSignedDiscount } from '../src/order-discount-allocation.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';

const id = (value: JsonObject, key = 'id'): string => {
  const result = value[key];
  if (typeof result !== 'string') throw new Error(`Expected ${key} in schedule-change fixture`);
  return result;
};

describe('J04 schedule-change commands against real PostgreSQL', () => {
  const migrationDirectory = fileURLToPath(
    new URL('../../../packages/database/migrations/', import.meta.url),
  );
  let fixture: Awaited<ReturnType<typeof ownedCommercialGraph>> | undefined;
  const state = () => {
    if (!fixture) throw new Error('Owned schedule-change fixture missing');
    return fixture;
  };

  beforeEach(async () => {
    fixture = await ownedCommercialGraph({
      migrationDirectory,
      stopAfterSignature: true,
      quoteLineQuantity: '10',
      productLineQuantities: ['4', '6'],
    });
  }, 60_000);
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  const createReleasedOrderAndRun = async (safetyStock = '0') => {
    const { db, context, graph } = state();
    const item = await new PostgresManufacturingRepository(db).createItem(
      {
        sku: `SCHED-${randomUUID().slice(0, 8).toUpperCase()}`,
        name: 'Synthetic schedule-change finished good',
        itemType: 'FINISHED_GOOD',
        baseUnitCode: 'EA',
        specification: {},
        effectiveAt: '2026-01-01T00:00:00Z',
        publish: true,
      },
      context,
      randomUUID(),
    );
    const quoteLines = await db.query<{
      id: string;
      quantity: string;
      unit_code: string;
      unit_price: string;
      total: string;
      line_number: number;
    }>(
      `SELECT id,quantity::text,unit_code,unit_price::text,total::text,line_number
         FROM quote_lines WHERE tenant_id=$1 AND quote_revision_id=$2 ORDER BY line_number`,
      [context.actor.companyId, graph.quoteRevisionId],
    );
    expect(quoteLines.rows.map((line) => line.quantity)).toEqual(['4.000000', '6.000000']);
    const quote = (
      await db.query<{ discount: string }>(
        'SELECT discount::text FROM quote_revisions WHERE tenant_id=$1 AND id=$2',
        [context.actor.companyId, graph.quoteRevisionId],
      )
    ).rows[0];
    if (!quote) throw new Error('Signed quote revision missing');
    const netLines = allocateSignedDiscount(
      quoteLines.rows.map((line) => ({
        quoteLineId: line.id,
        lineNumber: line.line_number,
        grossTotal: line.total,
      })),
      quote.discount,
    );
    const order = await new PostgresQuoteToCashRepository(db).createOrder(
      {
        customerId: graph.customerId,
        opportunityId: graph.opportunityId,
        orderNumber: `SCHED-${randomUUID().slice(0, 8).toUpperCase()}`,
        quoteRevisionId: graph.quoteRevisionId,
        quoteSnapshotId: graph.quoteSnapshotId,
        creditDecisionId: graph.creditDecisionId,
        contractRevisionId: graph.contractRevisionId,
        signatureEvidenceId: graph.signatureEvidenceId,
        currency: 'CNY',
        total: '950000',
        lines: quoteLines.rows.map((line, index) => {
          const net = netLines[index];
          if (!net) throw new Error('Signed quote discount allocation missing');
          return {
            description: `Synthetic signed product line ${String(index + 1)}`,
            quantity: line.quantity,
            unitPrice: line.unit_price,
            total: net.netTotal,
            quoteLineId: line.id,
            lineKind: 'PRODUCT',
            itemVersionId: id(item),
            salesUnitCode: line.unit_code,
            baseUnitCode: 'EA',
            conversionFactor: '1',
            baseQuantity: line.quantity,
            requiredAt: '2026-12-10',
          };
        }),
      },
      `SCHEDULE-ORDER-${randomUUID()}`,
      context,
      randomUUID(),
    );
    const lines = await db.query<{
      id: string;
      line_number: number;
      base_quantity: string;
      base_unit_code: string;
      required_at: string;
      total: string;
    }>(
      `SELECT id,line_number,base_quantity::text,base_unit_code,required_at::text,total::text
         FROM sales_order_lines WHERE tenant_id=$1 AND sales_order_id=$2 ORDER BY line_number`,
      [context.actor.companyId, order.id],
    );
    expect(lines.rows.map((line) => line.base_quantity)).toEqual(['4.000000', '6.000000']);
    const orderFacts = await db.query<{ facts: JsonObject; lineFacts: JsonObject }>(
      `SELECT to_jsonb(order_row) facts,
              coalesce((SELECT jsonb_agg(to_jsonb(line) ORDER BY line.line_number)
                FROM sales_order_lines line WHERE line.tenant_id=order_row.tenant_id
                  AND line.sales_order_id=order_row.id),'[]'::jsonb) lineFacts
         FROM sales_orders order_row WHERE order_row.tenant_id=$1 AND order_row.id=$2`,
      [context.actor.companyId, order.id],
    );
    const mrp = new PostgresMrpRepository(db);
    await mrp.createPolicy(
      {
        itemVersionId: id(item),
        safetyStock,
        minimumOrderQuantity: '0',
        orderMultiple: '1',
        leadTimeDays: 0,
        freezeWindowDays: 0,
        makeOrBuy: 'MAKE',
        effectiveAt: '2026-01-01T00:00:00Z',
      },
      context,
      randomUUID(),
    );
    const predecessor = await mrp.run(
      {
        runNumber: `SCHEDULE-OLD-${randomUUID().slice(0, 6)}`,
        asOf: '2026-11-01T00:00:00Z',
        horizonEnd: '2026-12-31',
      },
      context,
      randomUUID(),
    );
    const source = await db.query<{ id: string; required_at: string; quantity: string }>(
      `SELECT id,required_at::text,quantity::text FROM mrp_demand_signals
        WHERE tenant_id=$1 AND source_id=$2 AND source_type='SALES_ORDER'`,
      [context.actor.companyId, order.id],
    );
    expect(source.rows).toHaveLength(1);
    expect(source.rows[0]).toMatchObject({ required_at: '2026-12-10', quantity: '10.000000' });
    return {
      db,
      context,
      order,
      item,
      lines: lines.rows,
      predecessor,
      source: source.rows[0],
      orderFacts: orderFacts.rows[0],
    };
  };

  it('changes only the second 6-unit line after independent approval; preserves facts and replays both commands', async () => {
    const { db, context, order, lines, predecessor, source, orderFacts } =
      await createReleasedOrderAndRun('100');
    const roleGrants = await db.query<{ role_code: string; capability: string }>(
      `SELECT template.role_code,permission.capability
         FROM atomic_role_template_permissions template
         JOIN permissions permission ON permission.id=template.permission_id
        WHERE (template.role_code,permission.capability) IN (
          ('KT_DEMAND_PLANNER','mrp:schedule-request'),
          ('KT_MRP_APPROVER','mrp:schedule-approve')
        ) ORDER BY template.role_code`,
    );
    expect(roleGrants.rows).toEqual([
      { role_code: 'KT_DEMAND_PLANNER', capability: 'mrp:schedule-request' },
      { role_code: 'KT_MRP_APPROVER', capability: 'mrp:schedule-approve' },
    ]);
    const secondLine = lines[1];
    if (!secondLine || !source) throw new Error('Second signed line or source signal missing');
    const predecessorId = id(predecessor);
    const originalSnapshot = await db.query<{ row: JsonObject }>(
      `SELECT jsonb_build_object(
         'snapshot',to_jsonb(snapshot),
         'allocations',(SELECT jsonb_agg(to_jsonb(allocation) ORDER BY allocation.sales_order_line_id)
           FROM mrp_demand_snapshot_line_allocations allocation
           WHERE allocation.tenant_id=snapshot.tenant_id AND allocation.demand_snapshot_id=snapshot.id)
       ) row FROM mrp_demand_snapshots snapshot WHERE snapshot.tenant_id=$1 AND snapshot.mrp_run_id=$2`,
      [context.actor.companyId, predecessorId],
    );
    const repository = new PostgresMrpScheduleChangeRepository(db);
    const requestInput = {
      salesOrderLineId: secondLine.id,
      requestedRequiredAt: '2026-12-01',
      reason: 'Move internal production earlier to match available machine capacity',
      idempotencyKey: 'schedule-request-001',
    };
    const requestReceipt = await repository.requestScheduleChange(
      predecessorId,
      requestInput,
      context,
      randomUUID(),
    );
    expect(requestReceipt).toMatchObject({ status: 'PENDING', fromRequiredAt: '2026-12-10' });
    expect(
      await repository.requestScheduleChange(predecessorId, requestInput, context, randomUUID()),
    ).toEqual(requestReceipt);
    const pendingRun = await new PostgresMrpRepository(db).run(
      {
        runNumber: `SCHEDULE-PENDING-${randomUUID().slice(0, 6)}`,
        asOf: '2026-11-01T00:00:00Z',
        horizonEnd: '2026-12-31',
      },
      context,
      randomUUID(),
    );
    expect(pendingRun.inputHash).toBe(predecessor.inputHash);
    const pendingSnapshots = await db.query<{
      required_at: string;
      quantity: string;
      line_id: string;
      approval_id: string | null;
    }>(
      `SELECT snapshot.required_at::text,snapshot.quantity::text,
              allocation.sales_order_line_id line_id,allocation.schedule_approval_id approval_id
         FROM mrp_demand_snapshots snapshot
         JOIN mrp_demand_snapshot_line_allocations allocation
           ON allocation.tenant_id=snapshot.tenant_id AND allocation.demand_snapshot_id=snapshot.id
        WHERE snapshot.tenant_id=$1 AND snapshot.mrp_run_id=$2
        ORDER BY snapshot.required_at,allocation.sales_order_line_id`,
      [context.actor.companyId, id(pendingRun)],
    );
    expect(pendingSnapshots.rows).toHaveLength(2);
    expect(
      pendingSnapshots.rows.every(
        (row) =>
          row.required_at === '2026-12-10' &&
          row.quantity === '10.000000' &&
          row.approval_id === null,
      ),
    ).toBe(true);
    expect(new Set(pendingSnapshots.rows.map((row) => row.line_id))).toEqual(
      new Set(lines.map((line) => line.id)),
    );
    const pendingProposalIds = await db.query<{ id: string }>(
      'SELECT id FROM mrp_proposals WHERE tenant_id=$1 AND mrp_run_id=$2 ORDER BY id',
      [context.actor.companyId, id(pendingRun)],
    );
    for (const proposal of pendingProposalIds.rows)
      await new PostgresMrpRepository(db).transitionProposal(
        proposal.id,
        'CANCELLED',
        { reason: 'Close pending-only projection fixture', evidence: {} },
        context,
        randomUUID(),
      );
    await db.query(`UPDATE mrp_runs SET status='CANCELLED' WHERE tenant_id=$1 AND id=$2`, [
      context.actor.companyId,
      id(pendingRun),
    ]);
    const pendingList = await repository.listScheduleChanges(predecessorId, context, true, true);
    expect((pendingList.items as JsonObject[])[0]).toMatchObject({
      status: 'PENDING',
      mayApprove: false,
    });
    const requestId = id(requestReceipt);
    const reviewerContext = {
      ...context,
      actor: { ...context.actor, employeeId: state().reviewerEmployee },
    };
    const approverList = await repository.listScheduleChanges(
      predecessorId,
      reviewerContext,
      true,
      false,
    );
    expect((approverList.items as JsonObject[])[0]).toMatchObject({
      status: 'PENDING',
      mayApprove: true,
    });
    const approvalKey = 'schedule-approve-001';
    const approvalReceipt = await repository.approveScheduleChange(
      predecessorId,
      requestId,
      approvalKey,
      reviewerContext,
      randomUUID(),
    );
    expect(approvalReceipt).toMatchObject({
      predecessorRunId: predecessorId,
      scheduleChangeRequestId: requestId,
      salesOrderLineId: secondLine.id,
      fromRequiredAt: '2026-12-10',
      requestedRequiredAt: '2026-12-01',
      status: 'APPROVED',
    });
    expect(
      await repository.approveScheduleChange(
        predecessorId,
        requestId,
        approvalKey,
        reviewerContext,
        randomUUID(),
      ),
    ).toEqual(approvalReceipt);
    const successorRunId = id(approvalReceipt, 'successorRunId');
    const revised = await db.query<{
      required_at: string;
      quantity: string;
      line_id: string;
      schedule_approval_id: string | null;
    }>(
      `SELECT snapshot.required_at::text,snapshot.quantity::text,
              allocation.sales_order_line_id line_id,allocation.schedule_approval_id
         FROM mrp_demand_snapshots snapshot
         JOIN mrp_demand_snapshot_line_allocations allocation
           ON allocation.tenant_id=snapshot.tenant_id AND allocation.demand_snapshot_id=snapshot.id
        WHERE snapshot.tenant_id=$1 AND snapshot.mrp_run_id=$2 ORDER BY snapshot.required_at`,
      [context.actor.companyId, successorRunId],
    );
    expect(revised.rows).toEqual([
      {
        required_at: '2026-12-01',
        quantity: '6.000000',
        line_id: secondLine.id,
        schedule_approval_id: revised.rows[0]?.schedule_approval_id,
      },
      {
        required_at: '2026-12-10',
        quantity: '4.000000',
        line_id: lines[0]?.id,
        schedule_approval_id: null,
      },
    ]);
    const approvalId = revised.rows[0]?.schedule_approval_id;
    const approvalRevision = await db.query<{ schedule_approval_id: string }>(
      `SELECT id schedule_approval_id FROM sales_order_line_schedule_approvals
        WHERE tenant_id=$1 AND request_id=$2`,
      [context.actor.companyId, requestId],
    );
    expect(approvalId).toBe(approvalRevision.rows[0]?.schedule_approval_id);
    const sourceAfter = await db.query<{ id: string; required_at: string; quantity: string }>(
      `SELECT id,required_at::text,quantity::text FROM mrp_demand_signals WHERE tenant_id=$1 AND id=$2`,
      [context.actor.companyId, source.id],
    );
    expect(sourceAfter.rows).toEqual([source]);
    const factsAfter = await db.query<{ facts: JsonObject; lineFacts: JsonObject }>(
      `SELECT to_jsonb(order_row) facts,
              coalesce((SELECT jsonb_agg(to_jsonb(line) ORDER BY line.line_number)
                FROM sales_order_lines line WHERE line.tenant_id=order_row.tenant_id
                  AND line.sales_order_id=order_row.id),'[]'::jsonb) lineFacts
         FROM sales_orders order_row WHERE order_row.tenant_id=$1 AND order_row.id=$2`,
      [context.actor.companyId, order.id],
    );
    expect(factsAfter.rows).toEqual(orderFacts ? [orderFacts] : []);
    const originalSnapshotAfter = await db.query<{ row: JsonObject }>(
      `SELECT jsonb_build_object(
         'snapshot',to_jsonb(snapshot),
         'allocations',(SELECT jsonb_agg(to_jsonb(allocation) ORDER BY allocation.sales_order_line_id)
           FROM mrp_demand_snapshot_line_allocations allocation
           WHERE allocation.tenant_id=snapshot.tenant_id AND allocation.demand_snapshot_id=snapshot.id)
       ) row FROM mrp_demand_snapshots snapshot WHERE snapshot.tenant_id=$1 AND snapshot.mrp_run_id=$2`,
      [context.actor.companyId, predecessorId],
    );
    expect(originalSnapshotAfter.rows).toEqual(originalSnapshot.rows);
  });

  it('rejects self approval, foreign lines, out-of-contract dates, commitments and late transaction failures', async () => {
    const { db, context, predecessor, lines } = await createReleasedOrderAndRun();
    const ownLine = lines[1];
    if (!ownLine) throw new Error('Schedule test line missing');
    const repository = new PostgresMrpScheduleChangeRepository(db);
    const baseInput = {
      salesOrderLineId: ownLine.id,
      requestedRequiredAt: '2026-12-01',
      reason: 'Synthetic controlled plan date',
      idempotencyKey: 'schedule-negative-001',
    };
    await expect(
      repository.requestScheduleChange(
        id(predecessor),
        { ...baseInput, salesOrderLineId: randomUUID() },
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      repository.requestScheduleChange(
        id(predecessor),
        baseInput,
        state().otherContext,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      repository.requestScheduleChange(
        id(predecessor),
        { ...baseInput, requestedRequiredAt: '2026-12-11' },
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const request = await repository.requestScheduleChange(
      id(predecessor),
      baseInput,
      context,
      randomUUID(),
    );
    const requestId = id(request);
    await expect(
      repository.approveScheduleChange(
        id(predecessor),
        requestId,
        'schedule-self-approve',
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await db.query(
      `CREATE FUNCTION fail_schedule_link_insert() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'synthetic late schedule-link failure'; END $$`,
    );
    await db.query(
      `CREATE TRIGGER fail_schedule_link_insert BEFORE INSERT ON mrp_run_replans
       FOR EACH ROW EXECUTE FUNCTION fail_schedule_link_insert()`,
    );
    const reviewerContext = {
      ...context,
      actor: { ...context.actor, employeeId: state().reviewerEmployee },
    };
    await expect(
      repository.approveScheduleChange(
        id(predecessor),
        requestId,
        'schedule-rollback-approve',
        reviewerContext,
        randomUUID(),
      ),
    ).rejects.toThrow(/synthetic late schedule-link failure/iu);
    const rolledBack = await db.query<{
      run_status: string;
      approval_count: number;
      successor_count: number;
    }>(
      `SELECT run.status run_status,
              (SELECT count(*)::int FROM sales_order_line_schedule_approvals WHERE tenant_id=$1 AND request_id=$3) approval_count,
              (SELECT count(*)::int FROM mrp_run_replans WHERE tenant_id=$1 AND predecessor_run_id=$2) successor_count
         FROM mrp_runs run WHERE run.tenant_id=$1 AND run.id=$2`,
      [context.actor.companyId, id(predecessor), requestId],
    );
    expect(rolledBack.rows).toEqual([
      { run_status: 'COMPUTED', approval_count: 0, successor_count: 0 },
    ]);
    const stillPending = await db.query<{ status: string }>(
      `SELECT CASE WHEN approval.id IS NULL THEN 'PENDING' ELSE 'APPROVED' END status
         FROM sales_order_line_schedule_requests request
         LEFT JOIN sales_order_line_schedule_approvals approval
           ON approval.tenant_id=request.tenant_id AND approval.request_id=request.id
        WHERE request.tenant_id=$1 AND request.id=$2`,
      [context.actor.companyId, requestId],
    );
    expect(stillPending.rows).toEqual([{ status: 'PENDING' }]);
  });

  it('rejects a line after an MRP proposal has been approved', async () => {
    const { db, context, lines, predecessor } = await createReleasedOrderAndRun();
    const proposal = (
      await db.query<{ id: string }>(
        'SELECT id FROM mrp_proposals WHERE tenant_id=$1 AND mrp_run_id=$2 ORDER BY id LIMIT 1',
        [context.actor.companyId, id(predecessor)],
      )
    ).rows[0];
    if (!proposal) throw new Error('MRP fixture proposal missing');
    await new PostgresMrpRepository(db).transitionProposal(
      proposal.id,
      'APPROVED',
      { reason: 'Commit schedule before requesting a date change', evidence: {} },
      context,
      randomUUID(),
    );
    const repository = new PostgresMrpScheduleChangeRepository(db);
    await expect(
      repository.requestScheduleChange(
        id(predecessor),
        {
          salesOrderLineId: lines[1]?.id ?? randomUUID(),
          requestedRequiredAt: '2026-12-01',
          reason: 'Must not alter an approved batch',
          idempotencyKey: 'schedule-approved-proposal',
        },
        context,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    const status = await db.query<{ run_status: string; proposal_state: string; requests: number }>(
      `SELECT run.status run_status,state.state proposal_state,
              (SELECT count(*)::int FROM sales_order_line_schedule_requests request
                WHERE request.tenant_id=run.tenant_id) requests
         FROM mrp_runs run JOIN mrp_proposal_effective_states state
           ON state.tenant_id=run.tenant_id AND state.proposal_id=$3
        WHERE run.tenant_id=$1 AND run.id=$2`,
      [context.actor.companyId, id(predecessor), proposal.id],
    );
    expect(status.rows).toEqual([
      { run_status: 'COMPUTED', proposal_state: 'APPROVED', requests: 0 },
    ]);
  });

  it('marks unapproved requests superseded after ordinary replan and allows a fresh request', async () => {
    const { db, context, lines, predecessor } = await createReleasedOrderAndRun();
    const line = lines[1];
    if (!line) throw new Error('Schedule test line missing');
    const schedule = new PostgresMrpScheduleChangeRepository(db);
    const priorRunId = id(predecessor);
    await schedule.requestScheduleChange(
      priorRunId,
      {
        salesOrderLineId: line.id,
        requestedRequiredAt: '2026-12-01',
        reason: 'First internal planning proposal',
        idempotencyKey: 'schedule-before-replan',
      },
      context,
      randomUUID(),
    );
    const replan = await new PostgresMrpReplanRepository(db).replan(
      priorRunId,
      { reason: 'Recompute an unapproved batch', idempotencyKey: 'schedule-replan-001' },
      context,
      randomUUID(),
    );
    const successorRunId = id(replan, 'successorRunId');
    const history = await schedule.listScheduleChanges(priorRunId, context, true, true);
    expect((history.items as JsonObject[])[0]).toMatchObject({
      status: 'SUPERSEDED',
      mayApprove: false,
    });
    const nextRequest = await schedule.requestScheduleChange(
      successorRunId,
      {
        salesOrderLineId: line.id,
        requestedRequiredAt: '2026-12-02',
        reason: 'New plan proposal for successor batch',
        idempotencyKey: 'schedule-after-replan',
      },
      context,
      randomUUID(),
    );
    expect(nextRequest).toMatchObject({
      status: 'PENDING',
      predecessorRunId: successorRunId,
      requestedRequiredAt: '2026-12-02',
    });
  });
});
