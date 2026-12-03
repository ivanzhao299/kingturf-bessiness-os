/* eslint-disable @typescript-eslint/no-non-null-assertion -- INSERT/aggregate RETURNING rows are transaction invariants. */
import { DomainError } from '@kingturf/domain';
import type { SqlClient } from '@kingturf/database';
import { recordScopeSql } from './scope-sql.ts';
import { writeAuditOutbox as evidence } from './audit-outbox.ts';
import type { JsonObject, OperationalListFilter, Page } from '@kingturf/types';
import { PostgresQtcCommercialRepository } from './qtc-commercial-repository.ts';
import {
  command,
  qtcHash as hash,
  qtcJson as json,
  requireCustomer,
  type QtcContext as Context,
  type QtcDb as Db,
} from './qtc-write-support.ts';
import {
  allocationsFor,
  amountToMicros,
  microsToAmount,
  reconciliationPreview,
  type ReconciliationSnapshot,
} from './reconciliation-allocation.ts';

type ArPostInput = Readonly<{
  customerId: string;
  salesOrderId: string | null;
  documentNumber: string;
  documentType: 'INVOICE' | 'CREDIT_NOTE';
  currency: string;
  amount: string;
  dueAt: string;
}>;
type PaymentIntakeInput = Readonly<{
  customerId: string;
  currency: string;
  amount: string;
  receivedAt: string;
  bankReference: string;
  rawPayload: JsonObject;
}>;
type ReconciliationInput = Readonly<{
  paymentId: string;
  previewFingerprint: string;
}>;

async function postArRecord(
  tx: SqlClient,
  input: ArPostInput,
  key: string,
  context: Context,
  correlationId: string,
  assertInvoice: () => Promise<void>,
): Promise<JsonObject> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    `${context.actor.companyId}:${input.customerId}:credit-ledger`,
  ]);
  await assertInvoice();
  const doc = (
    await tx.query<{ id: string }>(
      'INSERT INTO ar_documents(tenant_id,customer_id,sales_order_id,document_number,document_type,currency,amount,due_at,canonical_input,canonical_hash,actor_id,correlation_id,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id',
      [
        context.actor.companyId,
        input.customerId,
        input.salesOrderId,
        input.documentNumber,
        input.documentType,
        input.currency,
        input.amount,
        input.dueAt,
        input,
        hash(input),
        context.actor.employeeId,
        correlationId,
        key,
      ],
    )
  ).rows[0]!;
  const item = (
    await tx.query<{ id: string }>(
      'INSERT INTO ar_open_items(tenant_id,ar_document_id,customer_id,currency,original_amount,due_at) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
      [
        context.actor.companyId,
        doc.id,
        input.customerId,
        input.currency,
        input.amount,
        input.dueAt,
      ],
    )
  ).rows[0]!;
  const result = json({
    id: item.id,
    arDocumentId: doc.id,
    remainingAmount: input.amount,
    ...input,
  });
  await evidence(tx, 'ar.posted', 'ar-document', doc.id, 1, context.actor, correlationId, result);
  return result;
}

async function intakePaymentRecord(
  tx: SqlClient,
  input: PaymentIntakeInput,
  key: string,
  context: Context,
  correlationId: string,
): Promise<JsonObject> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    `${context.actor.companyId}:${input.customerId}:credit-ledger`,
  ]);
  const payment = (
    await tx.query<{ id: string }>(
      'INSERT INTO bank_payments(tenant_id,customer_id,currency,amount,received_at,bank_reference,raw_payload,raw_payload_hash,actor_id,correlation_id,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id',
      [
        context.actor.companyId,
        input.customerId,
        input.currency,
        input.amount,
        input.receivedAt,
        input.bankReference,
        input.rawPayload,
        hash(input.rawPayload),
        context.actor.employeeId,
        correlationId,
        key,
      ],
    )
  ).rows[0]!;
  const result = json({
    id: payment.id,
    remainingAmount: input.amount,
    rawPayloadHash: hash(input.rawPayload),
    ...input,
  });
  await evidence(
    tx,
    'bank-payment.received',
    'bank-payment',
    payment.id,
    1,
    context.actor,
    correlationId,
    result,
  );
  return result;
}

