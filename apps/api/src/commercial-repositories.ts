import { findIssuedQuoteCustomerPrint } from './quote-print-read.ts';
import {
  fieldQuoteApprovalRequired,
  requireFieldQuoteActorSeparation,
} from './field-quote-approval.ts';
import { requireFieldQuotePilot } from './field-quote-pilot.ts';
import { assertQuotePolicyEvaluation } from './quote-policy-validation.ts';
import {
  checkFieldQuoteScope,
  fieldProjectEngineInput,
  frozenProjectScope,
} from './field-project-cost.ts';
import { FIELD_COST_CONTEXT } from './turf-field-measurement.ts';
import {
  assertStandardQuoteLines,
  matrixCostEngineLines,
  matrixQuoteCostLines,
  standardQuotePinForDecision,
  standardQuoteContext,
  type MatrixQuoteCostInput,
} from './standard-quote-cost.ts';
import { createHash } from 'node:crypto';
import {
  DomainError,
  addDecimal,
  assertOpportunityTransition,
  calculateBasisPoints,
  calculateCost,
  canonicalize,
  evaluateCommercialRule,
  multiplyDecimal,
  normalizeDecimal,
  type Actor,
  type ScopeAnchor,
} from '@kingturf/domain';
import type { Database, SqlClient } from '@kingturf/database';
import { recordScopeSql } from './scope-sql.ts';
import {
  replayCommercialCommand,
  retainCommercialCommand,
  type CommandResultIdentity,
} from './command-results.ts';
import { writeCommercialEvidence as evidence } from './audit-outbox.ts';
import type {
  CostEngineInput,
  CostRule,
  CtrVersionDto,
  DataScope,
  JsonObject,
  OpportunityDto,
  QuoteRevisionDto,
  TechnicalSolutionRevisionDto,
} from '@kingturf/types';

type Db = SqlClient & Pick<Database, 'transaction'>;
const isoTimestamp = (value: string | Date): string =>
  value instanceof Date ? value.toISOString() : value;
const normalizeLegacyDate = (value: string | Date): string =>
  value instanceof Date ? value.toISOString().slice(0, 10) : value;
