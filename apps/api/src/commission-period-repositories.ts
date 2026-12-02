import { createHash } from 'node:crypto';
import { DomainError, type Actor, type ScopeAnchor } from '@kingturf/domain';
import type { Database, SqlClient } from '@kingturf/database';
import type { DataScope, JsonObject } from '@kingturf/types';
import { writeAuditOutbox as recordEvidence } from './audit-outbox.ts';

type Db = SqlClient & Pick<Database, 'transaction'>;
type Context = Readonly<{
  actor: Actor;
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
}>;
const json = (value: unknown) => value as JsonObject;
const periodAggregateId = (tenantId: string, period: string) => {
  const bytes = createHash('sha256')
    .update(`${tenantId}:${period}:commission-period`)
    .digest('hex')
    .slice(0, 32)
    .split('');
  bytes[12] = '5';
  bytes[16] = ((Number.parseInt(bytes[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  const hex = bytes.join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

type CommissionSupplementRequestInput = Readonly<{
  salesOrderId: string;
  beneficiaryEmployeeId: string;
  policyVersionId: string;
  attributionPeriod: string;
  postingPeriod: string;
  reason: string;
}>;
type CommissionSupplementApprovalBasis = Readonly<{
  id: string;
  sales_order_id: string;
  beneficiary_employee_id: string;
  policy_version_id: string;
  attribution_period: string;
  posting_period: string;
  request_actor_id: string;
  state: string;
}>;

async function createCommissionSupplementRequest(
  tx: SqlClient,
  input: CommissionSupplementRequestInput,
  key: string,
  context: Context,
  correlationId: string,
): Promise<JsonObject> {
  if (
    ![input.attributionPeriod, input.postingPeriod].every((period) =>
      /^[0-9]{4}-(0[1-9]|1[0-2])$/u.test(period),
    )
  )
    throw new DomainError('invalid_request', 'Commission periods must use YYYY-MM');
  if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP'))
    throw new DomainError('forbidden', 'Commission supplement requires company scope');
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    `${context.actor.companyId}:${key}:commission-supplement`,
  ]);
  const replay = (
    await tx.query<{ item: JsonObject }>(
      `SELECT to_jsonb(a) item FROM commission_supplement_adjustments a
     WHERE a.tenant_id=$1 AND a.idempotency_key=$2`,
      [context.actor.companyId, key],
    )
  ).rows[0]?.item;
  if (replay) return replay;
  if (input.attributionPeriod >= input.postingPeriod)
    throw new DomainError(
      'invalid_request',
      'Supplemental posting period must follow the closed attribution period',
    );
  // Serialize requests for the same source independently of caller idempotency keys.
  // Different keys must not create two active supplemental accruals for one basis.
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    `${context.actor.companyId}:${input.salesOrderId}:${input.beneficiaryEmployeeId}:${input.policyVersionId}:commission-supplement-source`,
  ]);
  const periods = (
    await tx.query<{ period: string; state: string }>(
      `SELECT period,state FROM commission_accounting_periods
     WHERE tenant_id=$1 AND period=ANY($2::text[]) ORDER BY period FOR UPDATE`,
      [context.actor.companyId, [input.attributionPeriod, input.postingPeriod]],
    )
  ).rows;
  const states = new Map(periods.map((item) => [item.period, item.state]));
  if (states.get(input.attributionPeriod) !== 'CLOSED')
    throw new DomainError('conflict', 'Supplement attribution period must be closed');
  if (states.get(input.postingPeriod) !== 'OPEN')
    throw new DomainError('conflict', 'Supplement posting period must be open');
  const basis = (
    await tx.query(
      `SELECT 1 FROM sales_orders o JOIN customers c ON c.id=o.customer_id AND c.tenant_id=o.tenant_id
     JOIN commission_policy_versions p ON p.id=$4 AND p.tenant_id=o.tenant_id AND p.status='PUBLISHED'
     JOIN employees e ON e.id=$3 AND e.company_id=o.tenant_id AND e.active AND e.deleted_at IS NULL
     WHERE o.id=$2 AND o.tenant_id=$1`,
      [
        context.actor.companyId,
        input.salesOrderId,
        input.beneficiaryEmployeeId,
        input.policyVersionId,
      ],
    )
  ).rowCount;
  if (!basis) throw new DomainError('not_found', 'Commission supplement source not found');
  const alreadyAccrued = await tx.query(
    `SELECT 1 FROM commission_cases WHERE tenant_id=$1 AND sales_order_id=$2
     AND beneficiary_employee_id=$3 AND policy_version_id=$4 LIMIT 1`,
    [
      context.actor.companyId,
      input.salesOrderId,
      input.beneficiaryEmployeeId,
      input.policyVersionId,
    ],
  );
  if (alreadyAccrued.rowCount)
    throw new DomainError('conflict', 'Commission source already has an accrual');
  const existingSupplement = await tx.query(
    `SELECT 1 FROM commission_supplement_adjustments
   WHERE tenant_id=$1 AND sales_order_id=$2 AND beneficiary_employee_id=$3 AND policy_version_id=$4
     AND state IN('PENDING','APPROVED','POSTED') LIMIT 1`,
    [
      context.actor.companyId,
      input.salesOrderId,
      input.beneficiaryEmployeeId,
      input.policyVersionId,
    ],
  );
  if (existingSupplement.rowCount)
    throw new DomainError('conflict', 'Commission source already has a supplemental accrual');
  const row = (
    await tx.query<{ id: string }>(
      `INSERT INTO commission_supplement_adjustments(tenant_id,sales_order_id,beneficiary_employee_id,
       policy_version_id,attribution_period,posting_period,reason,request_actor_id,request_correlation_id,idempotency_key)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [
        context.actor.companyId,
        input.salesOrderId,
        input.beneficiaryEmployeeId,
        input.policyVersionId,
        input.attributionPeriod,
        input.postingPeriod,
        input.reason,
        context.actor.employeeId,
        correlationId,
        key,
      ],
    )
  ).rows[0];
  if (!row) throw new Error('Commission supplement request insert returned no row');
  const result = json({ ...input, id: row.id, state: 'PENDING' });
  await recordEvidence(
    tx,
    'commission.supplement-requested',
    'commission-supplement',
    row.id,
    1,
    context.actor,
    correlationId,
    result,
  );
  return result;
}

export class PostgresCommissionPeriodRepository {
  public constructor(protected readonly db: Db) {}

  public async listPeriods(context: Context) {
    if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP')) return [];
    return (
      await this.db.query<{ item: JsonObject }>(
        `SELECT to_jsonb(p)||jsonb_build_object(
          'supplementsPending',(SELECT count(*)::int FROM commission_supplement_adjustments a
          WHERE a.tenant_id=p.tenant_id AND a.posting_period=p.period AND a.state='PENDING'),
          'supplementsPosted',(SELECT count(*)::int FROM commission_supplement_adjustments a
          WHERE a.tenant_id=p.tenant_id AND a.posting_period=p.period AND a.state='POSTED')
        ) item FROM commission_accounting_periods p WHERE p.tenant_id=$1 ORDER BY p.period DESC`,
        [context.actor.companyId],
      )
    ).rows.map(({ item }) => item);
  }

  public async listSupplements(context: Context) {
    if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP')) return [];
    return (
      await this.db.query<{ item: JsonObject }>(
        `SELECT to_jsonb(a)||jsonb_build_object('orderNumber',o.order_number,'beneficiaryName',e.display_name,
         'policyCode',p.code) item
       FROM commission_supplement_adjustments a
       JOIN sales_orders o ON o.id=a.sales_order_id AND o.tenant_id=a.tenant_id
       JOIN employees e ON e.id=a.beneficiary_employee_id AND e.company_id=a.tenant_id
       JOIN commission_policy_versions v ON v.id=a.policy_version_id AND v.tenant_id=a.tenant_id
       JOIN commission_policies p ON p.id=v.policy_id AND p.tenant_id=v.tenant_id
       WHERE a.tenant_id=$1 ORDER BY a.created_at DESC,a.id`,
        [context.actor.companyId],
      )
    ).rows.map(({ item }) => item);
  }

  public openPeriod(period: string, context: Context, correlationId: string) {
    return this.db.transaction(async (tx) => {
      if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/u.test(period))
        throw new DomainError('invalid_request', 'Commission period must use YYYY-MM');
      if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP'))
        throw new DomainError('forbidden', 'Commission period management requires company scope');
      const legacyCases = await tx.query(
        `SELECT 1 FROM commission_cases WHERE tenant_id=$1 AND accounting_period=$2 LIMIT 1`,
        [context.actor.companyId, period],
      );
      if (legacyCases.rowCount)
        throw new DomainError(
          'conflict',
          'Historical commission period requires ledger reconstruction',
        );
      const row = (
        await tx.query<{ state: string; opened_at: Date }>(
          `INSERT INTO commission_accounting_periods(tenant_id,period,opened_by)
         VALUES($1,$2,$3) ON CONFLICT(tenant_id,period) DO NOTHING
         RETURNING state,opened_at`,
          [context.actor.companyId, period, context.actor.employeeId],
        )
      ).rows[0];
      if (!row) {
        const existingQuery = tx.query<{ state: string }>(
          'SELECT state FROM commission_accounting_periods WHERE tenant_id=$1 AND period=$2 FOR UPDATE',
          [context.actor.companyId, period],
        );
        const existing = (await existingQuery).rows[0];
        if (existing?.state !== 'OPEN')
          throw new DomainError('conflict', 'Closed commission periods cannot be reopened');
        return { period, state: 'OPEN' };
      }
      const result = json({ period, state: row.state, openedAt: row.opened_at.toISOString() });
      await recordEvidence(
        tx,
        'commission-period.opened',
        'commission-period',
        periodAggregateId(context.actor.companyId, period),
        1,
        context.actor,
        correlationId,
        result,
      );
      return result;
    });
  }

  public closePeriod(period: string, context: Context, correlationId: string) {
    return this.db.transaction(async (tx) => {
      if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/u.test(period))
        throw new DomainError('invalid_request', 'Commission period must use YYYY-MM');
      if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP'))
        throw new DomainError('forbidden', 'Commission period management requires company scope');
      // Lock the period before checking outstanding adjustments. Supplement creation
      // locks the same period rows, so a request cannot slip between this check and close.
      const openPeriod = await tx.query(
        `SELECT 1 FROM commission_accounting_periods
         WHERE tenant_id=$1 AND period=$2 AND state='OPEN' FOR UPDATE`,
        [context.actor.companyId, period],
      );
      if (!openPeriod.rowCount) throw new DomainError('conflict', 'Commission period is not open');
      const pending = await tx.query(
        `SELECT 1 FROM commission_supplement_adjustments
         WHERE tenant_id=$1 AND posting_period=$2 AND state IN('PENDING','APPROVED') LIMIT 1`,
        [context.actor.companyId, period],
      );
      if (pending.rowCount)
        throw new DomainError(
          'conflict',
          'Resolve supplemental accruals before closing this period',
        );
      const row = (
        await tx.query<{ period: string; opened_by: string }>(
          `UPDATE commission_accounting_periods SET state='CLOSED',closed_at=now(),closed_by=$3
         WHERE tenant_id=$1 AND period=$2 AND state='OPEN' RETURNING period,opened_by`,
          [context.actor.companyId, period, context.actor.employeeId],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'Commission period is not open');
      const result = json({
        period: row.period,
        state: 'CLOSED',
        closedBy: context.actor.employeeId,
      });
      await recordEvidence(
        tx,
        'commission-period.closed',
        'commission-period',
        periodAggregateId(context.actor.companyId, period),
        2,
        context.actor,
        correlationId,
        result,
      );
      return result;
    });
  }

  public requestSupplement(
    input: CommissionSupplementRequestInput,
    key: string,
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction((tx) =>
      createCommissionSupplementRequest(tx, input, key, context, correlationId),
    );
  }

  public approveSupplement(id: string, context: Context, correlationId: string) {
    return this.db.transaction(async (tx) => {
      if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP'))
        throw new DomainError('forbidden', 'Commission supplement approval requires company scope');
      const row = (
        await tx.query<CommissionSupplementApprovalBasis>(
          `SELECT id,sales_order_id,beneficiary_employee_id,policy_version_id,attribution_period,
            posting_period,request_actor_id,state FROM commission_supplement_adjustments
         WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
          [context.actor.companyId, id],
        )
      ).rows[0];
      if (!row) throw new DomainError('not_found', 'Commission supplement not found');
      if (row.request_actor_id === context.actor.employeeId)
        throw new DomainError(
          'forbidden',
          'Commission supplement requires an independent approver',
        );
      if (row.state === 'APPROVED' || row.state === 'POSTED') return row;
      if (row.state !== 'PENDING')
        throw new DomainError('conflict', 'Commission supplement is no longer pending');
      const period = (
        await tx.query<{ state: string }>(
          'SELECT state FROM commission_accounting_periods WHERE tenant_id=$1 AND period=$2 FOR UPDATE',
          [context.actor.companyId, row.posting_period],
        )
      ).rows[0];
      if (period?.state !== 'OPEN')
        throw new DomainError('conflict', 'Supplement posting period is not open');
      const updated = (
        await tx.query<CommissionSupplementApprovalBasis>(
          "UPDATE commission_supplement_adjustments SET state='APPROVED',approved_by=$3,approved_at=now(),approval_correlation_id=$4 WHERE tenant_id=$1 AND id=$2 AND state='PENDING' RETURNING id,sales_order_id,beneficiary_employee_id,policy_version_id,attribution_period,posting_period,request_actor_id,state",
          [context.actor.companyId, id, context.actor.employeeId, correlationId],
        )
      ).rows[0];
      if (!updated) throw new DomainError('conflict', 'Commission supplement is no longer pending');
      await recordEvidence(
        tx,
        'commission.supplement-approved',
        'commission-supplement',
        id,
        2,
        context.actor,
        correlationId,
        updated,
      );
      return updated;
    });
  }
}