async function reconcileRecord(
  tx: SqlClient,
  input: ReconciliationInput,
  key: string,
  context: Context,
  correlationId: string,
  snapshotForUpdate: () => Promise<ReconciliationSnapshot>,
  fingerprint: (snapshot: ReconciliationSnapshot) => string,
): Promise<JsonObject> {
  const snapshot = await snapshotForUpdate();
  const currentFingerprint = fingerprint(snapshot);
  if (currentFingerprint !== input.previewFingerprint) {
    throw new ReconciliationPreviewConflict(reconciliationPreview(snapshot, currentFingerprint));
  }
  const payment = snapshot.payment;
  const allocations = allocationsFor(snapshot);
  const allocated = allocations.reduce(
    (sum, allocation) => sum + amountToMicros(allocation.amount),
    0n,
  );
  const remaining = microsToAmount(amountToMicros(payment.remaining_amount) - allocated);
  const trace = {
    algorithm: 'due_at,created_at,id',
    paymentId: input.paymentId,
    previewFingerprint: input.previewFingerprint,
    allocations,
  };
  const inputHash = hash(input);
  const priorRun = (
    await tx.query<{ id: string; status: string; result_hash: string }>(
      'SELECT id,status,result_hash FROM reconciliation_runs WHERE tenant_id=$1 AND input_hash=$2',
      [context.actor.companyId, inputHash],
    )
  ).rows[0];
  if (priorRun) {
    return json({
      id: priorRun.id,
      status: priorRun.status,
      resultHash: priorRun.result_hash,
      remainingAmount: remaining,
      allocations,
    });
  }
  const resultHash = hash(trace);
  const run = (
    await tx.query<{ id: string }>(
      'INSERT INTO reconciliation_runs(tenant_id,status,input,calculation_trace,input_hash,result_hash,actor_id,correlation_id,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
      [
        context.actor.companyId,
        allocations.length ? 'COMPLETED' : 'NO_MATCH',
        input,
        trace,
        inputHash,
        resultHash,
        context.actor.employeeId,
        correlationId,
        key,
      ],
    )
  ).rows[0]!;
  for (const allocation of allocations) {
    await tx.query(
      'INSERT INTO allocation_entries(tenant_id,reconciliation_run_id,bank_payment_id,ar_open_item_id,currency,amount,allocation_order,canonical_hash,actor_id,correlation_id,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
      [
        context.actor.companyId,
        run.id,
        input.paymentId,
        allocation.openItemId,
        payment.currency,
        allocation.amount,
        allocation.order,
        hash(allocation),
        context.actor.employeeId,
        correlationId,
        `${key}:${String(allocation.order)}`,
      ],
    );
  }
  const result = json({
    id: run.id,
    status: allocations.length ? 'COMPLETED' : 'NO_MATCH',
    resultHash,
    remainingAmount: remaining,
    allocations,
  });
  await evidence(
    tx,
    'reconciliation.completed',
    'reconciliation-run',
    run.id,
    1,
    context.actor,
    correlationId,
    result,
  );
  return result;
}

export class ReconciliationPreviewConflict extends DomainError {
  public constructor(public readonly preview: JsonObject) {
    super('conflict', 'Ledger changed after preview; review the refreshed allocation preview');
  }
}

// FIN-1：additive 只读方法（listArPage / findArOpenItem）见 qtc-read-repositories.ts，本类继承；
// 写路径与 legacy list / listOperationalPage 留在此处。
export class PostgresQuoteToCashRepository extends PostgresQtcCommercialRepository {
  public constructor(db: Db) {
    super(db);
  }