type OpportunityRow = {
  id: string;
  tenant_id: string;
  customer_id: string | null;
  lead_id: string | null;
  name: string;
  status: OpportunityDto['status'];
  owner_id: string;
  owner_organization_id: string;
  value: string;
  currency: string;
  probability_basis_points: number;
  expected_close_date: string;
  version: number;
  created_at: string;
  updated_at: string;
};
const dto = (row: OpportunityRow): OpportunityDto => ({
  id: row.id,
  tenantId: row.tenant_id,
  customerId: row.customer_id,
  leadId: row.lead_id,
  name: row.name,
  status: row.status,
  ownerId: row.owner_id,
  ownerOrganizationId: row.owner_organization_id,
  value: { amount: row.value, currency: row.currency },
  probabilityBasisPoints: row.probability_basis_points,
  expectedCloseDate: row.expected_close_date,
  version: row.version,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
// 数据范围谓词已收敛至 scope-sql.ts 的 recordScopeSql（批次 1b，TD-DUP-001）；SQL 与迁移前逐字一致（alias='o'）。

// U3-COM-1（ADR-0015 双轨）：fastify 商机列表页的 keyset 分页契约（单一来源，
// routes/fastify/commercial-opportunities.ts 引用本定义）。
export type OpportunityPageFilter = Readonly<{
  limit: number;
  cursor?: string;
  status?: OpportunityDto['status'];
  customerId?: string;
  query?: string;
  searchName?: boolean;
}>;
export type OpportunityPage = Readonly<{
  items: readonly OpportunityDto[];
  nextCursor: string | null;
  total?: number;
  summary?: Readonly<{
    active: number;
    overdue: number;
    closingSoon: number;
    customerMissing: number;
  }>;
}>;

// U3-COM-3（ADR-0015）：报价列表 keyset 分页契约（单一来源，fastify/quotes.ts 引用）。
export type QuotePageFilter = Readonly<{
  limit: number;
  cursor?: string;
  status?: QuoteRevisionDto['status'];
}>;
export type QuotePage = Readonly<{
  items: readonly JsonObject[];
  nextCursor: string | null;
}>;

type CommandIdentity = CommandResultIdentity;
const commandIdentity = (type: string, subjectId: string, actor: Actor, request: unknown) => ({
  type,
  subjectId,
  actorId: actor.employeeId,
  requestHash: createHash('sha256').update(canonicalize(request)).digest('hex'),
});
const replayCommand = async (
  tx: SqlClient,
  tenantId: string,
  key: string,
  identity: CommandIdentity,
): Promise<JsonObject | null> => replayCommercialCommand<JsonObject>(tx, tenantId, key, identity);
const retainCommand = (
  tx: SqlClient,
  tenantId: string,
  key: string,
  identity: CommandIdentity,
  payload: JsonObject,
) => retainCommercialCommand(tx, tenantId, key, identity, payload);

async function requireQuoteKind(tx: SqlClient, quoteId: string, tenantId: string, field: boolean) {
  const previous = (
    await tx.query<{ field_project: boolean }>(
      "SELECT d.canonical_input->'context'->'fieldProject'->'scope' IS NOT NULL AS field_project FROM quote_revisions r JOIN cost_sheet_decisions d ON d.id=r.cost_decision_id AND d.tenant_id=r.tenant_id WHERE r.quote_id=$1 AND r.tenant_id=$2 ORDER BY r.revision DESC LIMIT 1",
      [quoteId, tenantId],
    )
  ).rows[0];
  if (previous && previous.field_project !== field)
    throw new DomainError('invalid_request', '报价修订须保持原报价类型');
}

function validatedQuoteSubtotal(
  lines: readonly { quantity: string; unitPrice: string; total: string }[],
) {
  return lines.reduce((subtotal, line) => {
    const total = multiplyDecimal(line.quantity, line.unitPrice);
    if (total !== line.total)
      throw new DomainError('invalid_request', 'Quote line total is inconsistent');
    return addDecimal(subtotal, total);
  }, '0');
}

// The policy basis points are truncated. Bind exact matrix sales prices and discount too.
function matrixSalesTerms(lines: readonly { unitPrice: string }[], discount: string): string {
  return canonicalize({
    unitPrices: lines.map((line) => normalizeDecimal(line.unitPrice)),
    discount: normalizeDecimal(discount),
  });
}

async function requireQuoteCostPin(
  tx: SqlClient,
  actor: Actor,
  input: Readonly<{
    costDecisionId: string;
    currency: string;
    technicalSolutionRevisionId: string;
    fieldProject?: true;
    lines: Parameters<typeof checkFieldQuoteScope>[2]['lines'];
    discount: string;
  }>,
  subtotal: string,
) {
  const costPin = (
    await tx.query<{
      total: string;
      currency: string;
      technical_solution_revision_id: string;
      canonical_input: JsonObject;
      matrix_calculation_id: string | null;
    }>(
      `SELECT d.total,d.currency,d.technical_solution_revision_id,d.canonical_input,
          (SELECT mc.id FROM cost_matrix_calculations mc WHERE mc.tenant_id=d.tenant_id AND mc.cost_decision_id=d.id) AS matrix_calculation_id
         FROM cost_sheet_decisions d WHERE d.id=$1 AND d.tenant_id=$2`,
      [input.costDecisionId, actor.companyId],
    )
  ).rows[0];
  if (
    costPin?.currency !== input.currency ||
    costPin.technical_solution_revision_id !== input.technicalSolutionRevisionId
  )
    throw new DomainError('invalid_request', 'Quote cost decision or currency is inconsistent');
  if (input.fieldProject) await requireFieldQuotePilot(tx, actor);
  const standardQuote = standardQuotePinForDecision(
    costPin.canonical_input,
    costPin.matrix_calculation_id,
  );
  if (standardQuote) {
    if (input.fieldProject)
      throw new DomainError('conflict', '矩阵成本报价缺少冻结报价行，请重新核算');
    assertStandardQuoteLines(standardQuote, input.lines);
  }
  checkFieldQuoteScope(frozenProjectScope(costPin.canonical_input), input.fieldProject, {
    lines: input.lines,
    subtotal,
    discount: input.discount,
  });
  return costPin;
}

async function assertRevisionCostBasis(
  tx: SqlClient,
  tenantId: string,
  revisionId: string,
): Promise<void> {
  const pin = (
    await tx.query<{
      canonical_input: JsonObject;
      matrix_calculation_id: string | null;
    }>(
      `SELECT d.canonical_input,
          (SELECT mc.id FROM cost_matrix_calculations mc WHERE mc.tenant_id=d.tenant_id AND mc.cost_decision_id=d.id) AS matrix_calculation_id
         FROM quote_revisions r
         JOIN cost_sheet_decisions d ON d.id=r.cost_decision_id AND d.tenant_id=r.tenant_id
        WHERE r.id=$1 AND r.tenant_id=$2`,
      [revisionId, tenantId],
    )
  ).rows[0];
  if (!pin) throw new DomainError('not_found', 'Quote cost decision not found');
  const standardQuote = standardQuotePinForDecision(pin.canonical_input, pin.matrix_calculation_id);
  if (!standardQuote) return;
  const lines = (
    await tx.query<{ description: string; quantity: string; unit_code: string }>(
      'SELECT description,quantity::text,unit_code FROM quote_lines WHERE tenant_id=$1 AND quote_revision_id=$2 ORDER BY line_number',
      [tenantId, revisionId],
    )
  ).rows;
  assertStandardQuoteLines(
    standardQuote,
    lines.map((line) => ({
      description: line.description,
      quantity: line.quantity,
      unitCode: line.unit_code,
    })),
  );
}

// U3-COM-3（ADR-0015）：报价视图 SELECT 提取为共享常量——listCommercialView('quotes')
// / listQuotePage / findQuoteRevision 三处复用，SQL 字节与提取前逐字一致。
// TD-WF-001：加选 o.customer_id（报价 → 商机 → 客户）。信用评估的创建要求 customerId，而此前视图
// 不带客户字段，控制台「执行信用评估」拿不到客户、请求发不出去。视图本就 JOIN opportunities，行数不变。
const QUOTES_VIEW_SELECT = `SELECT r.id,q.id AS "quoteId",q.opportunity_id AS "opportunityId",o.customer_id AS "customerId",q.quote_number AS "quoteNumber",r.revision,r.status,r.opportunity_version AS "opportunityVersion",r.opportunity_snapshot_id AS "opportunitySnapshotId",r.ctr_version_id AS "ctrVersionId",r.technical_solution_revision_id AS "technicalSolutionRevisionId",r.cost_decision_id AS "costDecisionId",r.sales_policy_version_id AS "policyVersionId",r.sales_policy_evaluation_id AS "policyEvaluationId",(spe.approval_required OR (r.status <> 'ISSUED' AND f.canonical_input->'context'->'fieldProject'->'scope' IS NOT NULL)) AS "approvalRequired",r.currency,r.subtotal,r.discount,r.total,r.cost_total AS "costTotal",r.margin,r.margin_basis_points AS "marginBasisPoints",r.valid_until AS "validUntil",r.issued_at AS "issuedAt",
        (SELECT coalesce(jsonb_agg(CASE WHEN f.canonical_input->'context'->'fieldProject'->'scope' IS NOT NULL
          THEN to_jsonb(l) || jsonb_build_object('quantity',l.quantity::text,'unit_price',l.unit_price::text,'total',l.total::text)
          ELSE to_jsonb(l) END ORDER BY l.line_number),'[]'::jsonb) FROM quote_lines l WHERE l.tenant_id=r.tenant_id AND l.quote_revision_id=r.id) lines,
        (SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.decided_at),'[]'::jsonb) FROM quote_approvals a WHERE a.tenant_id=r.tenant_id AND a.quote_revision_id=r.id) approvals,
        (SELECT s.id FROM quote_issued_snapshots s WHERE s.tenant_id=r.tenant_id AND s.quote_revision_id=r.id) AS "issuedSnapshotId",
        (SELECT s.snapshot_hash FROM quote_issued_snapshots s WHERE s.tenant_id=r.tenant_id AND s.quote_revision_id=r.id) AS "issuedSnapshotHash",
        f.canonical_input->'context'->'standardQuote' AS "standardQuote",
        CASE WHEN f.canonical_input->'context'->'fieldProject'->'scope' IS NOT NULL THEN 'FIELD_PROJECT'
             WHEN EXISTS(SELECT 1 FROM cost_matrix_calculations mc WHERE mc.tenant_id=r.tenant_id AND mc.cost_decision_id=r.cost_decision_id)
               THEN CASE WHEN EXISTS(SELECT 1 FROM cost_matrix_calculations mc WHERE mc.tenant_id=r.tenant_id AND mc.cost_decision_id=r.cost_decision_id AND mc.id::text=f.canonical_input->'context'->>'costMatrixCalculationId')
                          AND f.canonical_input->'context'->>'sourceType'='SPECIFICATION_MATRIX'
                          AND f.canonical_input->'context'->'standardQuote'->>'basis'='ORDER_TOTAL'
                        THEN 'ORDER_TOTAL' ELSE 'UNKNOWN' END
             WHEN f.canonical_input->'context' ? 'standardQuote'
               OR f.canonical_input->'context' ? 'costMatrixCalculationId'
               OR f.canonical_input->'context'->>'sourceType'='SPECIFICATION_MATRIX' THEN 'UNKNOWN'
             ELSE 'ORDER_TOTAL' END AS "costBasis",
        (SELECT d.canonical_input->'context'->'fieldProject'->'scope' IS NOT NULL FROM cost_sheet_decisions d WHERE d.id=r.cost_decision_id AND d.tenant_id=r.tenant_id) AS "fieldProject"
        FROM quote_revisions r JOIN quotes q ON q.id=r.quote_id AND q.tenant_id=r.tenant_id JOIN opportunities o ON o.id=q.opportunity_id AND o.tenant_id=q.tenant_id
        JOIN sales_policy_evaluations spe ON spe.id=r.sales_policy_evaluation_id AND spe.tenant_id=r.tenant_id
        LEFT JOIN cost_sheet_decisions f ON f.id=r.cost_decision_id AND f.tenant_id=r.tenant_id`;

// U3-COM-5（ADR-0015）：CTR 视图 SELECT 提取为共享常量（listCommercialView /
// findCtr 两处复用，SQL 字节与提取前逐字一致）。
const CTRS_VIEW_SELECT = `SELECT v.id,c.id AS "ctrId",c.opportunity_id AS "opportunityId",c.code,v.version,v.status,v.title,v.requirements,v.snapshot_hash AS "snapshotHash",v.submitted_at AS "submittedAt",v.created_at AS "createdAt",
        (SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.decided_at),'[]'::jsonb) FROM ctr_approvals a WHERE a.tenant_id=v.tenant_id AND a.ctr_version_id=v.id) approvals,
        (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.linked_at),'[]'::jsonb) FROM ctr_attachment_links l WHERE l.tenant_id=v.tenant_id AND l.ctr_version_id=v.id) attachments
        FROM ctr_versions v JOIN ctrs c ON c.id=v.ctr_id AND c.tenant_id=v.tenant_id JOIN opportunities o ON o.id=c.opportunity_id AND o.tenant_id=c.tenant_id`;

export class PostgresCommercialRepository {
  public constructor(private readonly db: Db) {}
  public async listCostMatrixSummaries(
    input: {
      page: number;
      pageSize: number;
      query: string;
      productFamily: string;
      attention: 'ALL' | 'NEEDS_INPUT' | 'NEEDS_CALCULATION' | 'READY_FOR_QUOTE' | 'IN_QUOTE';
      sort: 'ATTENTION' | 'CODE' | 'UPDATED' | 'COST_DESC';
    },
    actor: Actor,
    scopes: readonly DataScope[],
  ): Promise<Readonly<{ items: readonly JsonObject[]; total: number }>> {
    if (!scopes.includes('COMPANY'))
      throw new DomainError('forbidden', 'Cost matrices require company scope');
    const offset = (input.page - 1) * input.pageSize;
    const rows = (
      await this.db.query<JsonObject>(
        `
        WITH factor_stats AS (
          SELECT tenant_id,specification_model_id,count(*)::int AS factor_count,
            count(*) FILTER(WHERE quantity>0 AND manual_unit_price_tax_inclusive<=0 AND source_type NOT IN('PURCHASE_ORDER','SUPPLIER_QUOTE'))::int AS missing_price_count,
            count(*) FILTER(WHERE source_type NOT IN('PURCHASE_ORDER','SUPPLIER_QUOTE') AND (trim(price_source_name)='' OR price_effective_at IS NULL))::int AS missing_source_count,
            max(updated_at) AS factors_updated_at
          FROM cost_specification_factors
          WHERE tenant_id=$1
          GROUP BY tenant_id,specification_model_id
        ), latest AS (
          SELECT DISTINCT ON(tenant_id,specification_model_id)
            tenant_id,specification_model_id,id,pricing_mode,direct_production_cost,reserved_expense_cost,total_cost,
            technical_solution_revision_id,cost_decision_id,calculated_at
          FROM cost_matrix_calculations
          WHERE tenant_id=$1
          ORDER BY tenant_id,specification_model_id,calculated_at DESC,id DESC
        ), summary AS (
          SELECT m.id,m.code,m.name,m.currency,m.default_tax_rate AS "defaultTaxRate",
            m.product_specification AS "productSpecification",m.is_system_preset AS "isSystemPreset",
            coalesce(m.product_family,'') AS "productFamily",m.product_item_version_id AS "productItemVersionId",
            i.sku AS "productSku",i.name AS "productName",m.active,
            coalesce(fs.factor_count,0) AS "factorCount",
            coalesce(fs.missing_price_count,0) AS "missingPriceCount",
            coalesce(fs.missing_source_count,0) AS "missingSourceCount",
            greatest(m.updated_at,coalesce(fs.factors_updated_at,m.updated_at)) AS "updatedAt",
            (l.id IS NULL OR greatest(m.updated_at,coalesce(fs.factors_updated_at,m.updated_at))>l.calculated_at) AS "needsRecalculation",
            CASE WHEN l.id IS NULL THEN NULL ELSE jsonb_build_object(
              'id',l.id,'pricingMode',l.pricing_mode,'directProductionCost',l.direct_production_cost,
              'reservedExpenseCost',l.reserved_expense_cost,'totalCost',l.total_cost,
              'technicalSolutionRevisionId',l.technical_solution_revision_id,
              'costDecisionId',l.cost_decision_id,'calculatedAt',l.calculated_at) END AS "latestCalculation"
          FROM cost_specification_models m
          LEFT JOIN manufacturing_item_versions iv ON iv.id=m.product_item_version_id AND iv.tenant_id=m.tenant_id
          LEFT JOIN manufacturing_items i ON i.id=iv.item_id AND i.tenant_id=iv.tenant_id
          LEFT JOIN factor_stats fs ON fs.tenant_id=m.tenant_id AND fs.specification_model_id=m.id
          LEFT JOIN latest l ON l.tenant_id=m.tenant_id AND l.specification_model_id=m.id
          WHERE m.tenant_id=$1
        ), filtered AS (
          SELECT * FROM summary s
          WHERE ($2='' OR lower(concat_ws(' ',s.code,s.name,s."productSku",s."productName")) LIKE '%'||lower($2)||'%')
            AND ($3='' OR s."productFamily"=$3)
            AND ($4='ALL'
              OR ($4='NEEDS_INPUT' AND (s."missingPriceCount">0 OR s."missingSourceCount">0 OR s."factorCount"=0))
              OR ($4='NEEDS_CALCULATION' AND s."needsRecalculation")
              OR ($4='READY_FOR_QUOTE' AND NOT s."needsRecalculation" AND s."missingPriceCount"=0 AND s."missingSourceCount"=0 AND s."factorCount">0 AND s."latestCalculation"->>'costDecisionId' IS NULL)
              OR ($4='IN_QUOTE' AND s."latestCalculation"->>'costDecisionId' IS NOT NULL))
        ), paged AS (
        SELECT filtered.*
        FROM filtered
        ORDER BY
          CASE WHEN $5='ATTENTION' THEN ("missingPriceCount">0 OR "missingSourceCount">0 OR "factorCount"=0) END DESC,
          CASE WHEN $5='ATTENTION' THEN "needsRecalculation" END DESC,
          CASE WHEN $5='COST_DESC' THEN ("latestCalculation"->>'totalCost')::numeric END DESC NULLS LAST,
          CASE WHEN $5='UPDATED' THEN "updatedAt" END DESC,
          code ASC,id ASC
        LIMIT $6 OFFSET $7)
        SELECT (SELECT count(*)::int FROM filtered) AS total,
          coalesce((SELECT jsonb_agg(paged) FROM paged),'[]'::jsonb) AS items`,
        [
          actor.companyId,
          input.query,
          input.productFamily,
          input.attention,
          input.sort,
          input.pageSize,
          offset,
        ],
      )
    ).rows;
    const total = Number(rows[0]?.total ?? 0);
    return {
      total,
      items: (rows[0]?.items ?? []) as JsonObject[],
    };
  }

  public async getCostMatrix(
    modelId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    includeAudit = false,
  ): Promise<JsonObject> {
    if (!scopes.includes('COMPANY'))
      throw new DomainError('forbidden', 'Cost matrices require company scope');
    const model = (
      await this.db.query<JsonObject>(
        `SELECT m.id,m.code,m.name,m.currency,m.default_tax_rate AS "defaultTaxRate",
          m.product_specification AS "productSpecification",m.is_system_preset AS "isSystemPreset",m.product_family AS "productFamily",
          m.product_item_version_id AS "productItemVersionId",i.sku AS "productSku",i.name AS "productName",m.active,m.updated_at AS "updatedAt",
          coalesce((SELECT jsonb_agg(jsonb_build_object('id',f.id,'factorCode',f.factor_code,'factorName',f.factor_name,'category',f.category,
            'sourceType',f.source_type,'sourceItemVersionId',f.source_item_version_id,'sourceSku',si.sku,'sourceItemName',si.name,'quantity',f.quantity,
            'unitCode',f.unit_code,'manualUnitPriceTaxInclusive',f.manual_unit_price_tax_inclusive,'taxRate',f.tax_rate,'adjustable',f.adjustable,'sortOrder',f.sort_order,
            'priceSourceName',f.price_source_name,'priceSourceReference',f.price_source_reference,'priceEffectiveAt',f.price_effective_at,'priceNote',f.price_note) ORDER BY f.sort_order,f.factor_code)
            FROM cost_specification_factors f LEFT JOIN manufacturing_item_versions siv ON siv.id=f.source_item_version_id AND siv.tenant_id=f.tenant_id
            LEFT JOIN manufacturing_items si ON si.id=siv.item_id AND si.tenant_id=siv.tenant_id
            WHERE f.tenant_id=m.tenant_id AND f.specification_model_id=m.id),'[]'::jsonb) factors
        FROM cost_specification_models m
        LEFT JOIN manufacturing_item_versions iv ON iv.id=m.product_item_version_id AND iv.tenant_id=m.tenant_id
        LEFT JOIN manufacturing_items i ON i.id=iv.item_id AND i.tenant_id=iv.tenant_id
        WHERE m.tenant_id=$1 AND m.id=$2`,
        [actor.companyId, modelId],
      )
    ).rows[0];
    if (!model) throw new DomainError('not_found', 'Cost specification model not found');
    const calculations = (
      await this.db.query<JsonObject>(
        `SELECT id,pricing_mode AS "pricingMode",direct_production_cost AS "directProductionCost",
          reserved_expense_cost AS "reservedExpenseCost",total_cost AS "totalCost",
          technical_solution_revision_id AS "technicalSolutionRevisionId",cost_decision_id AS "costDecisionId",calculated_at AS "calculatedAt"
         FROM cost_matrix_calculations WHERE tenant_id=$1 AND specification_model_id=$2
         ORDER BY calculated_at DESC,id DESC LIMIT 30`,
        [actor.companyId, modelId],
      )
    ).rows;
    const auditTrail = includeAudit
      ? (
          await this.db.query<JsonObject>(
            `SELECT a.id,a.action,a.outcome,a.actor_id AS "actorId",e.display_name AS "actorName",a.occurred_at AS "occurredAt",a.correlation_id AS "correlationId"
         FROM audit_events a LEFT JOIN employees e ON e.id=a.actor_id AND e.company_id=a.organization_id
         WHERE a.organization_id=$1 AND a.target_type='cost-matrix' AND a.target_id=$2
         ORDER BY a.occurred_at DESC,a.id DESC LIMIT 50`,
            [actor.companyId, modelId],
          )
        ).rows
      : [];
    return {
      ...model,
      calculations,
      latestCalculation: calculations[0] ?? null,
      auditTrail,
      auditTrailVisible: includeAudit,
    };
  }

  public async listCostMatrices(actor: Actor, scopes: readonly DataScope[]) {
    if (!scopes.includes('COMPANY'))
      throw new DomainError('forbidden', 'Cost matrices require company scope');
    return (
      await this.db.query<JsonObject>(
        `
      SELECT m.id,m.code,m.name,m.currency,m.default_tax_rate AS "defaultTaxRate",m.product_specification AS "productSpecification",m.is_system_preset AS "isSystemPreset",m.product_family AS "productFamily",
        m.product_item_version_id AS "productItemVersionId",i.sku AS "productSku",i.name AS "productName",m.active,
        coalesce((SELECT jsonb_agg(jsonb_build_object('id',f.id,'factorCode',f.factor_code,'factorName',f.factor_name,'category',f.category,
          'sourceType',f.source_type,'sourceItemVersionId',f.source_item_version_id,'sourceSku',si.sku,'sourceItemName',si.name,'quantity',f.quantity,
          'unitCode',f.unit_code,'manualUnitPriceTaxInclusive',f.manual_unit_price_tax_inclusive,'taxRate',f.tax_rate,'adjustable',f.adjustable,'sortOrder',f.sort_order,
          'priceSourceName',f.price_source_name,'priceSourceReference',f.price_source_reference,'priceEffectiveAt',f.price_effective_at,'priceNote',f.price_note) ORDER BY f.sort_order,f.factor_code)
          FROM cost_specification_factors f LEFT JOIN manufacturing_item_versions siv ON siv.id=f.source_item_version_id AND siv.tenant_id=f.tenant_id
          LEFT JOIN manufacturing_items si ON si.id=siv.item_id AND si.tenant_id=siv.tenant_id WHERE f.tenant_id=m.tenant_id AND f.specification_model_id=m.id),'[]'::jsonb) factors,
        (SELECT to_jsonb(c) FROM (SELECT id,pricing_mode AS "pricingMode",direct_production_cost AS "directProductionCost",reserved_expense_cost AS "reservedExpenseCost",
          total_cost AS "totalCost",technical_solution_revision_id AS "technicalSolutionRevisionId",cost_decision_id AS "costDecisionId",calculated_at AS "calculatedAt" FROM cost_matrix_calculations c
          WHERE c.tenant_id=m.tenant_id AND c.specification_model_id=m.id ORDER BY c.calculated_at DESC LIMIT 1)c) AS "latestCalculation"
      FROM cost_specification_models m LEFT JOIN manufacturing_item_versions iv ON iv.id=m.product_item_version_id AND iv.tenant_id=m.tenant_id
      LEFT JOIN manufacturing_items i ON i.id=iv.item_id AND i.tenant_id=iv.tenant_id WHERE m.tenant_id=$1 ORDER BY m.code`,
        [actor.companyId],
      )
    ).rows;
  }

  public async createCostMatrix(
    input: {
      code: string;
      name: string;
      productItemVersionId?: string;
      productSpecification: JsonObject;
      currency: string;
      defaultTaxRate: string;
    },
    actor: Actor,
    scopes: readonly DataScope[],
    correlationId: string,
  ) {
    // A1-P2-2（A-F1）：业务变更与审计证据同事务，杜绝两连接非原子双写。
    return this.db.transaction(async (tx) => {
      if (!scopes.includes('COMPANY'))
        throw new DomainError('forbidden', 'Cost matrices require company scope');
      const row = (
        await tx.query<JsonObject>(
          'INSERT INTO cost_specification_models(tenant_id,code,name,product_item_version_id,product_specification,currency,default_tax_rate,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,code,name,currency,default_tax_rate AS "defaultTaxRate"',
          [
            actor.companyId,
            input.code,
            input.name,
            input.productItemVersionId ?? null,
            input.productSpecification,
            input.currency,
            input.defaultTaxRate,
            actor.employeeId,
          ],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'Cost matrix could not be created');
      if (typeof row.id !== 'string')
        throw new DomainError('conflict', 'Cost matrix identifier missing');
      await evidence(
        tx,
        'cost-matrix.created',
        actor,
        row.id,
        1,
        correlationId,
        row,
        'cost-matrix',
      );
      return row;
    });
  }

  public async addCostMatrixFactor(
    modelId: string,
    input: {
      factorCode: string;
      factorName: string;
      category: string;
      sourceType: string;
      sourceItemVersionId?: string;
      quantity: string;
      unitCode: string;
      manualUnitPriceTaxInclusive: string;
      taxRate: string;
      priceSourceName: string;
      priceSourceReference?: string;
      priceEffectiveAt?: string;
      priceNote?: string;
      adjustable: boolean;
      sortOrder: number;
    },
    actor: Actor,
    scopes: readonly DataScope[],
    correlationId: string,
  ) {
    // A1-P2-2（A-F1）：业务变更与审计证据同事务，杜绝两连接非原子双写。
    return this.db.transaction(async (tx) => {
      if (!scopes.includes('COMPANY'))
        throw new DomainError('forbidden', 'Cost matrices require company scope');
      const row = (
        await tx.query<JsonObject>(
          `INSERT INTO cost_specification_factors(tenant_id,specification_model_id,factor_code,factor_name,category,source_type,source_item_version_id,quantity,unit_code,manual_unit_price_tax_inclusive,tax_rate,price_source_name,price_source_reference,price_effective_at,price_note,adjustable,sort_order,created_by)
        SELECT $1,id,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18 FROM cost_specification_models WHERE id=$2 AND tenant_id=$1 RETURNING id,factor_code AS "factorCode",factor_name AS "factorName"`,
          [
            actor.companyId,
            modelId,
            input.factorCode,
            input.factorName,
            input.category,
            input.sourceType,
            input.sourceItemVersionId ?? null,
            input.quantity,
            input.unitCode,
            input.manualUnitPriceTaxInclusive,
            input.taxRate,
            input.priceSourceName,
            input.priceSourceReference ?? null,
            input.priceEffectiveAt ?? null,
            input.priceNote ?? null,
            input.adjustable,
            input.sortOrder,
            actor.employeeId,
          ],
        )
      ).rows[0];
      if (!row) throw new DomainError('not_found', 'Cost specification model not found');
      await evidence(
        tx,
        'cost-matrix.factor-added',
        actor,
        modelId,
        1,
        correlationId,
        row,
        'cost-matrix',
      );
      return row;
    });
  }

  public async updateCostMatrixFactor(
    modelId: string,
    factorId: string,
    input: {
      factorName: string;
      category: string;
      sourceType: string;
      sourceItemVersionId?: string;
      quantity: string;
      unitCode: string;
      manualUnitPriceTaxInclusive: string;
      taxRate: string;
      priceSourceName: string;
      priceSourceReference?: string;
      priceEffectiveAt?: string;
      priceNote?: string;
      adjustable: boolean;
      sortOrder: number;
    },
    actor: Actor,
    scopes: readonly DataScope[],
    correlationId: string,
  ) {
    // A1-P2-2（A-F1）：业务变更与审计证据同事务，杜绝两连接非原子双写。
    return this.db.transaction(async (tx) => {
      if (!scopes.includes('COMPANY'))
        throw new DomainError('forbidden', 'Cost matrices require company scope');
      const row = (
        await tx.query<JsonObject>(
          `UPDATE cost_specification_factors SET factor_name=$4,category=$5,source_type=$6,source_item_version_id=$7,quantity=$8,unit_code=$9,
            manual_unit_price_tax_inclusive=$10,tax_rate=$11,price_source_name=$12,price_source_reference=$13,price_effective_at=$14,price_note=$15,
            adjustable=$16,sort_order=$17,updated_at=now()
           WHERE tenant_id=$1 AND specification_model_id=$2 AND id=$3 AND adjustable=true
           RETURNING id,factor_code AS "factorCode",factor_name AS "factorName",source_type AS "sourceType",quantity,unit_code AS "unitCode",manual_unit_price_tax_inclusive AS "manualUnitPriceTaxInclusive",price_source_name AS "priceSourceName"`,
          [
            actor.companyId,
            modelId,
            factorId,
            input.factorName,
            input.category,
            input.sourceType,
            input.sourceItemVersionId ?? null,
            input.quantity,
            input.unitCode,
            input.manualUnitPriceTaxInclusive,
            input.taxRate,
            input.priceSourceName,
            input.priceSourceReference ?? null,
            input.priceEffectiveAt ?? null,
            input.priceNote ?? null,
            input.adjustable,
            input.sortOrder,
          ],
        )
      ).rows[0];
      if (!row) throw new DomainError('not_found', 'Adjustable cost factor not found');
      await evidence(
        tx,
        'cost-matrix.factor-updated',
        actor,
        modelId,
        1,
        correlationId,
        row,
        'cost-matrix',
      );
      return row;
    });
  }

  public async calculateCostMatrix(
    modelId: string,
    pricingMode: 'TAX_INCLUSIVE' | 'TAX_EXCLUSIVE',
    idempotencyKey: string,
    actor: Actor,
    scopes: readonly DataScope[],
    correlationId: string,
  ) {
    if (!scopes.includes('COMPANY'))
      throw new DomainError('forbidden', 'Cost matrices require company scope');
    return this.db.transaction(async (tx) => {
      const existing = (
        await tx.query<JsonObject>(
          'SELECT id,pricing_mode AS "pricingMode",direct_production_cost AS "directProductionCost",reserved_expense_cost AS "reservedExpenseCost",total_cost AS "totalCost",factor_trace AS "factorTrace",calculated_at AS "calculatedAt" FROM cost_matrix_calculations WHERE tenant_id=$1 AND idempotency_key=$2',
          [actor.companyId, idempotencyKey],
        )
      ).rows[0];
      if (existing) return existing;
      const model = (
        await tx.query<{ currency: string }>(
          'SELECT currency FROM cost_specification_models WHERE id=$1 AND tenant_id=$2 AND active=true FOR UPDATE',
          [modelId, actor.companyId],
        )
      ).rows[0];
      if (!model) throw new DomainError('not_found', 'Active cost specification model not found');
      const factors = (
        await tx.query<{
          id: string;
          factor_name: string;
          category: string;
          source_type: string;
          quantity: string;
          tax_rate: string;
          unit_price: string;
          unit_code: string;
          resolved_source_type: string;
          source_reference: string;
          source_effective_at: string | null;
          price_note: string | null;
        }>(
          `
        SELECT f.id,f.factor_name,f.category,f.source_type,f.quantity::text,f.tax_rate::text,f.unit_code,
          coalesce(CASE f.source_type WHEN 'PURCHASE_ORDER' THEN po.unit_price WHEN 'SUPPLIER_QUOTE' THEN sq.unit_price END,f.manual_unit_price_tax_inclusive)::text unit_price,
          CASE WHEN f.source_type='PURCHASE_ORDER' AND po.unit_price IS NOT NULL THEN 'PURCHASE_ORDER'
               WHEN f.source_type='SUPPLIER_QUOTE' AND sq.unit_price IS NOT NULL THEN 'SUPPLIER_QUOTE'
               WHEN f.source_type IN('PURCHASE_ORDER','SUPPLIER_QUOTE') THEN 'MANUAL_FALLBACK'
               ELSE f.source_type END resolved_source_type,
          coalesce(CASE f.source_type WHEN 'PURCHASE_ORDER' THEN po.reference WHEN 'SUPPLIER_QUOTE' THEN sq.reference END,f.price_source_reference,f.price_source_name,'人工录入') source_reference,
          coalesce(CASE f.source_type WHEN 'PURCHASE_ORDER' THEN po.effective_at WHEN 'SUPPLIER_QUOTE' THEN sq.effective_at END,f.price_effective_at)::text source_effective_at,
          f.price_note
        FROM cost_specification_factors f
        JOIN cost_specification_models cm ON cm.id=f.specification_model_id AND cm.tenant_id=f.tenant_id
        LEFT JOIN LATERAL (SELECT pol.unit_price,po.po_number reference,po.ordered_at::date effective_at FROM purchase_order_lines pol JOIN purchase_orders po ON po.id=pol.purchase_order_id AND po.tenant_id=pol.tenant_id WHERE pol.tenant_id=f.tenant_id AND pol.item_version_id=f.source_item_version_id AND po.currency=cm.currency AND po.status IN('ISSUED','PARTIALLY_RECEIVED','RECEIVED') ORDER BY po.ordered_at DESC NULLS LAST,po.created_at DESC LIMIT 1)po ON true
        LEFT JOIN LATERAL (SELECT sql.unit_price,sq.quote_reference reference,sq.received_at::date effective_at FROM supplier_quote_lines sql JOIN supplier_quotes sq ON sq.id=sql.supplier_quote_id AND sq.tenant_id=sql.tenant_id JOIN procurement_rfqs rfq ON rfq.id=sq.rfq_id AND rfq.tenant_id=sq.tenant_id JOIN procurement_rfq_lines rl ON rl.id=sql.rfq_line_id AND rl.tenant_id=sql.tenant_id JOIN suppliers s ON s.id=sq.supplier_id AND s.tenant_id=sq.tenant_id WHERE sql.tenant_id=f.tenant_id AND rl.item_version_id=f.source_item_version_id AND rfq.currency=cm.currency AND sq.valid_until>=CURRENT_DATE AND s.status='ACTIVE' ORDER BY sq.received_at DESC LIMIT 1)sq ON true
        WHERE f.tenant_id=$1 AND f.specification_model_id=$2 ORDER BY f.sort_order,f.factor_code`,
          [actor.companyId, modelId],
        )
      ).rows;
      if (factors.length === 0)
        throw new DomainError('invalid_request', '成本模型没有成本因子，不能执行核算');
      const missingPrices = factors.filter(
        (factor) => Number(factor.quantity) > 0 && Number(factor.unit_price) <= 0,
      );
      if (missingPrices.length > 0)
        throw new DomainError(
          'invalid_request',
          `以下成本因子缺少有效价格：${missingPrices.map((factor) => factor.factor_name).join('、')}`,
        );
      const trace = factors.map((f) => {
        const inclusive = Number(f.unit_price),
          unit = pricingMode === 'TAX_INCLUSIVE' ? inclusive : inclusive / (1 + Number(f.tax_rate));
        return {
          factorId: f.id,
          factorName: f.factor_name,
          category: f.category,
          requestedSourceType: f.source_type,
          resolvedSourceType: f.resolved_source_type,
          sourceReference: f.source_reference,
          sourceEffectiveAt: f.source_effective_at,
          priceNote: f.price_note,
          quantity: f.quantity,
          unitCode: f.unit_code,
          unitPrice: unit.toFixed(6),
          amount: (Number(f.quantity) * unit).toFixed(6),
        };
      });
      const directCategories = new Set([
        'DIRECT_MATERIAL',
        'DIRECT_LABOR',
        'DIRECT_ENERGY',
        'DIRECT_OVERHEAD',
      ]);
      const direct = trace
        .filter((f) => directCategories.has(f.category))
        .reduce((s, f) => s + Number(f.amount), 0);
      const reserved = trace
        .filter((f) => !directCategories.has(f.category))
        .reduce((s, f) => s + Number(f.amount), 0);
      const row = (
        await tx.query<JsonObject>(
          'INSERT INTO cost_matrix_calculations(tenant_id,specification_model_id,pricing_mode,currency,direct_production_cost,reserved_expense_cost,total_cost,factor_trace,calculated_by,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,pricing_mode AS "pricingMode",direct_production_cost AS "directProductionCost",reserved_expense_cost AS "reservedExpenseCost",total_cost AS "totalCost",factor_trace AS "factorTrace",calculated_at AS "calculatedAt"',
          [
            actor.companyId,
            modelId,
            pricingMode,
            model.currency,
            direct.toFixed(6),
            reserved.toFixed(6),
            (direct + reserved).toFixed(6),
            JSON.stringify(trace),
            actor.employeeId,
            idempotencyKey,
          ],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'Cost calculation failed');
      if (typeof row.id !== 'string')
        throw new DomainError('conflict', 'Cost calculation identifier missing');
      await evidence(
        tx,
        'cost-matrix.calculated',
        actor,
        row.id,
        1,
        correlationId,
        row,
        'cost-matrix-calculation',
      );
      return row;
    });
  }

  public async createQuoteCostDecisionFromMatrix(
    calculationId: string,
    input: {
      technicalSolutionRevisionId: string;
      modelVersionId: string;
      idempotencyKey: string;
    } & Partial<MatrixQuoteCostInput>,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const identity = commandIdentity('MATRIX_QUOTE_COST_DECISION', calculationId, actor, input);
      const solution = (
        await tx.query<{ opportunity_id: string; is_field: boolean }>(
          "SELECT s.opportunity_id,r.specification ? 'fieldProject' AS is_field FROM technical_solution_revisions r JOIN technical_solutions s ON s.id=r.technical_solution_id AND s.tenant_id=r.tenant_id WHERE r.id=$1 AND r.tenant_id=$2 AND r.status='FINAL' FOR UPDATE OF r",
          [input.technicalSolutionRevisionId, actor.companyId],
        )
      ).rows[0];
      if (!solution) throw new DomainError('not_found', 'Final technical solution not found');
      await this.requireOpportunityScope(tx, solution.opportunity_id, actor, scopes, anchors);
      if (solution.is_field)
        throw new DomainError('invalid_request', '场地方案须先核算项目整单成本');
      const retained = await replayCommand(tx, actor.companyId, input.idempotencyKey, identity);
      if (retained) return retained;
      if (input.costBasis !== 'PER_M2' || input.turfArea === undefined)
        throw new DomainError('invalid_request', '请确认矩阵每平方米成本口径并填写计价面积');
      const scope: MatrixQuoteCostInput = {
        ...input,
        costBasis: input.costBasis,
        turfArea: input.turfArea,
      };
      const standardQuoteLines = matrixQuoteCostLines(scope);
      const turfArea = standardQuoteLines[0]?.quantity;
      if (!turfArea) throw new DomainError('invalid_request', '草坪计价面积缺失');
      const calculation = (
        await tx.query<{
          specification_model_id: string;
          pricing_mode: string;
          currency: string;
          total_cost: string;
          factor_trace: unknown;
          cost_decision_id: string | null;
        }>(
          `SELECT specification_model_id,pricing_mode,currency,total_cost::text,factor_trace,cost_decision_id
           FROM cost_matrix_calculations WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
          [calculationId, actor.companyId],
        )
      ).rows[0];
      if (!calculation) throw new DomainError('not_found', 'Cost matrix calculation not found');
      if (calculation.cost_decision_id)
        throw new DomainError(
          'conflict',
          'This cost calculation is already linked to a quote cost decision',
        );
      if (Number(calculation.total_cost) <= 0)
        throw new DomainError(
          'invalid_request',
          'Zero-value cost calculation cannot enter quoting',
        );
      const model = (
        await tx.query<{ rules: CostRule[]; currency: string }>(
          "SELECT rules,currency FROM cost_model_versions WHERE id=$1 AND tenant_id=$2 AND status='PUBLISHED'",
          [input.modelVersionId, actor.companyId],
        )
      ).rows[0];
      if (!model) throw new DomainError('not_found', 'Published cost model not found');
      if (model.currency !== calculation.currency)
        throw new DomainError(
          'invalid_request',
          'Cost model currency does not match matrix currency',
        );
      const factorTrace = Array.isArray(calculation.factor_trace)
        ? (calculation.factor_trace as JsonObject[])
        : [];
      if (factorTrace.length === 0)
        throw new DomainError('invalid_request', 'Cost calculation has no auditable factor trace');
      const lines = matrixCostEngineLines(
        factorTrace,
        calculation.currency,
        scope,
        standardQuoteLines,
      );
      const engineInput: CostEngineInput = {
        modelVersionId: input.modelVersionId,
        currency: calculation.currency,
        lines,
        context: {
          sourceType: 'SPECIFICATION_MATRIX',
          costMatrixCalculationId: calculationId,
          specificationModelId: calculation.specification_model_id,
          pricingMode: calculation.pricing_mode,
          factorTrace,
          standardQuote: standardQuoteContext({
            basis: 'ORDER_TOTAL',
            lines: standardQuoteLines,
          }),
        },
      };
      const calculated = calculateCost(engineInput, model.rules);
      const hash = createHash('sha256').update(canonicalize(engineInput)).digest('hex');
      const decision = (
        await tx.query<{ id: string; evaluated_at: string }>(
          `INSERT INTO cost_sheet_decisions(tenant_id,cost_model_version_id,technical_solution_revision_id,input_hash,canonical_input,currency,subtotal,total,trace,evaluated_by,idempotency_key)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id,evaluated_at`,
          [
            actor.companyId,
            input.modelVersionId,
            input.technicalSolutionRevisionId,
            hash,
            engineInput,
            calculation.currency,
            calculated.subtotal,
            calculated.total,
            JSON.stringify(calculated.trace),
            actor.employeeId,
            input.idempotencyKey,
          ],
        )
      ).rows[0];
      if (!decision) throw new DomainError('conflict', 'Quote cost decision could not be created');
      for (const [index, line] of lines.entries())
        await tx.query(
          `INSERT INTO cost_sheet_lines(tenant_id,decision_id,line_number,description,quantity,unit_code,unit_cost,total,applied_rule_versions)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            actor.companyId,
            decision.id,
            index + 1,
            line.description,
            line.quantity.value,
            line.quantity.unit,
            line.unitCost.amount,
            calculated.lines[index]?.total.amount ?? '0',
            JSON.stringify(calculated.trace),
          ],
        );
      await tx.query(
        `UPDATE cost_matrix_calculations SET technical_solution_revision_id=$3,cost_model_version_id=$4,cost_decision_id=$5
         WHERE id=$1 AND tenant_id=$2`,
        [
          calculationId,
          actor.companyId,
          input.technicalSolutionRevisionId,
          input.modelVersionId,
          decision.id,
        ],
      );
      const result = {
        id: decision.id,
        costDecisionId: decision.id,
        costMatrixCalculationId: calculationId,
        technicalSolutionRevisionId: input.technicalSolutionRevisionId,
        opportunityId: solution.opportunity_id,
        matrixCost: calculation.total_cost,
        costBasis: 'ORDER_TOTAL',
        turfArea,
        subtotal: calculated.subtotal,
        total: calculated.total,
        currency: calculation.currency,
        inputHash: hash,
        evaluatedAt: isoTimestamp(decision.evaluated_at),
      };
      await retainCommand(tx, actor.companyId, input.idempotencyKey, identity, result);
      await evidence(
        tx,
        'cost-matrix.quote-cost-created',
        actor,
        decision.id,
        1,
        correlationId,
        result,
        'cost-decision',
      );
      return result;
    });
  }
  public async listDefinitions(
    kind: 'cost' | 'policy',
    actor: Actor,
    scopes: readonly DataScope[],
  ): Promise<readonly JsonObject[]> {
    if (!scopes.includes('COMPANY'))
      throw new DomainError('forbidden', 'Commercial definitions require company scope');
    const rootTable = kind === 'cost' ? 'cost_models' : 'sales_policies',
      versionTable = kind === 'cost' ? 'cost_model_versions' : 'sales_policy_versions',
      fk = kind === 'cost' ? 'cost_model_id' : 'sales_policy_id',
      currency = kind === 'cost' ? ',v.currency' : '';
    return (
      await this.db.query<JsonObject>(
        `SELECT v.id,d.id AS "definitionId",d.code,d.name,v.version,v.status${currency},v.rules,v.published_at AS "publishedAt",v.created_at AS "createdAt" FROM ${versionTable} v JOIN ${rootTable} d ON d.id=v.${fk} AND d.tenant_id=v.tenant_id WHERE v.tenant_id=$1 AND d.deleted_at IS NULL ORDER BY d.code,v.version DESC`,
        [actor.companyId],
      )
    ).rows;
  }
  public async listOpportunities(
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ) {
    const secured = recordScopeSql(scopes, anchors, actor, 'o', 2);
    return (
      await this.db.query<OpportunityRow>(
        `SELECT o.* FROM opportunities o WHERE o.tenant_id=$1 AND o.deleted_at IS NULL AND ${secured.sql} ORDER BY o.updated_at DESC,o.id LIMIT 100`,
        [actor.companyId, ...secured.values],
      )
    ).rows.map(dto);
  }
  // U3-COM-1（ADR-0015 双轨）：fastify 商机列表页的 keyset cursor 分页只读；原
  // listOpportunities 保持逐字不动（行为守恒）。排序键与原列表一致（updated_at,id）。
  public async listOpportunityPage(
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    filter: OpportunityPageFilter,
  ): Promise<OpportunityPage> {
    const secured = recordScopeSql(scopes, anchors, actor, 'o', 2);
    const values: unknown[] = [actor.companyId, ...secured.values];
    const add = (value: unknown): string => {
      values.push(value);
      return `$${String(values.length)}`;
    };
    const clauses = ['o.tenant_id=$1', 'o.deleted_at IS NULL', secured.sql];
    if (filter.status) clauses.push(`o.status=${add(filter.status)}`);
    if (filter.customerId) clauses.push(`o.customer_id=${add(filter.customerId)}::uuid`);
    const query = filter.query?.trim();
    if (query) clauses.push(filter.searchName ? `o.name ILIKE ${add(`%${query}%`)}` : 'FALSE');
    const countValues = [...values];
    // These predicates are generated from fixed SQL fragments; caller values are bound in `values`.
    const opportunityPageCountPredicates = [...clauses];
    if (filter.cursor) {
      const parameter = add(filter.cursor);
      clauses.push(
        `EXISTS(SELECT 1 FROM opportunities page_cursor WHERE page_cursor.tenant_id=$1 AND page_cursor.id=${parameter}::uuid AND page_cursor.deleted_at IS NULL AND (o.updated_at < page_cursor.updated_at OR (o.updated_at=page_cursor.updated_at AND o.id > page_cursor.id)))`,
      );
    }
    const limit = Math.min(Math.max(filter.limit, 1), 100);
    values.push(limit + 1);
    const rows = (
      await this.db.query<OpportunityRow>(
        `SELECT o.* FROM opportunities o WHERE ${clauses.join(' AND ')} ORDER BY o.updated_at DESC,o.id LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    const total = Number(
      (
        await this.db.query<{ total: string }>(
          `SELECT count(*)::text AS total FROM opportunities o WHERE ${opportunityPageCountPredicates.join(' AND ')}`,
          countValues,
        )
      ).rows[0]?.total ?? '0',
    );
    const summaryRow = (
      await this.db.query<{
        active: string;
        overdue: string;
        closingSoon: string;
        customerMissing: string;
      }>(
        `SELECT
          count(*) FILTER (WHERE o.status NOT IN ('WON','LOST','CANCELLED'))::text AS active,
          count(*) FILTER (WHERE o.status NOT IN ('WON','LOST','CANCELLED') AND o.expected_close_date < CURRENT_DATE)::text AS overdue,
          count(*) FILTER (WHERE o.status NOT IN ('WON','LOST','CANCELLED') AND o.expected_close_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 30)::text AS "closingSoon",
          count(*) FILTER (WHERE o.status NOT IN ('WON','LOST','CANCELLED') AND o.customer_id IS NULL)::text AS "customerMissing"
         FROM opportunities o WHERE o.tenant_id=$1 AND o.deleted_at IS NULL AND ${secured.sql}`,
        [actor.companyId, ...secured.values],
      )
    ).rows[0];
    return {
      items: rows.slice(0, limit).map(dto),
      nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
      total,
      summary: {
        active: Number(summaryRow?.active ?? '0'),
        overdue: Number(summaryRow?.overdue ?? '0'),
        closingSoon: Number(summaryRow?.closingSoon ?? '0'),
        customerMissing: Number(summaryRow?.customerMissing ?? '0'),
      },
    };
  }
  public async findOpportunity(
    id: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ) {
    const secured = recordScopeSql(scopes, anchors, actor, 'o', 3);
    const row = (
      await this.db.query<OpportunityRow>(
        `SELECT o.* FROM opportunities o WHERE o.id=$1 AND o.tenant_id=$2 AND o.deleted_at IS NULL AND ${secured.sql}`,
        [id, actor.companyId, ...secured.values],
      )
    ).rows[0];
    return row ? dto(row) : null;
  }
  public async listCommercialView(
    view: 'ctrs' | 'solutions' | 'costs' | 'policies' | 'quotes',
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<readonly JsonObject[]> {
    const secured = recordScopeSql(scopes, anchors, actor, 'o', 2);
    const definitions = {
      ctrs: CTRS_VIEW_SELECT,
      solutions:
        'SELECT r.id,s.id AS "technicalSolutionId",s.opportunity_id AS "opportunityId",s.code,r.revision,r.status,r.ctr_version_id AS "ctrVersionId",r.specification,r.assumptions,r.created_at AS "createdAt" FROM technical_solution_revisions r JOIN technical_solutions s ON s.id=r.technical_solution_id AND s.tenant_id=r.tenant_id JOIN opportunities o ON o.id=s.opportunity_id AND o.tenant_id=s.tenant_id',
      costs: `SELECT d.id,s.opportunity_id AS "opportunityId",d.technical_solution_revision_id AS "technicalSolutionRevisionId",d.cost_model_version_id AS "modelVersionId",d.input_hash AS "inputHash",d.canonical_input AS "canonicalInput",d.canonical_input->'context'->'fieldProject'->'scope' AS "projectScope",d.canonical_input->'context'->'standardQuote' AS "standardQuote",d.currency,d.subtotal,d.total,d.trace,d.evaluated_at AS "evaluatedAt",
        CASE WHEN d.canonical_input->'context'->'fieldProject'->'scope' IS NOT NULL THEN 'FIELD_PROJECT'
             WHEN EXISTS(SELECT 1 FROM cost_matrix_calculations mc WHERE mc.tenant_id=d.tenant_id AND mc.cost_decision_id=d.id)
               THEN CASE WHEN EXISTS(SELECT 1 FROM cost_matrix_calculations mc WHERE mc.tenant_id=d.tenant_id AND mc.cost_decision_id=d.id AND mc.id::text=d.canonical_input->'context'->>'costMatrixCalculationId')
                          AND d.canonical_input->'context'->>'sourceType'='SPECIFICATION_MATRIX'
                          AND d.canonical_input->'context'->'standardQuote'->>'basis'='ORDER_TOTAL'
                        THEN 'ORDER_TOTAL' ELSE 'UNKNOWN' END
             WHEN d.canonical_input->'context' ? 'standardQuote'
               OR d.canonical_input->'context' ? 'costMatrixCalculationId'
               OR d.canonical_input->'context'->>'sourceType'='SPECIFICATION_MATRIX' THEN 'UNKNOWN'
             ELSE 'ORDER_TOTAL' END AS "costBasis",
        (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.line_number),'[]'::jsonb) FROM cost_sheet_lines l WHERE l.tenant_id=d.tenant_id AND l.decision_id=d.id) lines
        FROM cost_sheet_decisions d JOIN technical_solution_revisions r ON r.id=d.technical_solution_revision_id AND r.tenant_id=d.tenant_id JOIN technical_solutions s ON s.id=r.technical_solution_id AND s.tenant_id=r.tenant_id JOIN opportunities o ON o.id=s.opportunity_id AND o.tenant_id=s.tenant_id`,
      policies:
        'SELECT e.id,s.opportunity_id AS "opportunityId",e.sales_policy_version_id AS "policyVersionId",e.cost_decision_id AS "costDecisionId",e.input_hash AS "inputHash",e.canonical_input AS "canonicalInput",e.passed,e.approval_required AS "approvalRequired",e.minimum_margin_basis_points AS "minimumMarginBasisPoints",e.maximum_discount_basis_points AS "maximumDiscountBasisPoints",e.reasons,e.trace,e.evaluated_at AS "evaluatedAt" FROM sales_policy_evaluations e JOIN cost_sheet_decisions d ON d.id=e.cost_decision_id AND d.tenant_id=e.tenant_id JOIN technical_solution_revisions r ON r.id=d.technical_solution_revision_id AND r.tenant_id=d.tenant_id JOIN technical_solutions s ON s.id=r.technical_solution_id AND s.tenant_id=r.tenant_id JOIN opportunities o ON o.id=s.opportunity_id AND o.tenant_id=s.tenant_id',
      quotes: QUOTES_VIEW_SELECT,
    } as const;
    return (
      await this.db.query<JsonObject>(
        `${definitions[view]} WHERE o.tenant_id=$1 AND o.deleted_at IS NULL AND ${secured.sql} ORDER BY 1 DESC LIMIT 100`,
        [actor.companyId, ...secured.values],
      )
    ).rows;
  }
  public async createOpportunity(
    input: {
      customerId: string | null;
      leadId: string | null;
      name: string;
      value: string;
      currency: string;
      probabilityBasisPoints: number;
      expectedCloseDate: string;
    },
    actor: Actor,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const organization = (
        await tx.query<{ organization_id: string }>(
          'SELECT organization_id FROM employees WHERE id=$1 AND company_id=$2 AND active',
          [actor.employeeId, actor.companyId],
        )
      ).rows[0];
      if (!organization) throw new DomainError('forbidden', 'Active employee required');
      const row = (
        await tx.query<OpportunityRow>(
          'INSERT INTO opportunities(tenant_id,customer_id,lead_id,name,owner_id,owner_organization_id,value,currency,probability_basis_points,expected_close_date,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$5,$5) RETURNING *',
          [
            actor.companyId,
            input.customerId,
            input.leadId,
            input.name,
            actor.employeeId,
            organization.organization_id,
            input.value,
            input.currency,
            input.probabilityBasisPoints,
            input.expectedCloseDate,
          ],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'Opportunity could not be created');
      await evidence(tx, 'opportunity.created', actor, row.id, row.version, correlationId, {
        status: row.status,
      });
      return dto(row);
    });
  }
  /** Explicit, auditable repair for historical lead-only opportunities. */
  public async linkLegacyOpportunityCustomer(
    id: string,
    input: { customerId: string; reason: string; expectedVersion: number; idempotencyKey: string },
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const identity = commandIdentity('opportunity.customer.link', id, actor, input);
      const replay = await replayCommand(tx, actor.companyId, input.idempotencyKey, identity);
      if (replay) return replay as unknown as OpportunityDto;

      const secured = recordScopeSql(scopes, anchors, actor, 'o', 3);
      const current = (
        await tx.query<OpportunityRow>(
          `SELECT o.* FROM opportunities o WHERE o.id=$1 AND o.tenant_id=$2
           AND o.deleted_at IS NULL AND ${secured.sql} FOR UPDATE`,
          [id, actor.companyId, ...secured.values],
        )
      ).rows[0];
      if (!current) throw new DomainError('not_found', 'Opportunity not found');
      if (current.version !== input.expectedVersion)
        throw new DomainError('conflict', 'Opportunity version conflict');
      if (current.customer_id !== null || current.lead_id === null)
        throw new DomainError('conflict', 'Only an unlinked lead opportunity can be repaired');

      const customer = (
        await tx.query<{ id: string }>(
          'SELECT id FROM customers WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR KEY SHARE',
          [input.customerId, actor.companyId],
        )
      ).rows[0];
      if (!customer) throw new DomainError('not_found', 'Customer not found');

      const hasCommercialRecords = (
        await tx.query<{ exists: boolean }>(
          'SELECT EXISTS(SELECT 1 FROM quotes WHERE tenant_id=$1 AND opportunity_id=$2) AS exists',
          [actor.companyId, id],
        )
      ).rows[0]?.exists;
      if (hasCommercialRecords)
        throw new DomainError('conflict', 'Opportunity with quotes cannot be relinked');

      const row = (
        await tx.query<OpportunityRow>(
          'UPDATE opportunities SET customer_id=$3,version=version+1,updated_at=now(),updated_by=$4 WHERE id=$1 AND tenant_id=$2 RETURNING *',
          [id, actor.companyId, customer.id, actor.employeeId],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'Opportunity customer link failed');
      const mapped = dto(row);
      const result = {
        ...mapped,
        createdAt: isoTimestamp(row.created_at),
        updatedAt: isoTimestamp(row.updated_at),
        expectedCloseDate: normalizeLegacyDate(row.expected_close_date),
      };
      await evidence(
        tx,
        'opportunity.legacy_customer_linked',
        actor,
        id,
        row.version,
        correlationId,
        {
          leadId: row.lead_id,
          customerId: row.customer_id,
          reason: input.reason,
        },
      );
      await retainCommand(tx, actor.companyId, input.idempotencyKey, identity, result);
      return result;
    });
  }
  public async updateOpportunity(
    id: string,
    patch: {
      name?: string;
      value?: string;
      currency?: string;
      probabilityBasisPoints?: number;
      expectedCloseDate?: string;
    },
    expectedVersion: number,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const secured = recordScopeSql(scopes, anchors, actor, 'o', 3);
      const current = (
        await tx.query<OpportunityRow>(
          `SELECT o.* FROM opportunities o WHERE o.id=$1 AND o.tenant_id=$2 AND o.deleted_at IS NULL AND ${secured.sql} FOR UPDATE`,
          [id, actor.companyId, ...secured.values],
        )
      ).rows[0];
      if (!current) throw new DomainError('not_found', 'Opportunity not found');
      if (current.version !== expectedVersion)
        throw new DomainError('conflict', 'Opportunity version conflict');
      const row = (
        await tx.query<OpportunityRow>(
          'UPDATE opportunities SET name=COALESCE($3,name),value=COALESCE($4,value),currency=COALESCE($5,currency),probability_basis_points=COALESCE($6,probability_basis_points),expected_close_date=COALESCE($7,expected_close_date),version=version+1,updated_at=now(),updated_by=$8 WHERE id=$1 AND tenant_id=$2 RETURNING *',
          [
            id,
            actor.companyId,
            patch.name ?? null,
            patch.value ?? null,
            patch.currency ?? null,
            patch.probabilityBasisPoints ?? null,
            patch.expectedCloseDate ?? null,
            actor.employeeId,
          ],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'Opportunity update failed');
      await evidence(tx, 'opportunity.updated', actor, id, row.version, correlationId, {
        version: row.version,
      });
      return dto(row);
    });
  }
  public async transitionOpportunity(
    id: string,
    status: OpportunityDto['status'],
    reason: string,
    expectedVersion: number,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const secured = recordScopeSql(scopes, anchors, actor, 'o', 3);
      const current = (
        await tx.query<OpportunityRow>(
          `SELECT o.* FROM opportunities o WHERE o.id=$1 AND o.tenant_id=$2 AND o.deleted_at IS NULL AND ${secured.sql} FOR UPDATE`,
          [id, actor.companyId, ...secured.values],
        )
      ).rows[0];
      if (!current) throw new DomainError('not_found', 'Opportunity not found');
      if (current.version !== expectedVersion)
        throw new DomainError('conflict', 'Opportunity version conflict');
      assertOpportunityTransition(current.status, status);
      await tx.query(
        'INSERT INTO opportunity_lifecycle_history(tenant_id,opportunity_id,from_status,to_status,actor_id,reason) VALUES($1,$2,$3,$4,$5,$6)',
        [actor.companyId, id, current.status, status, actor.employeeId, reason],
      );
      const row = (
        await tx.query<OpportunityRow>(
          'UPDATE opportunities SET status=$3,version=version+1,updated_at=now(),updated_by=$4 WHERE id=$1 AND tenant_id=$2 RETURNING *',
          [id, actor.companyId, status, actor.employeeId],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'Opportunity transition failed');
      await evidence(tx, 'opportunity.transitioned', actor, id, row.version, correlationId, {
        from: current.status,
        to: status,
        reason,
      });
      return dto(row);
    });
  }
  public async submitCtr(
    versionId: string,
    expectedVersion: number,
    idempotencyKey: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const identity = commandIdentity('CTR_SUBMIT', versionId, actor, { expectedVersion });
      const row = (
        await tx.query<{
          id: string;
          ctr_id: string;
          version: number;
          status: string;
          requirements: JsonObject;
          title: string;
          opportunity_id: string;
        }>(
          'SELECT v.*,c.opportunity_id FROM ctr_versions v JOIN ctrs c ON c.id=v.ctr_id AND c.tenant_id=v.tenant_id WHERE v.id=$1 AND v.tenant_id=$2 FOR UPDATE',
          [versionId, actor.companyId],
        )
      ).rows[0];
      if (!row) throw new DomainError('not_found', 'CTR version not found');
      await this.requireOpportunityScope(tx, row.opportunity_id, actor, scopes, anchors);
      const retained = await replayCommand(tx, actor.companyId, idempotencyKey, identity);
      if (retained) return retained;
      if (row.version !== expectedVersion || row.status !== 'DRAFT')
        throw new DomainError('conflict', 'CTR version cannot be submitted');
      const attachments = (
        await tx.query<{ attachment_id: string }>(
          'SELECT attachment_id FROM ctr_attachment_links WHERE tenant_id=$1 AND ctr_version_id=$2 ORDER BY attachment_id',
          [actor.companyId, versionId],
        )
      ).rows.map((item) => item.attachment_id);
      const hash = createHash('sha256')
        .update(canonicalize({ title: row.title, requirements: row.requirements, attachments }))
        .digest('hex');
      const payload = {
        id: row.id,
        ctrId: row.ctr_id,
        version: row.version,
        status: 'SUBMITTED',
        snapshotHash: hash,
      };
      await tx.query(
        "UPDATE ctr_versions SET status='SUBMITTED',snapshot_hash=$3,submitted_at=now() WHERE id=$1 AND tenant_id=$2",
        [versionId, actor.companyId, hash],
      );
      await retainCommand(tx, actor.companyId, idempotencyKey, identity, payload);
      await evidence(
        tx,
        'ctr.submitted',
        actor,
        row.ctr_id,
        row.version,
        correlationId,
        payload,
        'ctr',
      );
      return payload;
    });
  }

  private async requireOpportunityScope(
    tx: SqlClient,
    opportunityId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<OpportunityRow> {
    const secured = recordScopeSql(scopes, anchors, actor, 'o', 3);
    const row = (
      await tx.query<OpportunityRow>(
        `SELECT o.* FROM opportunities o WHERE o.id=$1 AND o.tenant_id=$2 AND o.deleted_at IS NULL AND ${secured.sql} FOR UPDATE`,
        [opportunityId, actor.companyId, ...secured.values],
      )
    ).rows[0];
    if (!row) throw new DomainError('not_found', 'Commercial subject not found');
    return row;
  }

  private async requireApprovedCtrPin(
    tx: SqlClient,
    ctrVersionId: string,
    opportunityId: string,
    tenantId: string,
  ) {
    const row = (
      await tx.query<{ status: string; opportunity_id: string }>(
        `SELECT v.status,c.opportunity_id FROM ctr_versions v JOIN ctrs c ON c.id=v.ctr_id AND c.tenant_id=v.tenant_id WHERE v.id=$1 AND v.tenant_id=$2`,
        [ctrVersionId, tenantId],
      )
    ).rows[0];
    if (row?.opportunity_id !== opportunityId)
      throw new DomainError(
        'invalid_request',
        'Technical demand must belong to the same opportunity',
      );
    if (row.status !== 'APPROVED')
      throw new DomainError(
        'conflict',
        'A final technical solution requires approved technical demand',
      );
  }

  public async createCtr(
    input: { opportunityId: string; code: string; title: string; requirements: JsonObject },
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      await this.requireOpportunityScope(tx, input.opportunityId, actor, scopes, anchors);
      const root = (
        await tx.query<{ id: string }>(
          'INSERT INTO ctrs(tenant_id,opportunity_id,code,created_by) VALUES($1,$2,$3,$4) RETURNING id',
          [actor.companyId, input.opportunityId, input.code, actor.employeeId],
        )
      ).rows[0];
      if (!root) throw new DomainError('conflict', 'CTR could not be created');
      const result = (
        await tx.query<JsonObject>(
          'INSERT INTO ctr_versions(tenant_id,ctr_id,version,title,requirements,created_by) VALUES($1,$2,1,$3,$4,$5) RETURNING id,ctr_id AS "ctrId",version,status,title,requirements,submitted_at AS "submittedAt",snapshot_hash AS "snapshotHash",created_at AS "createdAt"',
          [actor.companyId, root.id, input.title, input.requirements, actor.employeeId],
        )
      ).rows[0];
      if (!result) throw new DomainError('conflict', 'CTR version could not be created');
      await evidence(tx, 'ctr.created', actor, root.id, 1, correlationId, result, 'ctr');
      return result;
    });
  }

  public async listCtrs(
    opportunityId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<readonly CtrVersionDto[]> {
    return this.db.transaction(async (tx) => {
      await this.requireOpportunityScope(tx, opportunityId, actor, scopes, anchors);
      return (
        await tx.query<CtrVersionDto>(
          `SELECT v.id,v.ctr_id AS "ctrId",c.opportunity_id AS "opportunityId",c.code,v.version,v.status,v.title,v.requirements,v.submitted_at AS "submittedAt",v.snapshot_hash AS "snapshotHash",v.created_at AS "createdAt",
           (SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.decided_at),'[]'::jsonb) FROM ctr_approvals a WHERE a.tenant_id=v.tenant_id AND a.ctr_version_id=v.id) approvals,
           (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.linked_at),'[]'::jsonb) FROM ctr_attachment_links l WHERE l.tenant_id=v.tenant_id AND l.ctr_version_id=v.id) attachments
           FROM ctr_versions v JOIN ctrs c ON c.id=v.ctr_id AND c.tenant_id=v.tenant_id WHERE v.tenant_id=$1 AND c.opportunity_id=$2 ORDER BY v.version DESC`,
          [actor.companyId, opportunityId],
        )
      ).rows;
    });
  }

  public async listTechnicalSolutions(
    opportunityId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<readonly TechnicalSolutionRevisionDto[]> {
    return this.db.transaction(async (tx) => {
      await this.requireOpportunityScope(tx, opportunityId, actor, scopes, anchors);
      return (
        await tx.query<TechnicalSolutionRevisionDto>(
          `SELECT r.id,s.id AS "technicalSolutionId",s.opportunity_id AS "opportunityId",s.code,r.revision,r.status,r.ctr_version_id AS "ctrVersionId",r.specification,r.assumptions,r.created_at AS "createdAt"
           FROM technical_solution_revisions r JOIN technical_solutions s ON s.id=r.technical_solution_id AND s.tenant_id=r.tenant_id
           WHERE r.tenant_id=$1 AND s.opportunity_id=$2 AND s.deleted_at IS NULL ORDER BY s.code,r.revision DESC`,
          [actor.companyId, opportunityId],
        )
      ).rows;
    });
  }

  /** Minimal, opportunity-scoped approved CTR versions used to validate quote preparation. */
  public async listQuotePreparationCtrs(
    opportunityId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<readonly JsonObject[]> {
    const secured = recordScopeSql(scopes, anchors, actor, 'o', 3);
    return (
      await this.db.query<JsonObject>(
        `SELECT v.id,c.opportunity_id AS "opportunityId",v.version,v.status
         FROM ctr_versions v
         JOIN ctrs c ON c.id=v.ctr_id AND c.tenant_id=v.tenant_id
         JOIN opportunities o ON o.id=c.opportunity_id AND o.tenant_id=c.tenant_id
         WHERE c.opportunity_id=$1 AND o.tenant_id=$2 AND o.deleted_at IS NULL
           AND v.status='APPROVED' AND ${secured.sql}
         ORDER BY c.code,v.version DESC`,
        [opportunityId, actor.companyId, ...secured.values],
      )
    ).rows;
  }

  public async createCtrVersion(
    ctrId: string,
    input: { title: string; requirements: JsonObject },
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const root = (
        await tx.query<{ opportunity_id: string }>(
          'SELECT opportunity_id FROM ctrs WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
          [ctrId, actor.companyId],
        )
      ).rows[0];
      if (!root) throw new DomainError('not_found', 'CTR not found');
      await this.requireOpportunityScope(tx, root.opportunity_id, actor, scopes, anchors);
      const result = (
        await tx.query<JsonObject>(
          'INSERT INTO ctr_versions(tenant_id,ctr_id,version,title,requirements,created_by) SELECT $1,$2,coalesce(max(version),0)+1,$3,$4,$5 FROM ctr_versions WHERE tenant_id=$1 AND ctr_id=$2 RETURNING id,ctr_id AS "ctrId",version,status,title,requirements,submitted_at AS "submittedAt",snapshot_hash AS "snapshotHash",created_at AS "createdAt"',
          [actor.companyId, ctrId, input.title, input.requirements, actor.employeeId],
        )
      ).rows[0];
      if (!result) throw new DomainError('conflict', 'CTR version could not be created');
      await evidence(
        tx,
        'ctr.version-created',
        actor,
        ctrId,
        Number(result.version),
        correlationId,
        result,
        'ctr',
      );
      return result;
    });
  }

  public async linkCtrAttachment(
    versionId: string,
    attachmentId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const subject = (
        await tx.query<{ ctr_id: string; opportunity_id: string; version: number; status: string }>(
          'SELECT v.ctr_id,c.opportunity_id,v.version,v.status FROM ctr_versions v JOIN ctrs c ON c.id=v.ctr_id AND c.tenant_id=v.tenant_id WHERE v.id=$1 AND v.tenant_id=$2 FOR UPDATE OF v',
          [versionId, actor.companyId],
        )
      ).rows[0];
      if (!subject) throw new DomainError('not_found', 'CTR version not found');
      await this.requireOpportunityScope(tx, subject.opportunity_id, actor, scopes, anchors);
      if (subject.status !== 'DRAFT')
        throw new DomainError('conflict', 'Submitted CTR attachment set is immutable');
      const result = (
        await tx.query<JsonObject>(
          'INSERT INTO ctr_attachment_links(tenant_id,ctr_version_id,attachment_id,linked_by) VALUES($1,$2,$3,$4) RETURNING id,ctr_version_id AS "ctrVersionId",attachment_id AS "attachmentId",linked_by AS "linkedBy",linked_at AS "linkedAt"',
          [actor.companyId, versionId, attachmentId, actor.employeeId],
        )
      ).rows[0];
      if (!result) throw new DomainError('conflict', 'CTR attachment could not be linked');
      await evidence(
        tx,
        'ctr.attachment-linked',
        actor,
        subject.ctr_id,
        subject.version,
        correlationId,
        result,
        'ctr',
      );
      return result;
    });
  }

  public async approveCtr(
    versionId: string,
    decision: 'APPROVED' | 'REJECTED',
    reason: string,
    idempotencyKey: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const identity = commandIdentity('CTR_APPROVE', versionId, actor, { decision, reason });
      const row = (
        await tx.query<{ ctr_id: string; opportunity_id: string; version: number }>(
          "SELECT v.ctr_id,c.opportunity_id,v.version FROM ctr_versions v JOIN ctrs c ON c.id=v.ctr_id AND c.tenant_id=v.tenant_id WHERE v.id=$1 AND v.tenant_id=$2 AND v.status='SUBMITTED' FOR UPDATE",
          [versionId, actor.companyId],
        )
      ).rows[0];
      if (!row) throw new DomainError('not_found', 'CTR version not found');
      await this.requireOpportunityScope(tx, row.opportunity_id, actor, scopes, anchors);
      const retained = await replayCommand(tx, actor.companyId, idempotencyKey, identity);
      if (retained) return retained;
      await tx.query(
        'INSERT INTO ctr_approvals(tenant_id,ctr_version_id,decision,approver_id,reason,idempotency_key) VALUES($1,$2,$3,$4,$5,$6)',
        [actor.companyId, versionId, decision, actor.employeeId, reason, idempotencyKey],
      );
      await tx.query('UPDATE ctr_versions SET status=$3 WHERE id=$1 AND tenant_id=$2', [
        versionId,
        actor.companyId,
        decision,
      ]);
      const result = { id: versionId, ctrId: row.ctr_id, version: row.version, status: decision };
      await retainCommand(tx, actor.companyId, idempotencyKey, identity, result);
      await evidence(
        tx,
        'ctr.decided',
        actor,
        row.ctr_id,
        row.version,
        correlationId,
        result,
        'ctr',
      );
      return result;
    });
  }

  // U3-COM-2（ADR-0015）：fastify 技术方案详情只读（additive）；谓词与
  // listCommercialView('solutions') 同口径（opportunity join + recordScopeSql('o')）。
  public async findTechnicalSolutionRevision(
    id: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<JsonObject | null> {
    const secured = recordScopeSql(scopes, anchors, actor, 'o', 2);
    const row = (
      await this.db.query<JsonObject>(
        `SELECT r.id,s.id AS "technicalSolutionId",s.opportunity_id AS "opportunityId",s.code,r.revision,r.status,r.ctr_version_id AS "ctrVersionId",r.specification,r.assumptions,r.created_at AS "createdAt"
         FROM technical_solution_revisions r JOIN technical_solutions s ON s.id=r.technical_solution_id AND s.tenant_id=r.tenant_id JOIN opportunities o ON o.id=s.opportunity_id AND o.tenant_id=s.tenant_id
         WHERE r.id=$1 AND o.tenant_id=$2 AND o.deleted_at IS NULL AND ${secured.sql}`,
        [id, actor.companyId, ...secured.values],
      )
    ).rows[0];
    return row ?? null;
  }
  // U3-COM-3（ADR-0015）：报价列表 keyset cursor 分页只读（additive）；排序键与
  // listCommercialView('quotes') 的 ORDER BY 1（r.id）DESC 一致，行为守恒。
  public async listQuotePage(
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    filter: QuotePageFilter,
  ): Promise<QuotePage> {
    const secured = recordScopeSql(scopes, anchors, actor, 'o', 2);
    const values: unknown[] = [actor.companyId, ...secured.values];
    const add = (value: unknown): string => {
      values.push(value);
      return `$${String(values.length)}`;
    };
    const clauses = ['o.tenant_id=$1', 'o.deleted_at IS NULL', secured.sql];
    if (filter.status) clauses.push(`r.status=${add(filter.status)}`);
    if (filter.cursor) {
      const parameter = add(filter.cursor);
      clauses.push(
        `r.id<(SELECT x.id FROM quote_revisions x WHERE x.tenant_id=$1 AND x.id=${parameter}::uuid)`,
      );
    }
    const limit = Math.min(Math.max(filter.limit, 1), 100);
    values.push(limit + 1);
    const rows = (
      await this.db.query<JsonObject>(
        `${QUOTES_VIEW_SELECT} WHERE ${clauses.join(' AND ')} ORDER BY r.id DESC LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    return {
      items: rows.slice(0, limit),
      nextCursor: rows.length > limit ? ((rows[limit - 1] as { id?: string }).id ?? null) : null,
    };
  }
  public findIssuedQuoteCustomerPrint(
    revisionId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ) {
    return findIssuedQuoteCustomerPrint(this.db, revisionId, actor, scopes, anchors);
  }

  // U3-COM-3（ADR-0015）：报价修订详情只读（additive；谓词与视图轨同口径）。
  public async findQuoteRevision(
    id: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<JsonObject | null> {
    // The query binds revision id and tenant id before the scope predicate, so SELF
    // begins at $3 (the companion list query has only one fixed binding).
    const secured = recordScopeSql(scopes, anchors, actor, 'o', 3);
    const row = (
      await this.db.query<JsonObject>(
        `${QUOTES_VIEW_SELECT} WHERE r.id=$1 AND o.tenant_id=$2 AND o.deleted_at IS NULL AND ${secured.sql}`,
        [id, actor.companyId, ...secured.values],
      )
    ).rows[0];
    return row ?? null;
  }
  // U3-COM-5（ADR-0015）：CTR 详情只读（additive）——根信息 + 全部版本行（视图同口径）。
  public async findCtr(
    id: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<JsonObject | null> {
    const secured = recordScopeSql(scopes, anchors, actor, 'o', 2);
    const root = (
      await this.db.query<{ id: string; opportunity_id: string; code: string }>(
        'SELECT c.id,c.opportunity_id,c.code FROM ctrs c WHERE c.id=$1 AND c.tenant_id=$2 AND c.deleted_at IS NULL',
        [id, actor.companyId],
      )
    ).rows[0];
    if (!root) return null;
    const versions = (
      await this.db.query<JsonObject>(
        `${CTRS_VIEW_SELECT} WHERE c.id=$1 AND o.tenant_id=$2 AND o.deleted_at IS NULL AND ${secured.sql} ORDER BY v.version DESC`,
        [id, actor.companyId, ...secured.values],
      )
    ).rows;
    return {
      id: root.id,
      opportunityId: root.opportunity_id,
      code: root.code,
      versions,
    };
  }
  // U3-COM-6（ADR-0015）：定义详情只读（additive）——根信息 + 全部版本行。
  // scopes 保留签名一致性（与 listDefinitions 同构）；tenant 隔离由 company 谓词承担。
  public findDefinition(
    kind: 'cost' | 'policy',
    id: string,
    actor: Actor,
    scopes: readonly DataScope[],
  ): Promise<JsonObject | null>;
  public async findDefinition(
    kind: 'cost' | 'policy',
    id: string,
    actor: Actor,
  ): Promise<JsonObject | null> {
    const rootTable = kind === 'cost' ? 'cost_models' : 'sales_policies',
      versionTable = kind === 'cost' ? 'cost_model_versions' : 'sales_policy_versions',
      fk = kind === 'cost' ? 'cost_model_id' : 'sales_policy_id',
      currency = kind === 'cost' ? ',v.currency' : '';
    const root = (
      await this.db.query<{ id: string; code: string; name: string }>(
        `SELECT d.id,d.code,d.name FROM ${rootTable} d WHERE d.id=$1 AND d.tenant_id=$2 AND d.deleted_at IS NULL`,
        [id, actor.companyId],
      )
    ).rows[0];
    if (!root) return null;
    const versions = (
      await this.db.query<JsonObject>(
        `SELECT v.id,d.id AS "definitionId",d.code,d.name,v.version,v.status${currency},v.rules,v.published_at AS "publishedAt",v.created_at AS "createdAt" FROM ${versionTable} v JOIN ${rootTable} d ON d.id=v.${fk} AND d.tenant_id=v.tenant_id WHERE v.tenant_id=$1 AND d.id=$2 AND d.deleted_at IS NULL ORDER BY v.version DESC`,
        [actor.companyId, id],
      )
    ).rows;
    return {
      id: root.id,
      code: root.code,
      name: root.name,
      versions,
    };
  }
  public async createTechnicalSolution(
    input: {
      opportunityId: string;
      code: string;
      ctrVersionId: string;
      specification: JsonObject;
      assumptions: readonly string[];
      final: boolean;
    },
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      await this.requireOpportunityScope(tx, input.opportunityId, actor, scopes, anchors);
      if (input.specification.fieldProject !== undefined) await requireFieldQuotePilot(tx, actor);
      if (input.final)
        await this.requireApprovedCtrPin(
          tx,
          input.ctrVersionId,
          input.opportunityId,
          actor.companyId,
        );
      const root = (
        await tx.query<{ id: string }>(
          'INSERT INTO technical_solutions(tenant_id,opportunity_id,code,created_by) VALUES($1,$2,$3,$4) RETURNING id',
          [actor.companyId, input.opportunityId, input.code, actor.employeeId],
        )
      ).rows[0];
      if (!root) throw new DomainError('conflict', 'Solution could not be created');
      const result = (
        await tx.query<JsonObject>(
          'INSERT INTO technical_solution_revisions(tenant_id,technical_solution_id,revision,status,ctr_version_id,specification,assumptions,created_by) VALUES($1,$2,1,$3,$4,$5,$6,$7) RETURNING id,technical_solution_id AS "technicalSolutionId",revision,status,ctr_version_id AS "ctrVersionId",specification,assumptions,created_at AS "createdAt"',
          [
            actor.companyId,
            root.id,
            input.final ? 'FINAL' : 'DRAFT',
            input.ctrVersionId,
            input.specification,
            JSON.stringify(input.assumptions),
            actor.employeeId,
          ],
        )
      ).rows[0];
      if (!result) throw new DomainError('conflict', 'Solution revision could not be created');
      await evidence(
        tx,
        'technical-solution.created',
        actor,
        root.id,
        1,
        correlationId,
        result,
        'technical-solution',
      );
      return result;
    });
  }

  public async createTechnicalSolutionRevision(
    technicalSolutionId: string,
    input: {
      ctrVersionId: string;
      specification: JsonObject;
      assumptions: readonly string[];
      final: boolean;
    },
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const root = (
        await tx.query<{ opportunity_id: string }>(
          'SELECT opportunity_id FROM technical_solutions WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE',
          [technicalSolutionId, actor.companyId],
        )
      ).rows[0];
      if (!root) throw new DomainError('not_found', 'Technical solution not found');
      await this.requireOpportunityScope(tx, root.opportunity_id, actor, scopes, anchors);
      if (input.specification.fieldProject !== undefined) await requireFieldQuotePilot(tx, actor);
      if (input.final)
        await this.requireApprovedCtrPin(
          tx,
          input.ctrVersionId,
          root.opportunity_id,
          actor.companyId,
        );
      const result = (
        await tx.query<JsonObject>(
          'INSERT INTO technical_solution_revisions(tenant_id,technical_solution_id,revision,status,ctr_version_id,specification,assumptions,created_by) SELECT $1,$2,coalesce(max(revision),0)+1,$3,$4,$5,$6,$7 FROM technical_solution_revisions WHERE tenant_id=$1 AND technical_solution_id=$2 RETURNING id,technical_solution_id AS "technicalSolutionId",revision,status,ctr_version_id AS "ctrVersionId",specification,assumptions,created_at AS "createdAt"',
          [
            actor.companyId,
            technicalSolutionId,
            input.final ? 'FINAL' : 'DRAFT',
            input.ctrVersionId,
            input.specification,
            JSON.stringify(input.assumptions),
            actor.employeeId,
          ],
        )
      ).rows[0];
      if (!result) throw new DomainError('conflict', 'Solution revision could not be created');
      await evidence(
        tx,
        'technical-solution.revision-created',
        actor,
        technicalSolutionId,
        Number(result.revision),
        correlationId,
        result,
        'technical-solution',
      );
      return result;
    });
  }

  public async createDefinition(
    kind: 'cost' | 'policy',
    input: {
      code: string;
      name: string;
      currency?: string;
      rules: readonly unknown[];
      publish: boolean;
    },
    actor: Actor,
    scopes: readonly DataScope[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      if (!scopes.includes('COMPANY'))
        throw new DomainError('forbidden', 'Commercial definitions require company scope');
      const employee = (
        await tx.query<{ active: boolean }>(
          'SELECT active FROM employees WHERE id=$1 AND company_id=$2 FOR UPDATE',
          [actor.employeeId, actor.companyId],
        )
      ).rows[0];
      if (!employee?.active) throw new DomainError('forbidden', 'Active employee required');
      const rootTable = kind === 'cost' ? 'cost_models' : 'sales_policies',
        versionTable = kind === 'cost' ? 'cost_model_versions' : 'sales_policy_versions',
        fk = kind === 'cost' ? 'cost_model_id' : 'sales_policy_id';
      const root = (
        await tx.query<{ id: string }>(
          `INSERT INTO ${rootTable}(tenant_id,code,name,created_by) VALUES($1,$2,$3,$4) RETURNING id`,
          [actor.companyId, input.code, input.name, actor.employeeId],
        )
      ).rows[0];
      if (!root) throw new DomainError('conflict', 'Definition could not be created');
      const status = input.publish ? 'PUBLISHED' : 'DRAFT';
      const columns =
        kind === 'cost'
          ? `tenant_id,${fk},version,status,currency,rules,published_at,created_by`
          : `tenant_id,${fk},version,status,rules,published_at,created_by`;
      const params =
        kind === 'cost'
          ? [
              actor.companyId,
              root.id,
              status,
              input.currency,
              JSON.stringify(input.rules),
              actor.employeeId,
            ]
          : [actor.companyId, root.id, status, JSON.stringify(input.rules), actor.employeeId];
      const values =
        kind === 'cost'
          ? "$1,$2,1,$3::definition_status,$4,$5,CASE WHEN $3::text='PUBLISHED' THEN now() END,$6"
          : "$1,$2,1,$3::definition_status,$4,CASE WHEN $3::text='PUBLISHED' THEN now() END,$5";
      const result = (
        await tx.query<JsonObject>(
          `INSERT INTO ${versionTable}(${columns}) VALUES(${values}) RETURNING id,version,status,rules,published_at AS "publishedAt"`,
          params,
        )
      ).rows[0];
      if (!result) throw new DomainError('conflict', 'Version could not be created');
      await evidence(
        tx,
        `${kind}.definition.created`,
        actor,
        root.id,
        1,
        correlationId,
        result,
        kind === 'cost' ? 'cost-model' : 'sales-policy',
      );
      return result;
    });
  }

  public async createDefinitionVersion(
    kind: 'cost' | 'policy',
    definitionId: string,
    input: { currency?: string; rules: readonly unknown[]; publish: boolean },
    actor: Actor,
    scopes: readonly DataScope[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      if (!scopes.includes('COMPANY'))
        throw new DomainError('forbidden', 'Commercial definitions require company scope');
      const rootTable = kind === 'cost' ? 'cost_models' : 'sales_policies',
        versionTable = kind === 'cost' ? 'cost_model_versions' : 'sales_policy_versions',
        fk = kind === 'cost' ? 'cost_model_id' : 'sales_policy_id';
      const root = (
        await tx.query<{ id: string }>(
          `SELECT id FROM ${rootTable} WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE`,
          [definitionId, actor.companyId],
        )
      ).rows[0];
      if (!root) throw new DomainError('not_found', 'Definition not found');
      const employee = (
        await tx.query<{ active: boolean }>(
          'SELECT active FROM employees WHERE id=$1 AND company_id=$2',
          [actor.employeeId, actor.companyId],
        )
      ).rows[0];
      if (!employee?.active) throw new DomainError('forbidden', 'Active employee required');
      const status = input.publish ? 'PUBLISHED' : 'DRAFT';
      const sql =
        kind === 'cost'
          ? `INSERT INTO ${versionTable}(tenant_id,${fk},version,status,currency,rules,published_at,created_by) SELECT $1,$2,coalesce(max(version),0)+1,$3::definition_status,$4,$5,CASE WHEN $3::text='PUBLISHED' THEN now() END,$6 FROM ${versionTable} WHERE tenant_id=$1 AND ${fk}=$2 RETURNING id,version,status,currency,rules,published_at AS "publishedAt"`
          : `INSERT INTO ${versionTable}(tenant_id,${fk},version,status,rules,published_at,created_by) SELECT $1,$2,coalesce(max(version),0)+1,$3::definition_status,$4,CASE WHEN $3::text='PUBLISHED' THEN now() END,$5 FROM ${versionTable} WHERE tenant_id=$1 AND ${fk}=$2 RETURNING id,version,status,rules,published_at AS "publishedAt"`;
      const params =
        kind === 'cost'
          ? [
              actor.companyId,
              definitionId,
              status,
              input.currency,
              JSON.stringify(input.rules),
              actor.employeeId,
            ]
          : [actor.companyId, definitionId, status, JSON.stringify(input.rules), actor.employeeId];
      const result = (await tx.query<JsonObject>(sql, params)).rows[0];
      if (!result) throw new DomainError('conflict', 'Definition version could not be created');
      await evidence(
        tx,
        `${kind}.definition.version-created`,
        actor,
        definitionId,
        Number(result.version),
        correlationId,
        result,
        kind === 'cost' ? 'cost-model' : 'sales-policy',
      );
      return result;
    });
  }

  public async evaluateCost(
    input: CostEngineInput & {
      technicalSolutionRevisionId: string;
      idempotencyKey: string;
      projectPrices?: JsonObject;
    },
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      if (Object.hasOwn(input.context, FIELD_COST_CONTEXT))
        throw new DomainError('invalid_request', '场地成本证据须由项目核算生成');
      if (
        Object.hasOwn(input.context, 'standardQuote') ||
        input.context.sourceType === 'SPECIFICATION_MATRIX' ||
        Object.hasOwn(input.context, 'costMatrixCalculationId')
      )
        throw new DomainError('invalid_request', '规格矩阵报价范围须由矩阵转换生成');
      const identity = commandIdentity('COST_EVALUATE', input.technicalSolutionRevisionId, actor, {
        modelVersionId: input.modelVersionId,
        technicalSolutionRevisionId: input.technicalSolutionRevisionId,
        currency: input.currency,
        lines: input.lines,
        context: input.context,
        ...(input.projectPrices === undefined ? {} : { projectPrices: input.projectPrices }),
      });
      const solution = (
        await tx.query<{ opportunity_id: string; specification: JsonObject }>(
          "SELECT s.opportunity_id,r.specification FROM technical_solution_revisions r JOIN technical_solutions s ON s.id=r.technical_solution_id AND s.tenant_id=r.tenant_id WHERE r.id=$1 AND r.tenant_id=$2 AND r.status='FINAL' FOR UPDATE OF r",
          [input.technicalSolutionRevisionId, actor.companyId],
        )
      ).rows[0];
      if (!solution) throw new DomainError('not_found', 'Final technical solution not found');
      await this.requireOpportunityScope(tx, solution.opportunity_id, actor, scopes, anchors);
      if (input.projectPrices !== undefined) await requireFieldQuotePilot(tx, actor);
      if (input.projectPrices === undefined && solution.specification.fieldProject !== undefined)
        throw new DomainError('invalid_request', '场地方案须先核算项目整单成本');
      const retained = await replayCommand(tx, actor.companyId, input.idempotencyKey, identity);
      if (retained) return retained;
      const model = (
        await tx.query<{ rules: CostRule[]; currency: string }>(
          "SELECT rules,currency FROM cost_model_versions WHERE id=$1 AND tenant_id=$2 AND status='PUBLISHED'",
          [input.modelVersionId, actor.companyId],
        )
      ).rows[0];
      if (!model) throw new DomainError('not_found', 'Published cost model not found');
      if (model.currency !== input.currency)
        throw new DomainError('invalid_request', 'Cost model currency does not match input');
      const engineInput: CostEngineInput =
        input.projectPrices === undefined
          ? {
              modelVersionId: input.modelVersionId,
              currency: input.currency,
              lines: input.lines,
              context: input.context,
            }
          : fieldProjectEngineInput(
              input.modelVersionId,
              solution.specification,
              input.projectPrices,
            );
      const calculated = calculateCost(engineInput, model.rules);
      if (input.projectPrices !== undefined && Number(calculated.total) <= 0)
        throw new DomainError('invalid_request', '项目整单成本必须大于零');
      const hash = createHash('sha256').update(canonicalize(engineInput)).digest('hex');
      const decision = (
        await tx.query<{ id: string; evaluated_at: string }>(
          'INSERT INTO cost_sheet_decisions(tenant_id,cost_model_version_id,technical_solution_revision_id,input_hash,canonical_input,currency,subtotal,total,trace,evaluated_by,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id,evaluated_at',
          [
            actor.companyId,
            input.modelVersionId,
            input.technicalSolutionRevisionId,
            hash,
            engineInput,
            input.currency,
            calculated.subtotal,
            calculated.total,
            JSON.stringify(calculated.trace),
            actor.employeeId,
            input.idempotencyKey,
          ],
        )
      ).rows[0];
      if (!decision) throw new DomainError('conflict', 'Cost decision failed');
      for (const [i, line] of engineInput.lines.entries())
        await tx.query(
          'INSERT INTO cost_sheet_lines(tenant_id,decision_id,line_number,description,quantity,unit_code,unit_cost,total,applied_rule_versions) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [
            actor.companyId,
            decision.id,
            i + 1,
            line.description,
            line.quantity.value,
            line.quantity.unit,
            line.unitCost.amount,
            calculated.lines[i]?.total.amount ?? '0',
            JSON.stringify(calculated.trace),
          ],
        );
      const result = {
        ...calculated,
        id: decision.id,
        inputHash: hash,
        evaluatedAt: isoTimestamp(decision.evaluated_at),
      };
      await retainCommand(tx, actor.companyId, input.idempotencyKey, identity, result);
      await evidence(
        tx,
        'cost.evaluated',
        actor,
        decision.id,
        1,
        correlationId,
        result,
        'cost-decision',
      );
      return result;
    });
  }

  public async evaluatePolicy(
    input: {
      policyVersionId: string;
      costDecisionId: string;
      context: JsonObject;
      idempotencyKey: string;
    },
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
    quoteTerms?: {
      discount: string;
      lines: readonly {
        description?: string;
        quantity: string;
        unitCode?: string;
        unitPrice: string;
      }[];
    },
  ) {
    return this.db.transaction(async (tx) => {
      const costSubject = (
        await tx.query<{
          opportunity_id: string;
          canonical_input: JsonObject;
          matrix_calculation_id: string | null;
        }>(
          'SELECT s.opportunity_id,d.canonical_input,(SELECT mc.id FROM cost_matrix_calculations mc WHERE mc.tenant_id=d.tenant_id AND mc.cost_decision_id=d.id) AS matrix_calculation_id FROM cost_sheet_decisions d JOIN technical_solution_revisions r ON r.id=d.technical_solution_revision_id AND r.tenant_id=d.tenant_id JOIN technical_solutions s ON s.id=r.technical_solution_id AND s.tenant_id=r.tenant_id WHERE d.id=$1 AND d.tenant_id=$2 FOR UPDATE OF d',
          [input.costDecisionId, actor.companyId],
        )
      ).rows[0];
      if (!costSubject) throw new DomainError('not_found', 'Cost decision not found');
      await this.requireOpportunityScope(tx, costSubject.opportunity_id, actor, scopes, anchors);
      const fieldProject = frozenProjectScope(costSubject.canonical_input) !== undefined;
      if (fieldProject) await requireFieldQuotePilot(tx, actor);
      const costContext = costSubject.canonical_input.context;
      // Only new matrix decisions bind the sales rows. Preserve pre-existing command receipts.
      const identity = commandIdentity('POLICY_EVALUATE', input.costDecisionId, actor, {
        policyVersionId: input.policyVersionId,
        costDecisionId: input.costDecisionId,
        context: input.context,
        ...(costSubject.matrix_calculation_id &&
        quoteTerms &&
        typeof costContext === 'object' &&
        costContext !== null &&
        Object.hasOwn(costContext, 'standardQuote')
          ? { quoteTerms }
          : {}),
      });
      const retained = await replayCommand(tx, actor.companyId, input.idempotencyKey, identity);
      if (retained) return retained;
      const standardQuote = standardQuotePinForDecision(
        costSubject.canonical_input,
        costSubject.matrix_calculation_id,
      );
      if (standardQuote) {
        if (!quoteTerms) throw new DomainError('conflict', '矩阵成本须按冻结报价行评估销售政策');
        assertStandardQuoteLines(standardQuote, quoteTerms.lines);
      }
      const proposedEconomics = Object.fromEntries(
        ['marginBasisPoints', 'discountBasisPoints'].map((key) => [key, input.context[key]]),
      );
      if (
        !Number.isSafeInteger(proposedEconomics.marginBasisPoints) ||
        !Number.isSafeInteger(proposedEconomics.discountBasisPoints)
      )
        throw new DomainError(
          'invalid_request',
          'Policy evaluation requires integer margin and discount basis points',
        );
      const pinnedContext = costSubject.canonical_input.context,
        pinnedObject: Record<string, JsonObject[string]> = {};
      if (
        typeof pinnedContext === 'object' &&
        pinnedContext !== null &&
        !Array.isArray(pinnedContext)
      )
        for (const [key, value] of Object.entries(pinnedContext))
          if (key !== 'marginBasisPoints' && key !== 'discountBasisPoints')
            pinnedObject[key] = value;
      const context: JsonObject = {
        ...pinnedObject,
        ...proposedEconomics,
        ...(standardQuote && quoteTerms
          ? { matrixSalesTerms: matrixSalesTerms(quoteTerms.lines, quoteTerms.discount) }
          : {}),
      };
      const version = (
        await tx.query<{
          rules: {
            when: never;
            effect: {
              passed?: boolean;
              approvalRequired?: boolean;
              minimumMarginBasisPoints?: number;
              maximumDiscountBasisPoints?: number;
            };
            reason: string;
          }[];
        }>(
          "SELECT rules FROM sales_policy_versions WHERE id=$1 AND tenant_id=$2 AND status='PUBLISHED'",
          [input.policyVersionId, actor.companyId],
        )
      ).rows[0];
      if (!version) throw new DomainError('not_found', 'Published sales policy not found');
      let passed = true,
        approvalRequired = false,
        min: number | null = null,
        max: number | null = null;
      const reasons: string[] = [],
        trace: JsonObject[] = [];
      for (const [index, rule] of version.rules.entries()) {
        const matched = Boolean(evaluateCommercialRule(rule.when, context));
        if (matched) {
          passed = rule.effect.passed ?? passed;
          approvalRequired = rule.effect.approvalRequired ?? approvalRequired;
          min = rule.effect.minimumMarginBasisPoints ?? min;
          max = rule.effect.maximumDiscountBasisPoints ?? max;
          reasons.push(rule.reason);
        }
        trace.push({ rule: index, matched, reason: rule.reason });
      }
      approvalRequired = fieldQuoteApprovalRequired(fieldProject, approvalRequired);
      if (fieldProject) {
        const reason = '场地报价须经独立审批后签发';
        reasons.push(reason);
        trace.push({ rule: 'FIELD_QUOTE_APPROVAL', matched: true, reason });
      }
      const proposedMarginBasisPoints = Number(context.marginBasisPoints);
      const proposedDiscountBasisPoints = Number(context.discountBasisPoints);
      if (min !== null && proposedMarginBasisPoints < min) {
        passed = false;
        reasons.push('实际毛利率低于政策最低要求');
      }
      if (max !== null && proposedDiscountBasisPoints > max) {
        passed = false;
        reasons.push('实际折扣超过政策最高允许值');
      }
      const hash = createHash('sha256').update(canonicalize(context)).digest('hex');
      const row = (
        await tx.query<{ id: string; evaluated_at: string }>(
          'INSERT INTO sales_policy_evaluations(tenant_id,sales_policy_version_id,cost_decision_id,input_hash,canonical_input,passed,approval_required,minimum_margin_basis_points,maximum_discount_basis_points,reasons,trace,evaluated_by,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id,evaluated_at',
          [
            actor.companyId,
            input.policyVersionId,
            input.costDecisionId,
            hash,
            context,
            passed,
            approvalRequired,
            min,
            max,
            JSON.stringify(reasons),
            JSON.stringify(trace),
            actor.employeeId,
            input.idempotencyKey,
          ],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'Policy evaluation failed');
      const result = {
        id: row.id,
        policyVersionId: input.policyVersionId,
        inputHash: hash,
        passed,
        approvalRequired,
        minimumMarginBasisPoints: min,
        maximumDiscountBasisPoints: max,
        reasons,
        trace,
        evaluatedAt: isoTimestamp(row.evaluated_at),
      };
      await retainCommand(tx, actor.companyId, input.idempotencyKey, identity, result);
      await evidence(
        tx,
        'sales-policy.evaluated',
        actor,
        row.id,
        1,
        correlationId,
        result,
        'sales-policy-evaluation',
      );
      return result;
    });
  }

  /** Quote editor policy evaluation is quote:create scoped and derives economics from the pinned cost. */
  public async evaluateQuotePolicy(
    input: {
      policyVersionId: string;
      costDecisionId: string;
      discount: string;
      lines: readonly {
        description?: string;
        quantity: string;
        unitCode?: string;
        unitPrice: string;
      }[];
      idempotencyKey: string;
    },
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    const pin = await this.db.transaction(async (tx) => {
      const row = (
        await tx.query<{
          opportunity_id: string;
          cost_total: string;
          currency: string;
          revision_status: string;
          ctr_status: string;
        }>(
          `SELECT s.opportunity_id,d.total::text AS cost_total,d.currency,
              r.status AS revision_status,c.status AS ctr_status
         FROM cost_sheet_decisions d
         JOIN technical_solution_revisions r ON r.id=d.technical_solution_revision_id AND r.tenant_id=d.tenant_id
         JOIN technical_solutions s ON s.id=r.technical_solution_id AND s.tenant_id=r.tenant_id
         JOIN ctr_versions c ON c.id=r.ctr_version_id AND c.tenant_id=r.tenant_id
        WHERE d.id=$1 AND d.tenant_id=$2`,
          [input.costDecisionId, actor.companyId],
        )
      ).rows[0];
      if (!row) throw new DomainError('not_found', 'Cost decision not found');
      await this.requireOpportunityScope(tx, row.opportunity_id, actor, scopes, anchors);
      return row;
    });
    if (pin.revision_status !== 'FINAL' || pin.ctr_status !== 'APPROVED')
      throw new DomainError(
        'conflict',
        'Quote policy requires a final solution and approved technical demand',
      );
    let subtotal = '0';
    for (const line of input.lines)
      subtotal = addDecimal(subtotal, multiplyDecimal(line.quantity, line.unitPrice));
    const total = addDecimal(subtotal, `-${normalizeDecimal(input.discount)}`);
    if (Number(total) <= 0)
      throw new DomainError('invalid_request', 'Quote total must be greater than zero');
    const margin = addDecimal(total, `-${normalizeDecimal(pin.cost_total)}`);
    return this.evaluatePolicy(
      {
        policyVersionId: input.policyVersionId,
        costDecisionId: input.costDecisionId,
        context: {
          marginBasisPoints: calculateBasisPoints(margin, total),
          discountBasisPoints: calculateBasisPoints(normalizeDecimal(input.discount), subtotal),
        },
        idempotencyKey: input.idempotencyKey,
      },
      actor,
      scopes,
      anchors,
      correlationId,
      { lines: input.lines, discount: input.discount },
    );
  }

  public async createQuote(
    input: {
      quoteId?: string;
      fieldProject?: true;
      quoteNumber: string;
      opportunityId: string;
      ctrVersionId: string;
      technicalSolutionRevisionId: string;
      costDecisionId: string;
      policyVersionId: string;
      policyEvaluationId: string;
      currency: string;
      subtotal: string;
      discount: string;
      total: string;
      costTotal: string;
      margin: string;
      marginBasisPoints: number;
      validUntil: string;
      lines: readonly {
        description: string;
        quantity: string;
        unitCode: string;
        unitPrice: string;
        total: string;
      }[];
    },
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const serverSubtotal = validatedQuoteSubtotal(input.lines);
      const costPin = await requireQuoteCostPin(tx, actor, input, serverSubtotal);
      const serverTotal = addDecimal(serverSubtotal, `-${input.discount}`);
      const serverMargin = addDecimal(serverTotal, `-${costPin.total}`);
      const serverMarginBasisPoints = calculateBasisPoints(serverMargin, serverTotal);
      const serverDiscountBasisPoints = calculateBasisPoints(input.discount, serverSubtotal);
      if (
        normalizeDecimal(input.subtotal) !== serverSubtotal ||
        normalizeDecimal(input.total) !== serverTotal ||
        normalizeDecimal(input.costTotal) !== normalizeDecimal(costPin.total) ||
        normalizeDecimal(input.margin) !== serverMargin ||
        input.marginBasisPoints !== serverMarginBasisPoints
      )
        throw new DomainError('invalid_request', 'Quote totals or margin are inconsistent');
      const policyEvaluation = (
        await tx.query<{
          sales_policy_version_id: string;
          cost_decision_id: string;
          canonical_input: JsonObject;
          passed: boolean;
          minimum_margin_basis_points: number | null;
          maximum_discount_basis_points: number | null;
        }>(
          'SELECT sales_policy_version_id,cost_decision_id,canonical_input,passed,minimum_margin_basis_points,maximum_discount_basis_points FROM sales_policy_evaluations WHERE id=$1 AND tenant_id=$2',
          [input.policyEvaluationId, actor.companyId],
        )
      ).rows[0];
      assertQuotePolicyEvaluation(
        policyEvaluation,
        input,
        serverMarginBasisPoints,
        serverDiscountBasisPoints,
      );
      if (
        costPin.matrix_calculation_id &&
        policyEvaluation?.canonical_input.matrixSalesTerms !==
          matrixSalesTerms(input.lines, input.discount)
      )
        throw new DomainError('conflict', '矩阵报价售价或折扣已变化，请重新评估销售政策');
      const opportunity = await this.requireOpportunityScope(
        tx,
        input.opportunityId,
        actor,
        scopes,
        anchors,
      );
      const graphOpportunity = (
        await tx.query<{ opportunity_id: string }>(
          'SELECT s.opportunity_id FROM technical_solution_revisions r JOIN technical_solutions s ON s.id=r.technical_solution_id AND s.tenant_id=r.tenant_id WHERE r.id=$1 AND r.tenant_id=$2',
          [input.technicalSolutionRevisionId, actor.companyId],
        )
      ).rows[0];
      if (graphOpportunity?.opportunity_id !== input.opportunityId)
        throw new DomainError(
          'invalid_request',
          'Quote graph must belong to the quoted opportunity',
        );
      const snapshot = {
        id: opportunity.id,
        customerId: opportunity.customer_id,
        leadId: opportunity.lead_id,
        name: opportunity.name,
        status: opportunity.status,
        value: opportunity.value,
        currency: opportunity.currency,
        probabilityBasisPoints: opportunity.probability_basis_points,
        expectedCloseDate: opportunity.expected_close_date,
        version: opportunity.version,
      };
      const hash = createHash('sha256').update(canonicalize(snapshot)).digest('hex');
      const pinned = (
        await tx.query<{ id: string }>(
          'WITH inserted AS (INSERT INTO opportunity_snapshots(tenant_id,opportunity_id,version,snapshot,snapshot_hash,captured_by) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,opportunity_id,version) DO NOTHING RETURNING id) SELECT id FROM inserted UNION ALL SELECT id FROM opportunity_snapshots WHERE tenant_id=$1 AND opportunity_id=$2 AND version=$3 LIMIT 1',
          [
            actor.companyId,
            input.opportunityId,
            opportunity.version,
            snapshot,
            hash,
            actor.employeeId,
          ],
        )
      ).rows[0];
      if (!pinned) throw new DomainError('conflict', 'Opportunity snapshot failed');
      const quote = input.quoteId
        ? (
            await tx.query<{ id: string }>(
              'SELECT id FROM quotes WHERE id=$1 AND tenant_id=$2 AND opportunity_id=$3 AND deleted_at IS NULL FOR UPDATE',
              [input.quoteId, actor.companyId, input.opportunityId],
            )
          ).rows[0]
        : (
            await tx.query<{ id: string }>(
              'INSERT INTO quotes(tenant_id,quote_number,opportunity_id,created_by) VALUES($1,$2,$3,$4) RETURNING id',
              [actor.companyId, input.quoteNumber, input.opportunityId, actor.employeeId],
            )
          ).rows[0];
      if (!quote) throw new DomainError('conflict', 'Quote could not be created');
      if (input.quoteId)
        await requireQuoteKind(tx, quote.id, actor.companyId, input.fieldProject === true);
      const revision = (
        await tx.query<JsonObject>(
          'INSERT INTO quote_revisions(tenant_id,quote_id,revision,opportunity_version,opportunity_snapshot_id,ctr_version_id,technical_solution_revision_id,cost_decision_id,sales_policy_version_id,sales_policy_evaluation_id,currency,subtotal,discount,total,cost_total,margin,margin_basis_points,valid_until,created_by) SELECT $1,$2,coalesce(max(revision),0)+1,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18 FROM quote_revisions WHERE tenant_id=$1 AND quote_id=$2 RETURNING id,quote_id AS "quoteId",revision,status,opportunity_version AS "opportunityVersion",opportunity_snapshot_id AS "opportunitySnapshotId",ctr_version_id AS "ctrVersionId",technical_solution_revision_id AS "technicalSolutionRevisionId",cost_decision_id AS "costDecisionId",sales_policy_version_id AS "policyVersionId",sales_policy_evaluation_id AS "policyEvaluationId",currency,subtotal,discount,total,cost_total AS "costTotal",margin,margin_basis_points AS "marginBasisPoints",valid_until AS "validUntil",issued_at AS "issuedAt",created_at AS "createdAt"',
          [
            actor.companyId,
            quote.id,
            opportunity.version,
            pinned.id,
            input.ctrVersionId,
            input.technicalSolutionRevisionId,
            input.costDecisionId,
            input.policyVersionId,
            input.policyEvaluationId,
            input.currency,
            serverSubtotal,
            input.discount,
            serverTotal,
            costPin.total,
            serverMargin,
            serverMarginBasisPoints,
            input.validUntil,
            actor.employeeId,
          ],
        )
      ).rows[0];
      if (!revision) throw new DomainError('conflict', 'Quote revision could not be created');
      for (const [i, line] of input.lines.entries())
        await tx.query(
          'INSERT INTO quote_lines(tenant_id,quote_revision_id,line_number,description,quantity,unit_code,unit_price,total) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
          [
            actor.companyId,
            revision.id,
            i + 1,
            line.description,
            line.quantity,
            line.unitCode,
            line.unitPrice,
            line.total,
          ],
        );
      await evidence(
        tx,
        input.quoteId ? 'quote.revision-created' : 'quote.created',
        actor,
        quote.id,
        Number(revision.revision),
        correlationId,
        revision,
        'quote',
      );
      return revision;
    });
  }

  public async approveQuote(
    revisionId: string,
    decision: 'APPROVED' | 'REJECTED',
    reason: string,
    idempotencyKey: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const identity = commandIdentity('QUOTE_APPROVE', revisionId, actor, { decision, reason });
      const row = (
        await tx.query<{
          quote_id: string;
          revision: number;
          opportunity_id: string;
          status: string;
          approval_required: boolean;
          field_project: boolean;
          created_by: string;
        }>(
          "SELECT r.quote_id,r.revision,q.opportunity_id,r.status,r.created_by,spe.approval_required,(d.canonical_input->'context'->'fieldProject'->'scope' IS NOT NULL) AS field_project FROM quote_revisions r JOIN quotes q ON q.id=r.quote_id AND q.tenant_id=r.tenant_id JOIN sales_policy_evaluations spe ON spe.id=r.sales_policy_evaluation_id AND spe.tenant_id=r.tenant_id JOIN cost_sheet_decisions d ON d.id=r.cost_decision_id AND d.tenant_id=r.tenant_id WHERE r.id=$1 AND r.tenant_id=$2 FOR UPDATE OF r",
          [revisionId, actor.companyId],
        )
      ).rows[0];
      if (!row) throw new DomainError('not_found', 'Quote revision not found');
      await this.requireOpportunityScope(tx, row.opportunity_id, actor, scopes, anchors);
      if (row.field_project) await requireFieldQuotePilot(tx, actor);
      const retained = await replayCommand(tx, actor.companyId, idempotencyKey, identity);
      if (retained) return retained;
      if (!['DRAFT', 'PENDING_APPROVAL'].includes(row.status))
        throw new DomainError('conflict', 'Quote revision cannot be approved');
      if (decision === 'APPROVED') {
        requireFieldQuoteActorSeparation(
          row.field_project,
          { createdBy: row.created_by },
          actor.employeeId,
          'approve',
        );
        await assertRevisionCostBasis(tx, actor.companyId, revisionId);
      }
      await tx.query(
        'INSERT INTO quote_approvals(tenant_id,quote_revision_id,decision,approver_id,reason,idempotency_key) VALUES($1,$2,$3,$4,$5,$6)',
        [actor.companyId, revisionId, decision, actor.employeeId, reason, idempotencyKey],
      );
      await tx.query('UPDATE quote_revisions SET status=$3 WHERE id=$1 AND tenant_id=$2', [
        revisionId,
        actor.companyId,
        decision,
      ]);
      const result = {
        id: revisionId,
        quoteId: row.quote_id,
        revision: row.revision,
        status: decision,
      };
      await retainCommand(tx, actor.companyId, idempotencyKey, identity, result);
      await evidence(
        tx,
        'quote.decided',
        actor,
        row.quote_id,
        row.revision,
        correlationId,
        result,
        'quote',
      );
      return result;
    });
  }

  public async issueQuote(
    revisionId: string,
    idempotencyKey: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const identity = commandIdentity('QUOTE_ISSUE', revisionId, actor, {});
      const row = (
        await tx.query<{
          quote_id: string;
          revision: number;
          opportunity_id: string;
          status: string;
          approval_required: boolean;
          field_project: boolean;
          created_by: string;
        }>(
          "SELECT r.quote_id,r.revision,q.opportunity_id,r.status,r.created_by,spe.approval_required,(d.canonical_input->'context'->'fieldProject'->'scope' IS NOT NULL) AS field_project FROM quote_revisions r JOIN quotes q ON q.id=r.quote_id AND q.tenant_id=r.tenant_id JOIN sales_policy_evaluations spe ON spe.id=r.sales_policy_evaluation_id AND spe.tenant_id=r.tenant_id JOIN cost_sheet_decisions d ON d.id=r.cost_decision_id AND d.tenant_id=r.tenant_id WHERE r.id=$1 AND r.tenant_id=$2 FOR UPDATE OF r",
          [revisionId, actor.companyId],
        )
      ).rows[0];
      if (!row) throw new DomainError('not_found', 'Issuable quote revision not found');
      await this.requireOpportunityScope(tx, row.opportunity_id, actor, scopes, anchors);
      if (row.field_project) await requireFieldQuotePilot(tx, actor);
      const retained = await replayCommand(tx, actor.companyId, idempotencyKey, identity);
      if (retained) return retained;
      const needsApproval = fieldQuoteApprovalRequired(row.field_project, row.approval_required);
      if (!(row.status === 'APPROVED' || (row.status === 'DRAFT' && !needsApproval)))
        throw new DomainError('conflict', 'Quote revision cannot be issued');
      if (row.field_project) {
        const approved = await tx.query<{ approver_id: string }>(
          "SELECT approver_id FROM quote_approvals WHERE tenant_id=$1 AND quote_revision_id=$2 AND decision='APPROVED' ORDER BY decided_at DESC,id DESC LIMIT 1",
          [actor.companyId, revisionId],
        );
        const approverId = approved.rows[0]?.approver_id;
        requireFieldQuoteActorSeparation(
          true,
          { createdBy: row.created_by, ...(approverId ? { approverId } : {}) },
          actor.employeeId,
          'issue',
        );
      }
      await assertRevisionCostBasis(tx, actor.companyId, revisionId);
      await tx.query(
        "UPDATE quote_revisions SET status='ISSUED',issued_at=now() WHERE id=$1 AND tenant_id=$2",
        [revisionId, actor.companyId],
      );
      const snapshot = (
        await tx.query<{ snapshot: JsonObject }>(
          `SELECT (to_jsonb(r)-ARRAY['subtotal','discount','total','cost_total','margin']) || jsonb_build_object('subtotal',CASE WHEN f.scope IS NULL AND r.subtotal=trunc(r.subtotal) AND abs(r.subtotal)<=9007199254740991::numeric THEN to_jsonb(r.subtotal::bigint) ELSE to_jsonb(r.subtotal::text) END,'discount',CASE WHEN f.scope IS NULL AND r.discount=trunc(r.discount) AND abs(r.discount)<=9007199254740991::numeric THEN to_jsonb(r.discount::bigint) ELSE to_jsonb(r.discount::text) END,'total',CASE WHEN f.scope IS NULL AND r.total=trunc(r.total) AND abs(r.total)<=9007199254740991::numeric THEN to_jsonb(r.total::bigint) ELSE to_jsonb(r.total::text) END,'cost_total',CASE WHEN f.scope IS NULL AND r.cost_total=trunc(r.cost_total) AND abs(r.cost_total)<=9007199254740991::numeric THEN to_jsonb(r.cost_total::bigint) ELSE to_jsonb(r.cost_total::text) END,'margin',CASE WHEN f.scope IS NULL AND r.margin=trunc(r.margin) AND abs(r.margin)<=9007199254740991::numeric THEN to_jsonb(r.margin::bigint) ELSE to_jsonb(r.margin::text) END,'lines',(SELECT coalesce(jsonb_agg((to_jsonb(l)-ARRAY['quantity','unit_price','total']) || jsonb_build_object('quantity',CASE WHEN f.scope IS NULL AND l.quantity=trunc(l.quantity) AND abs(l.quantity)<=9007199254740991::numeric THEN to_jsonb(l.quantity::bigint) ELSE to_jsonb(l.quantity::text) END,'unit_price',CASE WHEN f.scope IS NULL AND l.unit_price=trunc(l.unit_price) AND abs(l.unit_price)<=9007199254740991::numeric THEN to_jsonb(l.unit_price::bigint) ELSE to_jsonb(l.unit_price::text) END,'total',CASE WHEN f.scope IS NULL AND l.total=trunc(l.total) AND abs(l.total)<=9007199254740991::numeric THEN to_jsonb(l.total::bigint) ELSE to_jsonb(l.total::text) END) ORDER BY l.line_number),'[]'::jsonb) FROM quote_lines l WHERE l.tenant_id=r.tenant_id AND l.quote_revision_id=r.id),'approvals',(SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.decided_at),'[]'::jsonb) FROM quote_approvals a WHERE a.tenant_id=r.tenant_id AND a.quote_revision_id=r.id))
           || CASE WHEN f.scope IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('fieldProject',f.scope) END AS snapshot
           FROM quote_revisions r
           LEFT JOIN LATERAL (
             SELECT d.canonical_input->'context'->'fieldProject'->'scope' AS scope
             FROM cost_sheet_decisions d WHERE d.id=r.cost_decision_id AND d.tenant_id=r.tenant_id
           ) f ON true
           WHERE r.id=$1 AND r.tenant_id=$2`,
          [revisionId, actor.companyId],
        )
      ).rows[0]?.snapshot;
      if (!snapshot) throw new DomainError('conflict', 'Quote snapshot failed');
      const hash = createHash('sha256').update(canonicalize(snapshot)).digest('hex');
      await tx.query(
        'INSERT INTO quote_issued_snapshots(tenant_id,quote_revision_id,snapshot,snapshot_hash,issued_by,idempotency_key) VALUES($1,$2,$3,$4,$5,$6)',
        [actor.companyId, revisionId, snapshot, hash, actor.employeeId, idempotencyKey],
      );
      const result = {
        id: revisionId,
        quoteId: row.quote_id,
        revision: row.revision,
        status: 'ISSUED',
        snapshotHash: hash,
      };
      await retainCommand(tx, actor.companyId, idempotencyKey, identity, result);
      await evidence(
        tx,
        'quote.issued',
        actor,
        row.quote_id,
        row.revision,
        correlationId,
        result,
        'quote',
      );
      return result;
    });
  }
}
