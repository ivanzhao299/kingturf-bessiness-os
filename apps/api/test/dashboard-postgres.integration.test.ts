import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { JsonObject } from '@kingturf/types';
import { PostgresDashboardRepository } from '../src/dashboard-repositories.js';
import { PostgresCommissionRepository } from '../src/commission-repositories.js';
import { PostgresRiskRepository } from '../src/risk-repositories.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';

const record = (value: JsonObject[string] | undefined): JsonObject => {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Expected dashboard object');
  return value as JsonObject;
};
const requiredId = (value: JsonObject): string => {
  if (typeof value.id !== 'string') throw new Error('Expected dashboard fixture id');
  return value.id;
};
const values = (result: JsonObject) =>
  Object.fromEntries(
    Object.entries(record(result.metrics)).map(([key, metric]) => [key, record(metric).value]),
  );
const allZero = {
  weightedForecast: 0,
  bookedRevenue: 0,
  grossMargin: 0,
  cashCollected: 0,
  invoiceOutstanding: 0,
  unappliedCredit: 0,
  openReceivable: 0,
  overdueReceivable: 0,
  releasedOrders: 0,
  activeRisks: 0,
  criticalRisks: 0,
  commissionAccrued: 0,
  commissionPaid: 0,
  commissionClawedBack: 0,
};
const expected = {
  weightedForecast: 570000,
  bookedRevenue: 950000,
  grossMargin: 250000,
  cashCollected: 100000,
  invoiceOutstanding: 850000,
  unappliedCredit: 0,
  openReceivable: 850000,
  overdueReceivable: 850000,
  releasedOrders: 1,
  activeRisks: 1,
  criticalRisks: 0,
  commissionAccrued: 28500,
  commissionPaid: 0,
  commissionClawedBack: 0,
};
const input = { from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', currency: 'CNY' };

describe('dashboard repository real PostgreSQL contracts', () => {
  let fixture: Awaited<ReturnType<typeof ownedCommercialGraph>> | undefined;
  let repository: PostgresDashboardRepository;
  const state = () => {
    if (!fixture) throw new Error('Owned commercial fixture not initialized');
    return fixture;
  };
  const writes = async () =>
    (
      await state().db.query(
        'SELECT (SELECT count(*)::integer FROM audit_events) audit,(SELECT count(*)::integer FROM domain_event_outbox) outbox,(SELECT count(*)::integer FROM risk_task_events) risk_events,(SELECT count(*)::integer FROM commission_ledger_entries) commission_entries',
      )
    ).rows[0];
  beforeEach(async () => {
    fixture = await ownedCommercialGraph();
    repository = new PostgresDashboardRepository(fixture.db);
  }, 30_000);
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it('aggregates ten fixed metrics and source-bound drilldowns from the real commercial graph', async () => {
    const { context, db, graph } = state();
    const result = await repository.get(input, context);
    expect(values(result)).toEqual(expected);
    expect(result).toMatchObject({
      filters: { currency: 'CNY' },
      metrics: {
        bookedRevenue: {
          value: 950000,
          unit: 'CNY',
          source: 'sales_orders',
          basis: 'orders created in period',
        },
        grossMargin: {
          value: 250000,
          source: 'quote_revisions',
          basis: 'period order pinned quote margin (estimate)',
        },
        cashCollected: {
          value: 100000,
          source: 'allocation_entries',
          basis: 'allocation posting date',
        },
        openReceivable: {
          value: 850000,
          source: 'ar_open_item_balances',
          basis: 'current invoice balance minus unapplied credit',
        },
        releasedOrders: { value: 1, unit: 'orders' },
        activeRisks: { value: 1, unit: 'cases' },
      },
      drilldowns: {
        orders: [
          {
            id: graph.orderId,
            orderNumber: 'AUTH-ORDER',
            total: 950000,
            status: 'RELEASED',
          },
        ],
        overdue: [{ documentNumber: 'SENSITIVE-AR', remaining: 850000 }],
        risks: [{ salesOrderId: graph.orderId, severity: 'HIGH', score: 60, state: 'OPEN' }],
      },
    });
    expect(typeof result.refreshedAt).toBe('string');
    if (typeof result.refreshedAt !== 'string') throw new Error('Refresh timestamp missing');
    expect(Number.isFinite(Date.parse(result.refreshedAt))).toBe(true);
    expect(
      (await db.query('SELECT status FROM sales_orders WHERE id=$1', [graph.orderId])).rows,
    ).toEqual([{ status: 'RELEASED' }]);
  });

  it('applies real owner and tenant scope across every metric and drilldown', async () => {
    const { context, otherContext, reviewerEmployee } = state();
    for (const scopes of [['SELF'], ['COMPANY'], ['GROUP']] as const)
      expect(values(await repository.get(input, { ...context, scopes }))).toEqual(expected);
    for (const actor of [
      { ...context, scopes: [] },
      {
        ...context,
        actor: { ...context.actor, employeeId: reviewerEmployee },
        scopes: ['SELF'] as const,
      },
      { ...otherContext, scopes: ['GROUP'] as const },
    ]) {
      const result = await repository.get(input, actor);
      expect(values(result)).toEqual(allZero);
      expect(result.drilldowns).toEqual({ orders: [], overdue: [], risks: [] });
    }
  });

  it('intersects each source grant with the dashboard grant', async () => {
    const { context } = state();
    const result = await repository.get(input, {
      ...context,
      sources: {
        'sales-order:read': { scopes: [], anchors: [] },
        'ar:read': { scopes: ['COMPANY'], anchors: [] },
      },
    });
    expect(values(result)).toMatchObject({
      bookedRevenue: 0,
      releasedOrders: 0,
      invoiceOutstanding: 850000,
      unappliedCredit: 0,
      openReceivable: 850000,
      overdueReceivable: 850000,
    });
    expect(result.drilldowns).toMatchObject({ orders: [], overdue: [{ remaining: 850000 }] });
  });

  it('keeps current balances and risks separate from selected period activity', async () => {
    const { context } = state();
    // Risk has no currency predicate in the current query; financial metrics do.
    const usd = await repository.get({ ...input, currency: 'USD' }, context);
    expect(values(usd)).toEqual({ ...allZero, activeRisks: 1 });
    expect(usd).toMatchObject({
      drilldowns: { orders: [], overdue: [], risks: [{ severity: 'HIGH', score: 60 }] },
    });
    // AR and risks are as-of `to`; they do not share the period's `from` filter.
    const future = await repository.get({ ...input, from: '2099-01-01T00:00:00Z' }, context);
    expect(values(future)).toEqual({
      ...allZero,
      invoiceOutstanding: 850000,
      openReceivable: 850000,
      overdueReceivable: 850000,
      activeRisks: 1,
    });
    expect(future).toMatchObject({
      drilldowns: { orders: [], overdue: [{ remaining: 850000 }], risks: [{ severity: 'HIGH' }] },
    });
    expect(values(await repository.get({ ...input, to: '2001-01-01T00:00:00Z' }, context))).toEqual(
      {
        ...allZero,
        invoiceOutstanding: 850000,
        openReceivable: 850000,
        overdueReceivable: 850000,
        activeRisks: 1,
      },
    );
  });

  it('uses inclusive starts, exclusive ends and allocation posting rather than bank receipt dates', async () => {
    const { context, db, graph } = state();
    const order = (
      await db.query<{ created_at: string }>(
        'SELECT created_at::text FROM sales_orders WHERE id=$1',
        [graph.orderId],
      )
    ).rows[0];
    const allocation = (
      await db.query<{ created_at: string; received_at: string }>(
        'SELECT a.created_at::text,p.received_at::text FROM allocation_entries a JOIN bank_payments p ON p.id=a.bank_payment_id AND p.tenant_id=a.tenant_id',
      )
    ).rows[0];
    if (!order || !allocation) throw new Error('Boundary fixture evidence missing');
    expect(
      values(await repository.get({ ...input, from: order.created_at }, context)),
    ).toMatchObject({ bookedRevenue: 950000, releasedOrders: 1 });
    expect(values(await repository.get({ ...input, to: order.created_at }, context))).toMatchObject(
      { bookedRevenue: 0, releasedOrders: 0 },
    );
    expect(
      values(await repository.get({ ...input, from: allocation.created_at }, context)),
    ).toMatchObject({ cashCollected: 100000 });
    expect(
      values(
        await repository.get(
          { ...input, from: allocation.received_at, to: allocation.created_at },
          context,
        ),
      ),
    ).toMatchObject({ cashCollected: 0 });
  });

  it('does not count cash allocated to an unapplied credit note', async () => {
    const { context, db, graph } = state();
    const qtc = new (await import('../src/qtc-repositories.js')).PostgresQuoteToCashRepository(db);
    const correlationId = randomUUID();
    const credit = await qtc.postAr(
      {
        customerId: graph.customerId,
        salesOrderId: null,
        documentNumber: `CN-DASH-${randomUUID()}`,
        documentType: 'CREDIT_NOTE',
        currency: 'CNY',
        amount: '30.000000',
        dueAt: '2026-01-01T00:00:00.000Z',
      },
      randomUUID(),
      context,
      correlationId,
    );
    const payment = await qtc.intakePayment(
      {
        customerId: graph.customerId,
        currency: 'CNY',
        amount: '30.000000',
        receivedAt: '2026-01-02T00:00:00.000Z',
        bankReference: `BANK-DASH-${randomUUID()}`,
        rawPayload: { source: 'DASHBOARD_CREDIT_ALLOCATION_TEST' },
      },
      randomUUID(),
      context,
      correlationId,
    );
    await db.query(
      `INSERT INTO allocation_entries(tenant_id,reconciliation_run_id,bank_payment_id,ar_open_item_id,currency,amount,allocation_order,canonical_hash,actor_id,correlation_id,idempotency_key)
       VALUES($1,NULL,$2,$3,'CNY',30.000000,1,repeat('a',64),$4,$5,$6)`,
      [
        context.actor.companyId,
        payment.id,
        credit.id,
        context.actor.employeeId,
        correlationId,
        randomUUID(),
      ],
    );
    expect(values(await repository.get(input, context))).toMatchObject({ cashCollected: 100000 });
  });

  it('projects latest task closure and pinned accrual without performing new writes', async () => {
    const { context, db } = state();
    const task = (await db.query<{ id: string }>('SELECT id FROM risk_tasks')).rows[0];
    const commission = (await db.query<{ id: string }>('SELECT id FROM commission_cases')).rows[0];
    if (!task || !commission) throw new Error('Fixture task or commission missing');
    await new PostgresRiskRepository(db).transitionTask(
      task.id,
      { state: 'CLOSED', reason: 'Synthetic resolution', evidence: { resolved: true } },
      randomUUID(),
      context,
      randomUUID(),
    );
    await new PostgresCommissionRepository(db).transition(
      commission.id,
      { state: 'CANCELLED', reason: 'Synthetic cancellation', externalReference: null },
      randomUUID(),
      context,
      randomUUID(),
    );
    const before = await writes();
    const result = await repository.get(input, context);
    expect(values(result)).toEqual({ ...expected, activeRisks: 0, commissionAccrued: 0 });
    expect(result).toMatchObject({ drilldowns: { risks: [] } });
    expect(await writes()).toEqual(before);
  });

  it('reports commission accrual by attribution month and payment/clawback by ledger event date', async () => {
    const { context, db, graph } = state();
    const commissions = new PostgresCommissionRepository(db);
    const policy = await commissions.createPolicy(
      {
        code: 'DASH-COMMISSION-EVENTS',
        name: 'Dashboard event period test',
        applicability: { currency: 'CNY', channel: 'DIRECT' },
        baseRateBasisPoints: 300,
        minimumMarginBasisPoints: 2000,
        releaseCollectionBasisPoints: 0,
        effectiveAt: '2026-01-01T00:00:00Z',
        rules: [],
        publish: true,
      },
      context,
      randomUUID(),
    );
    const accrued = await commissions.accrue(
      {
        salesOrderId: graph.orderId,
        beneficiaryEmployeeId: context.actor.employeeId,
        policyVersionId: requiredId(policy),
        accountingPeriod: '2026-08',
      },
      randomUUID(),
      context,
      randomUUID(),
    );
    const caseId = requiredId(accrued);
    await commissions.transition(
      caseId,
      { state: 'PAID', reason: 'dashboard event test payment', externalReference: 'SYNTHETIC-PAY' },
      randomUUID(),
      context,
      randomUUID(),
    );
    await commissions.transition(
      caseId,
      {
        state: 'CLAWED_BACK',
        reason: 'dashboard event test clawback',
        externalReference: 'SYNTHETIC-CLAWBACK',
      },
      randomUUID(),
      context,
      randomUUID(),
    );

    const monthResult = await repository.get(
      { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z', currency: 'CNY' },
      context,
    );
    expect(record(record(monthResult.metrics).commissionAccrued)).toMatchObject({ value: 57000 });
    expect(record(record(monthResult.metrics).commissionPaid)).toMatchObject({ value: 0 });
    const today = (
      await db.query<{ from_at: string; to_at: string }>(
        `SELECT to_char(date_trunc('day',now() AT TIME ZONE 'UTC'),'YYYY-MM-DD"T"HH24:MI:SS"Z"') from_at,
         to_char(date_trunc('day',now() AT TIME ZONE 'UTC')+interval '1 day','YYYY-MM-DD"T"HH24:MI:SS"Z"') to_at`,
      )
    ).rows[0];
    if (!today) throw new Error('Current UTC interval missing');
    const events = await repository.get(
      {
        from: new Date(today.from_at).toISOString(),
        to: new Date(today.to_at).toISOString(),
        currency: 'CNY',
      },
      context,
    );
    expect(record(record(events.metrics).commissionAccrued)).toMatchObject({ value: 0 });
    expect(record(record(events.metrics).commissionPaid)).toMatchObject({ value: 28500 });
    expect(record(record(events.metrics).commissionClawedBack)).toMatchObject({ value: 28500 });
  });

  it('keeps a January supplement attributed to January, a February payment and a March clawback on separate reports', async () => {
    const { context, db, graph, reviewerEmployee } = state();
    const reviewer = { ...context, actor: { ...context.actor, employeeId: reviewerEmployee } };
    const commissions = new PostgresCommissionRepository(db);
    await commissions.openPeriod('2027-01', reviewer, randomUUID());
    await commissions.closePeriod('2027-01', reviewer, randomUUID());
    await commissions.openPeriod('2027-02', reviewer, randomUUID());
    const policy = await commissions.createPolicy(
      {
        code: 'DASH-COMMISSION-CROSS-YEAR',
        name: 'Cross-year supplement',
        applicability: { currency: 'CNY', channel: 'DIRECT' },
        baseRateBasisPoints: 300,
        minimumMarginBasisPoints: 2000,
        releaseCollectionBasisPoints: 0,
        effectiveAt: '2026-01-01T00:00:00Z',
        rules: [],
        publish: true,
      },
      context,
      randomUUID(),
    );
    const source = {
      salesOrderId: graph.orderId,
      beneficiaryEmployeeId: context.actor.employeeId,
      policyVersionId: requiredId(policy),
    };
    const accrual = { ...source, accountingPeriod: '2027-01' };
    await expect(
      commissions.accrue(accrual, randomUUID(), context, randomUUID()),
    ).rejects.toMatchObject({ code: 'conflict' });
    const supplement = await commissions.requestSupplement(
      {
        ...source,
        attributionPeriod: '2027-01',
        postingPeriod: '2027-02',
        reason: '发现上月漏计',
      },
      randomUUID(),
      context,
      randomUUID(),
    );
    const supplementId = requiredId(supplement);
    await commissions.approveSupplement(supplementId, reviewer, randomUUID());
    const accrued = await commissions.accrue(
      { ...accrual, supplementAdjustmentId: supplementId },
      randomUUID(),
      reviewer,
      randomUUID(),
    );
    const caseId = requiredId(accrued);
    expect(accrued).toMatchObject({ accountingPeriod: '2027-01', postingPeriod: '2027-02' });

    // Set the event clock only in the disposable schema. The real repository writes each
    // immutable ledger event using the table default, with no backdating input on the command.
    await db.query(
      "ALTER TABLE commission_ledger_entries ALTER COLUMN occurred_at SET DEFAULT TIMESTAMPTZ '2027-02-28 23:59:59+00'",
    );
    await commissions.transition(
      caseId,
      { state: 'PAID', reason: 'February synthetic payment', externalReference: 'FEB-PAYMENT' },
      randomUUID(),
      reviewer,
      randomUUID(),
    );
    await db.query(
      "ALTER TABLE commission_ledger_entries ALTER COLUMN occurred_at SET DEFAULT TIMESTAMPTZ '2027-03-01 00:00:00+00'",
    );
    await commissions.transition(
      caseId,
      {
        state: 'CLAWED_BACK',
        reason: 'March synthetic recovery',
        externalReference: 'MAR-CLAWBACK',
      },
      randomUUID(),
      reviewer,
      randomUUID(),
    );
    const month = async (from: string, to: string) =>
      values(await repository.get({ from, to, currency: 'CNY' }, context));
    expect(await month('2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z')).toMatchObject({
      commissionAccrued: 28500,
      commissionPaid: 0,
      commissionClawedBack: 0,
    });
    expect(await month('2027-02-01T00:00:00Z', '2027-03-01T00:00:00Z')).toMatchObject({
      commissionAccrued: 0,
      commissionPaid: 28500,
      commissionClawedBack: 0,
    });
    expect(await month('2027-03-01T00:00:00Z', '2027-04-01T00:00:00Z')).toMatchObject({
      commissionAccrued: 0,
      commissionPaid: 0,
      commissionClawedBack: 28500,
    });
    expect(
      await db.query(
        `SELECT state,external_reference FROM commission_ledger_entries
         WHERE tenant_id=$1 AND commission_case_id=$2 AND state IN('PAID','CLAWED_BACK') ORDER BY sequence`,
        [context.actor.companyId, caseId],
      ),
    ).toMatchObject({
      rows: [
        { state: 'PAID', external_reference: 'FEB-PAYMENT' },
        { state: 'CLAWED_BACK', external_reference: 'MAR-CLAWBACK' },
      ],
    });
  });

  it('SEC008: filters every aggregate and drilldown through valid explicit organization anchors', async () => {
    const { context, otherContext, db, teamId } = state();
    const anchored = {
      ...context,
      scopes: ['TEAM'] as const,
      anchors: [{ scope: 'TEAM' as const, organizationId: teamId }],
    };
    const before = await writes();
    expect(values(await repository.get(input, anchored))).toEqual(expected);
    expect(values(await repository.get(input, { ...anchored, scopes: ['SELF', 'TEAM'] }))).toEqual(
      expected,
    );
    expect(
      values(await repository.get(input, { ...anchored, scopes: ['COMPANY', 'TEAM'] })),
    ).toEqual(expected);
    await db.query('UPDATE organizations SET active=false WHERE id=$1', [teamId]);
    const denied = await repository.get(input, anchored);
    expect(values(denied)).toEqual(allZero);
    expect(denied.drilldowns).toEqual({ orders: [], overdue: [], risks: [] });
    expect(
      values(await repository.get(input, { ...anchored, scopes: ['COMPANY', 'TEAM'] })),
    ).toEqual(expected);
    expect(
      values(
        await repository.get(input, {
          ...otherContext,
          scopes: ['TEAM'],
          anchors: anchored.anchors,
        }),
      ),
    ).toEqual(allZero);
    expect(await writes()).toEqual(before);
  });
});