  public async list(
    view:
      | 'limits'
      | 'credit'
      | 'contracts'
      | 'orders'
      | 'ar'
      | 'payments'
      | 'reconciliation'
      | 'order-release-options',
    context: Context,
  ) {
    if (view === 'order-release-options') {
      const itemVersions = await this.db.query<JsonObject>(
        `SELECT v.id,i.sku,i.name,i.base_unit_code
         FROM manufacturing_item_versions v JOIN manufacturing_items i
           ON i.id=v.item_id AND i.tenant_id=v.tenant_id
         WHERE v.tenant_id=$1 AND v.status='PUBLISHED' AND i.item_type='FINISHED_GOOD'
         ORDER BY i.sku,v.version DESC,v.id`,
        [context.actor.companyId],
      );
      const unitConversions = await this.db.query<JsonObject>(
        `SELECT u.sales_unit_code,u.base_unit_code,u.conversion_factor::text conversion_factor
         FROM commercial_unit_conversions u
         ORDER BY u.sales_unit_code,u.base_unit_code`,
      );
      return [{ itemVersions: itemVersions.rows, unitConversions: unitConversions.rows }];
    }
    const secured = recordScopeSql(context.scopes, context.anchors, context.actor, 'c', 2);
    const queries = {
      limits: `SELECT to_jsonb(l) AS item FROM credit_limits l JOIN customers c ON c.id=l.customer_id AND c.tenant_id=l.tenant_id WHERE l.tenant_id=$1 AND ${secured.sql} ORDER BY l.effective_at DESC,l.id`,
      credit: `SELECT to_jsonb(d)||jsonb_build_object('exposureAmount',d.calculation_trace->>'exposureAmount','creditLimit',d.calculation_trace->>'creditLimit','quoteNumber',q.quote_number,'quoteRevision',qr.revision) AS item FROM effective_credit_decisions d JOIN customers c ON c.id=d.customer_id AND c.tenant_id=d.tenant_id LEFT JOIN quote_revisions qr ON qr.id=d.quote_revision_id AND qr.tenant_id=d.tenant_id LEFT JOIN quotes q ON q.id=qr.quote_id AND q.tenant_id=qr.tenant_id WHERE d.tenant_id=$1 AND ${secured.sql} ORDER BY d.created_at DESC,d.id`,
      contracts: `SELECT to_jsonb(r)||jsonb_build_object('customerId',c.customer_id,'opportunityId',c.opportunity_id,'contractNumber',c.contract_number,'effectiveStatus',CASE WHEN EXISTS(SELECT 1 FROM contract_signature_evidence sx WHERE sx.tenant_id=r.tenant_id AND sx.contract_revision_id=r.id) THEN 'SIGNED' ELSE 'DRAFT' END,'signatureEvidenceId',(SELECT sx.id FROM contract_signature_evidence sx WHERE sx.tenant_id=r.tenant_id AND sx.contract_revision_id=r.id ORDER BY sx.signed_at DESC LIMIT 1),'paymentPlanVersionId',(SELECT pp.id FROM contract_payment_plan_versions pp WHERE pp.tenant_id=r.tenant_id AND pp.contract_revision_id=r.id ORDER BY pp.version DESC LIMIT 1)) AS item FROM contract_revisions r JOIN contracts c ON c.id=r.contract_id AND c.tenant_id=r.tenant_id JOIN customers cu ON cu.id=c.customer_id AND cu.tenant_id=c.tenant_id WHERE r.tenant_id=$1 AND ${secured.sql.replaceAll('c.', 'cu.')} ORDER BY r.created_at DESC,r.id`,
      orders: `SELECT to_jsonb(o) AS item FROM sales_orders o JOIN customers c ON c.id=o.customer_id AND c.tenant_id=o.tenant_id WHERE o.tenant_id=$1 AND ${secured.sql} ORDER BY o.created_at DESC,o.id`,
      ar: `SELECT to_jsonb(b)||jsonb_build_object('documentNumber',d.document_number,'documentType',d.document_type,'salesOrderId',d.sales_order_id) AS item FROM ar_open_item_balances b JOIN ar_documents d ON d.id=b.ar_document_id AND d.tenant_id=b.tenant_id JOIN customers c ON c.id=b.customer_id AND c.tenant_id=b.tenant_id WHERE b.tenant_id=$1 AND ${secured.sql} ORDER BY b.due_at,b.id`,
      payments: `SELECT to_jsonb(b) AS item FROM bank_payment_balances b JOIN customers c ON c.id=b.customer_id AND c.tenant_id=b.tenant_id WHERE b.tenant_id=$1 AND ${secured.sql} ORDER BY b.received_at,b.id`,
      reconciliation: `SELECT to_jsonb(r) AS item FROM reconciliation_runs r JOIN bank_payments p ON p.id=(r.input->>'paymentId')::uuid AND p.tenant_id=r.tenant_id JOIN customers c ON c.id=p.customer_id AND c.tenant_id=p.tenant_id WHERE r.tenant_id=$1 AND ${secured.sql} ORDER BY r.created_at DESC,r.id`,
    } as const;
    return (
      await this.db.query<{ item: JsonObject }>(queries[view], [
        context.actor.companyId,
        ...secured.values,
      ])
    ).rows.map((r) => r.item);
  }

