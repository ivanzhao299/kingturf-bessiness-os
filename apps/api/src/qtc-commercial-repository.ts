/* eslint-disable @typescript-eslint/no-non-null-assertion -- INSERT/aggregate RETURNING rows are transaction invariants. */
import { DomainError } from '@kingturf/domain';
import type { SqlClient } from '@kingturf/database';
import type { JsonObject } from '@kingturf/types';
import { writeAuditOutbox as evidence } from './audit-outbox.ts';
import { PostgresPaymentReadRepository } from './payment-read-repositories.ts';
import { createOrderRecord } from './qtc-order-write.ts';
import { requireSnapshotBeyondIssue } from './field-quote-pilot.ts';
import {
  command,
  qtcHash as hash,
  qtcJson as json,
  requireCustomer,
  type QtcContext,
  type QtcDb,
} from './qtc-write-support.ts';

type Context = QtcContext;

type QuotePins = Readonly<{ quoteRevisionId: string; quoteSnapshotId: string }>;

async function authorizeDownstreamQuote(
  tx: SqlClient,
  input: QuotePins & Readonly<{ customerId: string }>,
  context: Context,
): Promise<void> {
  await requireCustomer(tx, input.customerId, context);
  await requireSnapshotBeyondIssue(
    tx,
    context.actor.companyId,
    input.quoteRevisionId,
    input.quoteSnapshotId,
  );
}

async function setCreditLimitWork(
  tx: SqlClient,
  input: Parameters<PostgresQtcCommercialRepository['setCreditLimit']>[0],
  key: string,
  context: Context,
  correlationId: string,
): Promise<JsonObject> {
  const row = (
    await tx.query<{ id: string }>(
      'INSERT INTO credit_limits(tenant_id,customer_id,currency,amount,effective_at,expires_at,actor_id,canonical_input,canonical_hash,correlation_id,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id',
      [
        context.actor.companyId,
        input.customerId,
        input.currency,
        input.amount,
        input.effectiveAt,
        input.expiresAt,
        context.actor.employeeId,
        input,
        hash(input),
        correlationId,
        key,
      ],
    )
  ).rows[0]!;
  const result = json({ id: row.id, ...input });
  await evidence(
    tx,
    'credit-limit.set',
    'credit-limit',
    row.id,
    1,
    context.actor,
    correlationId,
    result,
  );
  return result;
}