  public async listOperationalPage(
    view: 'ar' | 'payments',
    filter: OperationalListFilter,
    context: Context,
  ): Promise<Page<JsonObject>> {
    const secured = recordScopeSql(context.scopes, context.anchors, context.actor, 'c', 2);
    const values: unknown[] = [context.actor.companyId, ...secured.values];
    const add = (value: unknown): string => {
      values.push(value);
      return `$${String(values.length)}`;
    };
    const clauses = [`${view === 'ar' ? 'b' : 'p'}.tenant_id=$1`, secured.sql];
    const dateColumn = view === 'ar' ? 'b.due_at' : 'p.received_at';
    const amountColumn = view === 'ar' ? 'b.remaining_amount' : 'p.remaining_amount';
    if (filter.query) {
      const parameter = add(`%${filter.query}%`);
      clauses.push(
        view === 'ar'
          ? `(d.document_number ILIKE ${parameter} OR c.name ILIKE ${parameter})`
          : `(p.bank_reference ILIKE ${parameter} OR c.name ILIKE ${parameter})`,
      );
    }
    if (filter.from) clauses.push(`${dateColumn}>=${add(filter.from)}::timestamptz`);
    if (filter.to) clauses.push(`${dateColumn}<=${add(filter.to)}::timestamptz`);
    if (filter.minAmount) clauses.push(`${amountColumn}>=${add(filter.minAmount)}::numeric`);
    if (filter.maxAmount) clauses.push(`${amountColumn}<=${add(filter.maxAmount)}::numeric`);
    if (filter.state === 'OPEN') clauses.push(`${amountColumn}>0`);
    if (filter.state === 'CLEARED') clauses.push(`${amountColumn}=0`);
    if (filter.state === 'OVERDUE')
      clauses.push(
        view === 'ar'
          ? "d.document_type='INVOICE' AND b.remaining_amount>0 AND b.due_at<now()"
          : 'FALSE',
      );
    if (filter.cursor) {
      const parameter = add(filter.cursor);
      clauses.push(
        view === 'ar'
          ? `(b.due_at,b.id)>(SELECT x.due_at,x.id FROM ar_open_item_balances x WHERE x.tenant_id=$1 AND x.id=${parameter}::uuid)`
          : `(p.received_at,p.id)>(SELECT x.received_at,x.id FROM bank_payment_balances x WHERE x.tenant_id=$1 AND x.id=${parameter}::uuid)`,
      );
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 100);
    values.push(limit + 1);
    const select =
      view === 'ar'
        ? `SELECT b.id,to_jsonb(b)||jsonb_build_object('documentNumber',d.document_number,'documentType',d.document_type,'salesOrderId',d.sales_order_id) AS item FROM ar_open_item_balances b JOIN ar_documents d ON d.id=b.ar_document_id AND d.tenant_id=b.tenant_id JOIN customers c ON c.id=b.customer_id AND c.tenant_id=b.tenant_id WHERE ${clauses.join(' AND ')} ORDER BY b.due_at,b.id LIMIT $${String(values.length)}`
        : `SELECT p.id,to_jsonb(p) AS item FROM bank_payment_balances p JOIN customers c ON c.id=p.customer_id AND c.tenant_id=p.tenant_id WHERE ${clauses.join(' AND ')} ORDER BY p.received_at,p.id LIMIT $${String(values.length)}`;
    const rows = (await this.db.query<{ id: string; item: JsonObject }>(select, values)).rows;
    return {
      items: rows.slice(0, limit).map((row) => row.item),
      nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
    };
  }

  public postAr(input: ArPostInput, key: string, context: Context, correlationId: string) {
    return this.db.transaction((tx) => {
      const authorize = () => requireCustomer(tx, input.customerId, context);
      const work = () =>
        postArRecord(tx, input, key, context, correlationId, () =>
          this.assertInvoiceWithinOrder(tx, input, context.actor.companyId),
        );
      return command(tx, key, 'AR_POST', input.customerId, context.actor, input, authorize, work);
    });
  }

  // TD-FIN-003（项目所有者 2026-11-26 裁定）：累计开票不得超过订单金额，超过则拒绝；不设尾差
  // 容差（PostgreSQL numeric 精确比较）。数据库现有约束不动，仍是最后防线。
  // - 只管挂了销售订单的 INVOICE：未挂订单的发票没有可比的订单金额；贷项通知不冲减累计开票
  //   （同一裁定），自身也不设上限。
  // - 并发：调用点已持有「租户:客户:credit-ledger」事务级 advisory 锁；订单只属于一个客户，同单
  //   开票因此串行。事务是 READ COMMITTED，逐语句取新快照，这里读到的一定含并发方已提交的发票。
  // - 只对与订单一致的单据判断（同租户、同客户、同币种，即迁移 0027 守卫
  //   ar_document_governed_graph 的同一组条件）：不一致的留给该守卫按原提示拒绝，也保证提示里的
  //   几个金额同币种。
  // - 拒绝发生在任何写入之前：不落应收单据、开放项、审计、事件与命令结果，幂等键不被占用。
  // 全部参数化，不拼接输入；聚合或比较查询缺行/形状异常属于内部错误，必须回滚。
  private async assertInvoiceWithinOrder(
    tx: SqlClient,
    input: Readonly<{
      customerId: string;
      salesOrderId: string | null;
      documentType: string;
      currency: string;
      amount: string;
    }>,
    companyId: string,
  ): Promise<void> {
    if (input.documentType !== 'INVOICE' || input.salesOrderId === null) return;
    const order = (
      await tx.query<{ total: string; currency: string }>(
        'SELECT o.total::text total,o.currency::text currency FROM sales_orders o WHERE o.tenant_id=$1 AND o.id=$2 AND o.customer_id=$3 AND o.currency=$4',
        [companyId, input.salesOrderId, input.customerId, input.currency],
      )
    ).rows[0];
    if (!order) return;
    const invoiced = await this.invoicedOrderAmount(tx, companyId, input.salesOrderId);
    const amounts = (
      await tx.query<{
        exceeds: boolean;
        total: string;
        invoiced: string;
        posted: string;
        combined: string;
      }>(
        'SELECT ($1::numeric+$2::numeric)>$3::numeric exceeds,trim_scale($3::numeric)::text total,trim_scale($1::numeric)::text invoiced,trim_scale($2::numeric)::text posted,trim_scale($1::numeric+$2::numeric)::text combined',
        [invoiced, input.amount, order.total],
      )
    ).rows[0];
    if (
      typeof amounts?.exceeds !== 'boolean' ||
      [amounts.total, amounts.invoiced, amounts.posted, amounts.combined].some(
        (value) => typeof value !== 'string' || !/^\d+(?:\.\d+)?$/u.test(value),
      )
    )
      throw new Error('Invoice cap comparison returned an invalid result');
    if (!amounts.exceeds) return;
    throw new DomainError(
      'conflict',
      `累计开票金额超过订单金额，已拒绝过账：订单金额 ${order.currency} ${amounts.total}，已开票 ${amounts.invoiced}，本次 ${amounts.posted}，合计 ${amounts.combined}`,
    );
  }

  public intakePayment(
    input: PaymentIntakeInput,
    key: string,
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction((tx) =>
      command(
        tx,
        key,
        'BANK_PAYMENT_INTAKE',
        input.customerId,
        context.actor,
        input,
        () => requireCustomer(tx, input.customerId, context),
        () => intakePaymentRecord(tx, input, key, context, correlationId),
      ),
    );
  }