async function evaluateCreditWork(
  tx: SqlClient,
  input: Parameters<PostgresQtcCommercialRepository['evaluateCredit']>[0],
  key: string,
  context: Context,
  correlationId: string,
): Promise<JsonObject> {
  // Serialize credit evaluation with ledger postings for this customer.
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    `${context.actor.companyId}:${input.customerId}:credit-ledger`,
  ]);
  const base = (
    await tx.query<{ total: string; currency: string; limit_amount: string }>(
      `SELECT qr.total,qr.currency,cl.amount AS limit_amount FROM quote_revisions qr JOIN quotes q ON q.id=qr.quote_id AND q.tenant_id=qr.tenant_id JOIN opportunities o ON o.id=q.opportunity_id AND o.tenant_id=q.tenant_id JOIN quote_issued_snapshots qs ON qs.id=$3 AND qs.tenant_id=qr.tenant_id AND qs.quote_revision_id=qr.id JOIN credit_limits cl ON cl.id=$4 AND cl.tenant_id=qr.tenant_id AND cl.customer_id=$1 AND cl.currency=qr.currency AND cl.effective_at<=now() AND cl.expires_at>now() WHERE qr.id=$2 AND qr.tenant_id=$5 AND o.customer_id=$1 AND qr.status='ISSUED' AND qr.valid_until>now() AND $6::timestamptz<=qr.valid_until AND $6::timestamptz<=cl.expires_at`,
      [
        input.customerId,
        input.quoteRevisionId,
        input.quoteSnapshotId,
        input.creditLimitId,
        context.actor.companyId,
        input.validUntil,
      ],
    )
  ).rows[0];
  if (!base)
    throw new DomainError(
      'conflict',
      'Quote, customer, snapshot, currency, or credit limit is invalid',
    );
  const amounts = (
    await tx.query<{
      receivable: string;
      orders: string;
      payments: string;
      exposure: string;
    }>(
      `SELECT greatest(0,coalesce((SELECT sum(CASE WHEN d.document_type='INVOICE' THEN b.remaining_amount ELSE -b.remaining_amount END) FROM ar_open_item_balances b JOIN ar_documents d ON d.id=b.ar_document_id AND d.tenant_id=b.tenant_id WHERE b.tenant_id=$1 AND b.customer_id=$2 AND b.currency=$3),0))::numeric(24,6) receivable,coalesce((SELECT sum(o.total-coalesce((SELECT sum(d.amount) FROM ar_documents d WHERE d.tenant_id=o.tenant_id AND d.sales_order_id=o.id AND d.document_type='INVOICE'),0)) FROM sales_orders o WHERE o.tenant_id=$1 AND o.customer_id=$2 AND o.currency=$3 AND o.status='RELEASED'),0)::numeric(24,6) orders,coalesce((SELECT sum(b.remaining_amount) FROM bank_payment_balances b WHERE b.tenant_id=$1 AND b.customer_id=$2 AND b.currency=$3),0)::numeric(24,6) payments`,
      [context.actor.companyId, input.customerId, base.currency],
    )
  ).rows[0]!;
  const exposure = (
    await tx.query<{ v: string }>(
      'SELECT greatest(0,$1::numeric+$2::numeric-$3::numeric)::numeric(24,6) v',
      [amounts.receivable, amounts.orders, amounts.payments],
    )
  ).rows[0]!.v;
  const snapshotInput = {
    customerId: input.customerId,
    currency: base.currency,
    receivableAmount: amounts.receivable,
    uninvoicedOrderAmount: amounts.orders,
    unappliedPaymentAmount: amounts.payments,
  };
  const snapshot = (
    await tx.query<{ id: string }>(
      'INSERT INTO credit_exposure_snapshots(tenant_id,customer_id,currency,receivable_amount,uninvoiced_order_amount,unapplied_payment_amount,exposure_amount,canonical_input,calculation_trace,canonical_hash,actor_id,correlation_id,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10,$11,$12) RETURNING id',
      [
        context.actor.companyId,
        input.customerId,
        base.currency,
        amounts.receivable,
        amounts.orders,
        amounts.payments,
        exposure,
        snapshotInput,
        hash(snapshotInput),
        context.actor.employeeId,
        correlationId,
        `${key}:exposure`,
      ],
    )
  ).rows[0]!;
  const eligible = (
    await tx.query<{ ok: boolean }>('SELECT $1::numeric+$2::numeric<=$3::numeric ok', [
      exposure,
      base.total,
      base.limit_amount,
    ])
  ).rows[0]!.ok;
  const version = (
    await tx.query<{ v: number }>(
      'SELECT coalesce(max(version),0)+1 v FROM credit_decisions WHERE tenant_id=$1 AND customer_id=$2 AND quote_revision_id=$3',
      [context.actor.companyId, input.customerId, input.quoteRevisionId],
    )
  ).rows[0]!.v;
  const decisionInput = {
    ...input,
    requestedAmount: base.total,
    exposureSnapshotId: snapshot.id,
    exposureAmount: exposure,
    creditLimit: base.limit_amount,
  };
  const decision = (
    await tx.query<{ id: string }>(
      "INSERT INTO credit_decisions(tenant_id,customer_id,quote_revision_id,quote_snapshot_id,exposure_snapshot_id,credit_limit_id,version,status,requested_amount,currency,approval_required,valid_until,canonical_input,calculation_trace,canonical_hash,actor_id,correlation_id,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,'PENDING_APPROVAL',$8,$9,true,$10,$11,$11,$12,$13,$14,$15) RETURNING id",
      [
        context.actor.companyId,
        input.customerId,
        input.quoteRevisionId,
        input.quoteSnapshotId,
        snapshot.id,
        input.creditLimitId,
        version,
        base.total,
        base.currency,
        input.validUntil,
        decisionInput,
        hash(decisionInput),
        context.actor.employeeId,
        correlationId,
        key,
      ],
    )
  ).rows[0]!;
  const result = json({
    id: decision.id,
    version,
    effectiveStatus: 'PENDING_APPROVAL',
    eligible,
    exposureSnapshotId: snapshot.id,
    exposureAmount: exposure,
    requestedAmount: base.total,
    creditLimit: base.limit_amount,
    currency: base.currency,
  });
  await evidence(
    tx,
    'credit.evaluated',
    'credit-decision',
    decision.id,
    version,
    context.actor,
    correlationId,
    result,
  );
  return result;
}