  private async reconciliationSnapshot(
    tx: SqlClient,
    paymentId: string,
    context: Context,
    lock: boolean,
  ): Promise<ReconciliationSnapshot> {
    const paymentRead = context.paymentRead ?? context;
    const secured = recordScopeSql(paymentRead.scopes, paymentRead.anchors, context.actor, 'pc', 3);
    const payment = (
      await tx.query<{
        id: string;
        customer_id: string | null;
        currency: string;
        remaining_amount: string;
      }>(
        `SELECT p.id,p.customer_id,p.currency::text currency,
          (p.amount-coalesce((SELECT sum(a.amount) FROM allocation_entries a WHERE a.tenant_id=p.tenant_id AND a.bank_payment_id=p.id),0))::text remaining_amount
         FROM bank_payments p JOIN customers pc ON pc.tenant_id=p.tenant_id AND pc.id=p.customer_id
         WHERE p.id=$1 AND p.tenant_id=$2 AND ${secured.sql}${lock ? ' FOR UPDATE OF p' : ''}`,
        [paymentId, context.actor.companyId, ...secured.values],
      )
    ).rows[0];
    if (!payment?.customer_id) throw new DomainError('not_found', 'Payment not found');
    await requireCustomer(tx, payment.customer_id, context);
    if (lock) {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `${context.actor.companyId}:${payment.customer_id}:${payment.currency}`,
      ]);
    }
    const arRead = context.arRead ?? context;
    const scope = recordScopeSql(arRead.scopes, arRead.anchors, context.actor, 'ac', 4);
    const candidates = (
      await tx.query<{
        id: string;
        document_number: string;
        due_at: string;
        created_at: string;
        remaining_amount: string;
      }>(
        `SELECT oi.id,d.document_number,oi.due_at::text due_at,oi.created_at::text created_at,
          (oi.original_amount-coalesce((SELECT sum(a.amount) FROM allocation_entries a WHERE a.tenant_id=oi.tenant_id AND a.ar_open_item_id=oi.id),0))::text remaining_amount
         FROM ar_open_items oi JOIN ar_documents d ON d.tenant_id=oi.tenant_id AND d.id=oi.ar_document_id
         JOIN customers ac ON ac.tenant_id=oi.tenant_id AND ac.id=oi.customer_id
         WHERE oi.tenant_id=$1 AND oi.customer_id=$2 AND oi.currency=$3 AND d.document_type='INVOICE'
           AND ${scope.sql}
           AND oi.original_amount-coalesce((SELECT sum(a.amount) FROM allocation_entries a WHERE a.tenant_id=oi.tenant_id AND a.ar_open_item_id=oi.id),0)>0
         ORDER BY oi.due_at,oi.created_at,oi.id${lock ? ' FOR UPDATE OF oi' : ''}`,
        [context.actor.companyId, payment.customer_id, payment.currency, ...scope.values],
      )
    ).rows;
    return {
      payment: {
        id: payment.id,
        customer_id: payment.customer_id,
        currency: payment.currency,
        remaining_amount: payment.remaining_amount,
      },
      candidates,
    };
  }

  private reconciliationFingerprint(snapshot: ReconciliationSnapshot): string {
    return hash({ algorithm: 'due_at,created_at,id', ...snapshot });
  }

  public previewReconciliation(paymentId: string, context: Context): Promise<JsonObject> {
    return this.db.transaction(async (tx) => {
      const snapshot = await this.reconciliationSnapshot(tx, paymentId, context, false);
      return reconciliationPreview(snapshot, this.reconciliationFingerprint(snapshot));
    });
  }

  public reconcile(
    input: { paymentId: string; previewFingerprint: string },
    key: string,
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction((tx) => {
      const authorize = async () => {
        await this.reconciliationSnapshot(tx, input.paymentId, context, false);
      };
      const work = () =>
        reconcileRecord(
          tx,
          input,
          key,
          context,
          correlationId,
          () => this.reconciliationSnapshot(tx, input.paymentId, context, true),
          (snapshot) => this.reconciliationFingerprint(snapshot),
        );
      return command(
        tx,
        key,
        'RECONCILIATION_RUN',
        input.paymentId,
        context.actor,
        input,
        authorize,
        work,
      );
    });
  }
}