async function approveCreditWork(
  tx: SqlClient,
  id: string,
  decision: 'APPROVED' | 'REJECTED',
  reason: string,
  key: string,
  context: Context,
  correlationId: string,
): Promise<JsonObject> {
  const row = (
    await tx.query<{ customer_id: string; version: number }>(
      'SELECT customer_id,version FROM credit_decisions WHERE id=$1 AND tenant_id=$2 FOR SHARE',
      [id, context.actor.companyId],
    )
  ).rows[0];
  if (!row) throw new DomainError('not_found', 'Credit decision not found');
  await requireCustomer(tx, row.customer_id, context);
  await tx.query(
    'INSERT INTO credit_approvals(tenant_id,credit_decision_id,decision,reason,actor_id,correlation_id,idempotency_key,canonical_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
    [
      context.actor.companyId,
      id,
      decision,
      reason,
      context.actor.employeeId,
      correlationId,
      key,
      hash({ id, decision, reason }),
    ],
  );
  const result = json({ id, effectiveStatus: decision });
  await evidence(
    tx,
    'credit.decided',
    'credit-decision',
    id,
    row.version,
    context.actor,
    correlationId,
    result,
  );
  return result;
}

async function createContractWork(
  tx: SqlClient,
  input: Parameters<PostgresQtcCommercialRepository['createContract']>[0],
  key: string,
  context: Context,
  correlationId: string,
): Promise<JsonObject> {
  const valid = await tx.query<{ total: string; currency: string }>(
    "SELECT qr.total,qr.currency FROM quote_revisions qr JOIN quotes q ON q.id=qr.quote_id AND q.tenant_id=qr.tenant_id JOIN opportunities o ON o.id=q.opportunity_id AND o.tenant_id=q.tenant_id JOIN quote_issued_snapshots s ON s.quote_revision_id=qr.id AND s.id=$2 AND s.tenant_id=qr.tenant_id WHERE qr.id=$1 AND qr.tenant_id=$3 AND qr.status='ISSUED' AND o.id=$4 AND o.customer_id=$5",
    [
      input.quoteRevisionId,
      input.quoteSnapshotId,
      context.actor.companyId,
      input.opportunityId,
      input.customerId,
    ],
  );
  if (!valid.rowCount)
    throw new DomainError('conflict', 'Contract pins do not belong to customer opportunity');
  const contract = (
    await tx.query<{ id: string }>(
      'INSERT INTO contracts(tenant_id,customer_id,opportunity_id,contract_number,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [
        context.actor.companyId,
        input.customerId,
        input.opportunityId,
        input.contractNumber,
        context.actor.employeeId,
      ],
    )
  ).rows[0]!;
  const revision = (
    await tx.query<{ id: string }>(
      'INSERT INTO contract_revisions(tenant_id,contract_id,revision,quote_revision_id,quote_snapshot_id,content,content_hash,actor_id,correlation_id,idempotency_key) VALUES($1,$2,1,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
      [
        context.actor.companyId,
        contract.id,
        input.quoteRevisionId,
        input.quoteSnapshotId,
        input.content,
        hash(input.content),
        context.actor.employeeId,
        correlationId,
        key,
      ],
    )
  ).rows[0]!;
  if (!input.paymentPlanStages.length)
    throw new DomainError('invalid_request', 'New contracts require a payment plan');
  let paymentPlanVersionId: string;
  {
    if (!input.paymentPlanStages.length)
      throw new DomainError('invalid_request', 'Payment plan requires at least one stage');
    const quote = valid.rows[0]!;
    const plan = (
      await tx.query<{ id: string }>(
        'INSERT INTO contract_payment_plan_versions(tenant_id,contract_revision_id,version,quote_snapshot_id,currency,signed_total,created_by) VALUES($1,$2,1,$3,$4,$5,$6) RETURNING id',
        [
          context.actor.companyId,
          revision.id,
          input.quoteSnapshotId,
          quote.currency,
          quote.total,
          context.actor.employeeId,
        ],
      )
    ).rows[0]!;
    paymentPlanVersionId = plan.id;
    for (const [index, stage] of input.paymentPlanStages.entries()) {
      await tx.query(
        `INSERT INTO contract_payment_plan_stages(tenant_id,plan_version_id,stage_number,stage_code,currency,due_event,due_at,cumulative_kind,cumulative_ratio,cumulative_fixed_amount,cumulative_due_amount)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
           CASE WHEN $8='RATIO' THEN ceil(p.signed_total*$9::numeric*1000000)/1000000 ELSE $10::numeric END
         FROM contract_payment_plan_versions p WHERE p.id=$2 AND p.tenant_id=$1`,
        [
          context.actor.companyId,
          plan.id,
          index + 1,
          stage.stageCode,
          quote.currency,
          stage.dueEvent,
          stage.dueAt,
          stage.cumulativeKind,
          stage.cumulativeRatio,
          stage.cumulativeFixedAmount,
        ],
      );
    }
  }
  const result = json({
    id: revision.id,
    contractId: contract.id,
    revision: 1,
    status: 'DRAFT',
    contentHash: hash(input.content),
    paymentPlanVersionId,
  });
  await evidence(
    tx,
    'contract.revised',
    'contract',
    contract.id,
    1,
    context.actor,
    correlationId,
    result,
  );
  return result;
}

async function addContractPaymentPlanWork(
  tx: SqlClient,
  id: string,
  stages: Parameters<PostgresQtcCommercialRepository['addContractPaymentPlan']>[1],
  context: Context,
  correlationId: string,
): Promise<JsonObject> {
  if (!stages.length) throw new DomainError('invalid_request', 'Payment plan requires stages');
  const revision = (
    await tx.query<{
      contract_id: string;
      revision: number;
      customer_id: string;
      quote_snapshot_id: string;
      signed_total: string;
      currency: string;
      next_version: number;
    }>(
      `SELECT r.contract_id,r.revision,c.customer_id,r.quote_snapshot_id,qr.total::text signed_total,
qr.currency::text currency,
(SELECT coalesce(max(p.version),0)+1 FROM contract_payment_plan_versions p
 WHERE p.tenant_id=r.tenant_id AND p.contract_revision_id=r.id) next_version
FROM contract_revisions r JOIN contracts c ON c.id=r.contract_id AND c.tenant_id=r.tenant_id
JOIN quote_revisions qr ON qr.id=r.quote_revision_id AND qr.tenant_id=r.tenant_id
WHERE r.id=$1 AND r.tenant_id=$2 AND r.status='DRAFT'
AND NOT EXISTS(SELECT 1 FROM contract_signature_evidence s
          WHERE s.tenant_id=r.tenant_id AND s.contract_revision_id=r.id)
FOR UPDATE OF r`,
      [id, context.actor.companyId],
    )
  ).rows[0];
  if (!revision)
    throw new DomainError('conflict', 'Only unsigned draft contracts can receive a plan');
  const existing = await tx.query(
    'SELECT 1 FROM contract_payment_plan_versions WHERE tenant_id=$1 AND contract_revision_id=$2',
    [context.actor.companyId, id],
  );
  if (existing.rowCount) throw new DomainError('conflict', 'Contract already has a payment plan');
  await requireCustomer(tx, revision.customer_id, context);
  const plan = (
    await tx.query<{ id: string }>(
      `INSERT INTO contract_payment_plan_versions(tenant_id,contract_revision_id,version,quote_snapshot_id,currency,signed_total,created_by)
     VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [
        context.actor.companyId,
        id,
        revision.next_version,
        revision.quote_snapshot_id,
        revision.currency,
        revision.signed_total,
        context.actor.employeeId,
      ],
    )
  ).rows[0]!;
  for (const [index, stage] of stages.entries()) {
    await tx.query(
      `INSERT INTO contract_payment_plan_stages(tenant_id,plan_version_id,stage_number,stage_code,currency,due_event,due_at,cumulative_kind,cumulative_ratio,cumulative_fixed_amount,cumulative_due_amount)
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
         CASE WHEN $8='RATIO' THEN ceil(p.signed_total*$9::numeric*1000000)/1000000 ELSE $10::numeric END
       FROM contract_payment_plan_versions p WHERE p.id=$2 AND p.tenant_id=$1`,
      [
        context.actor.companyId,
        plan.id,
        index + 1,
        stage.stageCode,
        revision.currency,
        stage.dueEvent,
        stage.dueAt,
        stage.cumulativeKind,
        stage.cumulativeRatio,
        stage.cumulativeFixedAmount,
      ],
    );
  }
  const result = json({
    id,
    contractRevisionId: id,
    paymentPlanVersionId: plan.id,
    version: revision.next_version,
    status: 'DRAFT',
  });
  await evidence(
    tx,
    'contract.payment-plan.added',
    'contract',
    revision.contract_id,
    revision.revision,
    context.actor,
    correlationId,
    result,
  );
  return result;
}

async function signContractWork(
  tx: SqlClient,
  id: string,
  input: Parameters<PostgresQtcCommercialRepository['signContract']>[1],
  key: string,
  context: Context,
  correlationId: string,
): Promise<JsonObject> {
  const row = (
    await tx.query<{
      contract_id: string;
      revision: number;
      customer_id: string;
      payment_plan_version_id: string | null;
    }>(
      "SELECT r.contract_id,r.revision,c.customer_id,(SELECT p.id FROM contract_payment_plan_versions p WHERE p.tenant_id=r.tenant_id AND p.contract_revision_id=r.id ORDER BY p.version DESC LIMIT 1) payment_plan_version_id FROM contract_revisions r JOIN contracts c ON c.id=r.contract_id AND c.tenant_id=r.tenant_id WHERE r.id=$1 AND r.tenant_id=$2 AND r.status='DRAFT' AND NOT EXISTS(SELECT 1 FROM contract_signature_evidence s WHERE s.tenant_id=r.tenant_id AND s.contract_revision_id=r.id) FOR UPDATE OF r",
      [id, context.actor.companyId],
    )
  ).rows[0];
  if (!row) throw new DomainError('not_found', 'Unsigned contract revision not found');
  await requireCustomer(tx, row.customer_id, context);
  const signed = (
    await tx.query<{ id: string }>(
      'INSERT INTO contract_signature_evidence(tenant_id,contract_revision_id,provider,provider_receipt_id,payload,payload_hash,signed_at,actor_id,correlation_id,idempotency_key,payment_plan_version_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id',
      [
        context.actor.companyId,
        id,
        input.provider,
        input.providerReceiptId,
        input.payload,
        hash(input.payload),
        input.signedAt,
        context.actor.employeeId,
        correlationId,
        key,
        row.payment_plan_version_id,
      ],
    )
  ).rows[0]!;
  const result = json({
    id: signed.id,
    contractRevisionId: id,
    status: 'SIGNED',
    payloadHash: hash(input.payload),
    paymentPlanVersionId: row.payment_plan_version_id,
  });
  await evidence(
    tx,
    'contract.signed',
    'contract',
    row.contract_id,
    row.revision,
    context.actor,
    correlationId,
    result,
  );
  return result;
}

async function authorizeCreditDecision(tx: SqlClient, id: string, context: Context): Promise<void> {
  const secured = await tx.query<{
    customer_id: string;
    quote_revision_id: string;
    quote_snapshot_id: string;
  }>(
    'SELECT customer_id,quote_revision_id,quote_snapshot_id FROM credit_decisions WHERE id=$1 AND tenant_id=$2',
    [id, context.actor.companyId],
  );
  const decision = secured.rows[0];
  if (!decision) throw new DomainError('not_found', 'Credit decision not found');
  await authorizeDownstreamQuote(
    tx,
    {
      customerId: decision.customer_id,
      quoteRevisionId: decision.quote_revision_id,
      quoteSnapshotId: decision.quote_snapshot_id,
    },
    context,
  );
}

async function authorizeContractCustomer(
  tx: SqlClient,
  id: string,
  context: Context,
): Promise<void> {
  const secured = await tx.query<{
    customer_id: string;
    quote_revision_id: string;
    quote_snapshot_id: string;
  }>(
    'SELECT c.customer_id,r.quote_revision_id,r.quote_snapshot_id FROM contract_revisions r JOIN contracts c ON c.id=r.contract_id AND c.tenant_id=r.tenant_id WHERE r.id=$1 AND r.tenant_id=$2',
    [id, context.actor.companyId],
  );
  const contract = secured.rows[0];
  if (!contract) throw new DomainError('not_found', 'Contract revision not found');
  await authorizeDownstreamQuote(
    tx,
    {
      customerId: contract.customer_id,
      quoteRevisionId: contract.quote_revision_id,
      quoteSnapshotId: contract.quote_snapshot_id,
    },
    context,
  );
}

export class PostgresQtcCommercialRepository extends PostgresPaymentReadRepository {
  public constructor(db: QtcDb) {
    super(db);
  }

  public setCreditLimit(
    input: {
      customerId: string;
      currency: string;
      amount: string;
      effectiveAt: string;
      expiresAt: string;
    },
    key: string,
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction((tx) =>
      command(
        tx,
        key,
        'CREDIT_LIMIT_SET',
        input.customerId,
        context.actor,
        input,
        () => requireCustomer(tx, input.customerId, context),
        () => setCreditLimitWork(tx, input, key, context, correlationId),
      ),
    );
  }

  public evaluateCredit(
    input: {
      customerId: string;
      quoteRevisionId: string;
      quoteSnapshotId: string;
      creditLimitId: string;
      validUntil: string;
    },
    key: string,
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction((tx) =>
      command(
        tx,
        key,
        'CREDIT_EVALUATE',
        input.quoteRevisionId,
        context.actor,
        input,
        () => authorizeDownstreamQuote(tx, input, context),
        () => evaluateCreditWork(tx, input, key, context, correlationId),
      ),
    );
  }

  public approveCredit(
    id: string,
    decision: 'APPROVED' | 'REJECTED',
    reason: string,
    key: string,
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction((tx) =>
      command(
        tx,
        key,
        'CREDIT_APPROVE',
        id,
        context.actor,
        { decision, reason },
        () => authorizeCreditDecision(tx, id, context),
        () => approveCreditWork(tx, id, decision, reason, key, context, correlationId),
      ),
    );
  }

  public createContract(
    input: {
      customerId: string;
      opportunityId: string;
      contractNumber: string;
      quoteRevisionId: string;
      quoteSnapshotId: string;
      content: JsonObject;
      paymentPlanStages: readonly {
        stageCode: string;
        dueEvent: 'ORDER_RELEASE' | 'SHIPMENT' | 'CALENDAR_DATE';
        dueAt: string | null;
        cumulativeKind: 'RATIO' | 'FIXED';
        cumulativeRatio: string | null;
        cumulativeFixedAmount: string | null;
      }[];
    },
    key: string,
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction((tx) =>
      command(
        tx,
        key,
        'CONTRACT_REVISE',
        input.opportunityId,
        context.actor,
        input,
        () => authorizeDownstreamQuote(tx, input, context),
        () => createContractWork(tx, input, key, context, correlationId),
      ),
    );
  }

  public addContractPaymentPlan(
    id: string,
    stages: readonly {
      stageCode: string;
      dueEvent: 'ORDER_RELEASE' | 'SHIPMENT' | 'CALENDAR_DATE';
      dueAt: string | null;
      cumulativeKind: 'RATIO' | 'FIXED';
      cumulativeRatio: string | null;
      cumulativeFixedAmount: string | null;
    }[],
    key: string,
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction((tx) =>
      command(
        tx,
        key,
        'CONTRACT_REVISE',
        id,
        context.actor,
        { id, stages },
        () => authorizeContractCustomer(tx, id, context),
        () => addContractPaymentPlanWork(tx, id, stages, context, correlationId),
      ),
    );
  }

  public signContract(
    id: string,
    input: { provider: string; providerReceiptId: string; payload: JsonObject; signedAt: string },
    key: string,
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction((tx) =>
      command(
        tx,
        key,
        'CONTRACT_SIGN',
        id,
        context.actor,
        input,
        () => authorizeContractCustomer(tx, id, context),
        () => signContractWork(tx, id, input, key, context, correlationId),
      ),
    );
  }

  public createOrder(
    input: import('./qtc-order-write.ts').QtcOrderInput,
    key: string,
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction((tx) =>
      command(
        tx,
        key,
        'SALES_ORDER_RELEASE',
        input.opportunityId,
        context.actor,
        input,
        () => authorizeDownstreamQuote(tx, input, context),
        () => createOrderRecord(tx, input, key, context, correlationId),
      ),
    );
  }
}
