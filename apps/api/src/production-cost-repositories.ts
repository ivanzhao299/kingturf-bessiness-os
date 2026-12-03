import { createHash } from 'node:crypto';
import { canonicalize, DomainError, type Actor, type ScopeAnchor } from '@kingturf/domain';
import type { Database, SqlClient, Transaction } from '@kingturf/database';
import type { DataScope, JsonObject } from '@kingturf/types';
import {
  listCostPolicyMaterialOptions,
  type CostPolicyMaterialPage,
} from './production-cost-policy-material-repository.ts';
import { writeAuditOutbox, writeProductionCostPolicyAudit } from './audit-outbox.ts';
import {
  manufacturingCostProduct,
  manufacturingCostProductPerHour,
  sumManufacturingCosts,
} from './production-cost-decimal.ts';

type Db = SqlClient & Pick<Database, 'transaction'>;
type CostRunReplay = {
  id: string;
  created_by: string;
  receipt_id: string;
  revision_number: number;
  supersedes_cost_run_id: string | null;
  bom_version_id: string | null;
  production_order_id: string;
  policy_id: string;
  run_number: string;
  state: string;
  planned_total: string;
  actual_total: string;
  variance_total: string;
  material_snapshot: JsonObject[];
  labor_snapshot: JsonObject[];
  calculation_trace: JsonObject;
};
type CalculateCostInput = Readonly<{
  productionOrderId: string;
  policyId: string;
  runNumber: string;
  idempotencyKey: string;
  expectedRejectedRunId?: string;
}>;
type CostMaterial = Readonly<{
  item_version_id: string;
  sku: string;
  planned_quantity: string;
  actual_quantity: string;
  unit_cost: string;
}>;
type CostLabor = Readonly<{
  operation_id: string;
  operation_code: string;
  planned_minutes: string;
  actual_labor_minutes: string;
  actual_machine_minutes: string;
}>;
type CostPolicyRates = Readonly<{
  labor_rate_per_hour: string;
  machine_rate_per_hour: string;
  overhead_rate_per_machine_hour: string;
}>;
type CostCalculationSnapshot = Readonly<{
  detailedMaterialSnapshot: readonly JsonObject[];
  laborSnapshot: readonly JsonObject[];
  values: readonly string[];
  trace: JsonObject;
}>;
type CostRevisionContext = Readonly<{
  revisionNumber: number;
  supersedesCostRunId: string | null;
  bomVersionId: string | null;
}>;

const findCostRunReplay = async (
  tx: Transaction,
  tenantId: string,
  idempotencyKey: string,
): Promise<CostRunReplay | undefined> =>
  (
    await tx.query<CostRunReplay>(
      `SELECT r.id,(SELECT e.id FROM production_cost_run_events e WHERE e.tenant_id=r.tenant_id AND e.cost_run_id=r.id AND e.sequence=1) receipt_id,
       r.created_by,r.revision_number,r.supersedes_cost_run_id,r.bom_version_id,r.production_order_id,r.policy_id,r.run_number,
       e.state,r.planned_total::text,r.actual_total::text,r.variance_total::text,
       r.material_snapshot,r.labor_snapshot,r.calculation_trace
     FROM production_cost_runs r
     JOIN production_cost_run_events e ON e.tenant_id=r.tenant_id AND e.cost_run_id=r.id AND e.sequence=1
     WHERE r.tenant_id=$1 AND r.idempotency_key=$2`,
      [tenantId, idempotencyKey],
    )
  ).rows[0];

const replayCostRun = (replay: CostRunReplay, input: CalculateCostInput, actorId: string) => {
  const matches =
    replay.production_order_id === input.productionOrderId &&
    replay.policy_id === input.policyId &&
    replay.run_number === input.runNumber &&
    replay.supersedes_cost_run_id === (input.expectedRejectedRunId ?? null) &&
    replay.created_by === actorId;
  if (!matches)
    throw new DomainError('conflict', 'Idempotency key is already used for another cost run');
  return {
    id: replay.id,
    receiptId: replay.receipt_id,
    state: replay.state,
    revisionNumber: replay.revision_number,
    supersedesCostRunId: replay.supersedes_cost_run_id,
    bomVersionId: replay.bom_version_id,
    productionOrderId: input.productionOrderId,
    policyId: input.policyId,
    runNumber: input.runNumber,
    idempotencyKey: input.idempotencyKey,
    plannedTotal: replay.planned_total,
    actualTotal: replay.actual_total,
    varianceTotal: replay.variance_total,
    materialSnapshot: replay.material_snapshot,
    laborSnapshot: replay.labor_snapshot,
    calculationTrace: replay.calculation_trace,
  };
};

const resolveCostRevision = async (
  tx: Transaction,
  tenantId: string,
  productionOrderId: string,
  expectedRejectedRunId?: string,
): Promise<CostRevisionContext> => {
  const current = (
    await tx.query<{
      order_state: string;
      order_bom_version_id: string | null;
      run_id: string | null;
      run_state: string | null;
      revision_number: number | null;
    }>(
      `SELECT os.state order_state,o.bom_version_id order_bom_version_id,r.id run_id,rs.state run_state,r.revision_number
       FROM production_orders o
       JOIN production_order_effective_states os ON os.tenant_id=o.tenant_id AND os.production_order_id=o.id
       LEFT JOIN LATERAL (
         SELECT x.id,x.revision_number FROM production_cost_runs x
         WHERE x.tenant_id=o.tenant_id AND x.production_order_id=o.id
         ORDER BY x.revision_number DESC LIMIT 1
       ) r ON true
       LEFT JOIN production_cost_run_effective_states rs ON rs.tenant_id=o.tenant_id AND rs.cost_run_id=r.id
       WHERE o.tenant_id=$1 AND o.id=$2`,
      [tenantId, productionOrderId],
    )
  ).rows[0];
  if (!current) throw new DomainError('not_found', 'Production order not found');
  if (current.order_state !== 'COMPLETED')
    throw new DomainError('conflict', 'Manufacturing cost calculation requires a completed order');

  if (current.run_id) {
    if (current.run_state !== 'REJECTED' || expectedRejectedRunId !== current.run_id)
      throw new DomainError('conflict', 'Only the rejected current cost run may be revised');
    return {
      revisionNumber: Number(current.revision_number) + 1,
      supersedesCostRunId: current.run_id,
      bomVersionId: current.order_bom_version_id,
    };
  }
  if (expectedRejectedRunId)
    throw new DomainError('conflict', 'The expected rejected cost run no longer exists');
  return {
    revisionNumber: 1,
    supersedesCostRunId: null,
    bomVersionId: current.order_bom_version_id,
  };
};
type Context = Readonly<{
  actor: Actor;
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
}>;
const hash = (value: unknown) => createHash('sha256').update(canonicalize(value)).digest('hex');
const company = (context: Context) => {
  if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP'))
    throw new DomainError('forbidden', 'Manufacturing cost requires company scope');
};

const calculateSnapshot = (
  material: readonly CostMaterial[],
  labor: readonly CostLabor[],
  policy: CostPolicyRates,
): CostCalculationSnapshot => {
  const materialSnapshot = material.map((item) => ({
    ...item,
    plannedCost: manufacturingCostProduct(item.planned_quantity, item.unit_cost),
  }));
  const actualMaterialByVersion = new Map<string, string>();
  for (const item of material) {
    if (!actualMaterialByVersion.has(item.item_version_id))
      actualMaterialByVersion.set(
        item.item_version_id,
        manufacturingCostProduct(item.actual_quantity, item.unit_cost),
      );
  }
  const accountedActualMaterials = new Set<string>();
  const detailedMaterialSnapshot = materialSnapshot.map((item) => {
    const first = !accountedActualMaterials.has(item.item_version_id);
    accountedActualMaterials.add(item.item_version_id);
    return {
      ...item,
      actualCost: first
        ? (actualMaterialByVersion.get(item.item_version_id) ?? '0.000000')
        : '0.000000',
    };
  });
  const plannedMaterial = sumManufacturingCosts(
    detailedMaterialSnapshot.map((item) => item.plannedCost),
  );
  const actualMaterial = sumManufacturingCosts([...actualMaterialByVersion.values()]);
  const laborSnapshot = labor.map((item) => ({
    ...item,
    plannedLaborCost: manufacturingCostProductPerHour(
      item.planned_minutes,
      policy.labor_rate_per_hour,
    ),
    actualLaborCost: manufacturingCostProductPerHour(
      item.actual_labor_minutes,
      policy.labor_rate_per_hour,
    ),
    plannedMachineCost: manufacturingCostProductPerHour(
      item.planned_minutes,
      policy.machine_rate_per_hour,
    ),
    actualMachineCost: manufacturingCostProductPerHour(
      item.actual_machine_minutes,
      policy.machine_rate_per_hour,
    ),
    plannedOverheadCost: manufacturingCostProductPerHour(
      item.planned_minutes,
      policy.overhead_rate_per_machine_hour,
    ),
    actualOverheadCost: manufacturingCostProductPerHour(
      item.actual_machine_minutes,
      policy.overhead_rate_per_machine_hour,
    ),
  }));
  const sumField = (field: keyof (typeof laborSnapshot)[number]) =>
    sumManufacturingCosts(laborSnapshot.map((item) => item[field]));
  const plannedLabor = sumField('plannedLaborCost');
  const actualLabor = sumField('actualLaborCost');
  const plannedMachine = sumField('plannedMachineCost');
  const actualMachine = sumField('actualMachineCost');
  const plannedOverhead = sumField('plannedOverheadCost');
  const actualOverhead = sumField('actualOverheadCost');
  const plannedTotal = sumManufacturingCosts([
    plannedMaterial,
    plannedLabor,
    plannedMachine,
    plannedOverhead,
  ]);
  const actualTotal = sumManufacturingCosts([
    actualMaterial,
    actualLabor,
    actualMachine,
    actualOverhead,
  ]);
  const varianceTotal = sumManufacturingCosts([
    actualTotal,
    actualTotal.startsWith('-') ? plannedTotal : '-' + plannedTotal,
  ]);
  const trace = {
    formulaVersion: 'KT-L17-V1.2-FROZEN-BOM-Q6',
    roundingScale: 6,
    roundingMode: 'HALF_AWAY_FROM_ZERO',
    componentAggregation: 'ROUND_EACH_COMPONENT_THEN_SUM',
    materialValuation: 'FROZEN_POLICY_RATE',
    laborRatePerHour: policy.labor_rate_per_hour,
    machineRatePerHour: policy.machine_rate_per_hour,
    overheadRatePerMachineHour: policy.overhead_rate_per_machine_hour,
  };
  return {
    detailedMaterialSnapshot,
    laborSnapshot,
    trace,
    values: [
      plannedMaterial,
      actualMaterial,
      plannedLabor,
      actualLabor,
      plannedMachine,
      actualMachine,
      plannedOverhead,
      actualOverhead,
      plannedTotal,
      actualTotal,
      varianceTotal,
    ],
  };
};

export class PostgresProductionCostRepository {
  public constructor(private readonly db: Db) {}

  public async list(context: Context) {
    company(context);
    return (
      await this.db.query<{ item: JsonObject }>(
        `SELECT to_jsonb(r)||jsonb_build_object('state',s.state,'orderNumber',o.order_number,'currency',p.currency,'policyVersion',p.version) item
      FROM production_cost_runs r JOIN production_cost_run_effective_states s ON s.tenant_id=r.tenant_id AND s.cost_run_id=r.id
      JOIN production_orders o ON o.tenant_id=r.tenant_id AND o.id=r.production_order_id JOIN production_cost_policies p ON p.tenant_id=r.tenant_id AND p.id=r.policy_id
      WHERE r.tenant_id=$1 ORDER BY r.created_at DESC`,
        [context.actor.companyId],
      )
    ).rows.map((x) => x.item);
  }
  public async listPolicies(context: Context) {
    company(context);
    return (
      await this.db.query<{ item: JsonObject }>(
        `SELECT to_jsonb(p)||jsonb_build_object('materialRates',coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.item_version_id) FROM production_cost_policy_material_rates r WHERE r.tenant_id=p.tenant_id AND r.policy_id=p.id),'[]'::jsonb)) item FROM production_cost_policies p WHERE p.tenant_id=$1 ORDER BY p.version DESC`,
        [context.actor.companyId],
      )
    ).rows.map((x) => x.item);
  }

  public listPolicyMaterialOptions(
    context: Context,
    input: Readonly<{ query: string; cursor?: string; limit: number }>,
  ): Promise<CostPolicyMaterialPage> {
    company(context);
    return listCostPolicyMaterialOptions(this.db, context, input);
  }

  public createPolicy(
    input: {
      version: number;
      currency: string;
      laborRatePerHour: string;
      machineRatePerHour: string;
      overheadRatePerMachineHour: string;
      effectiveFrom: string;
      effectiveTo?: string;
      sourceReference: string;
      materialRates: readonly {
        itemVersionId: string;
        unitCost: string;
        sourceReference: string;
      }[];
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const policy = (
        await tx.query<{ id: string }>(
          `INSERT INTO production_cost_policies(tenant_id,version,currency,labor_rate_per_hour,machine_rate_per_hour,overhead_rate_per_machine_hour,effective_from,effective_to,source_reference,created_by,canonical_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
          [
            context.actor.companyId,
            input.version,
            input.currency,
            input.laborRatePerHour,
            input.machineRatePerHour,
            input.overheadRatePerMachineHour,
            input.effectiveFrom,
            input.effectiveTo ?? null,
            input.sourceReference,
            context.actor.employeeId,
            hash(input),
          ],
        )
      ).rows[0];
      if (!policy) throw new Error('Cost policy insert failed');
      for (const rate of input.materialRates)
        await tx.query(
          `INSERT INTO production_cost_policy_material_rates(tenant_id,policy_id,item_version_id,unit_cost,source_reference) VALUES($1,$2,$3,$4,$5)`,
          [
            context.actor.companyId,
            policy.id,
            rate.itemVersionId,
            rate.unitCost,
            rate.sourceReference,
          ],
        );
      const result = { id: policy.id, ...input };
      await writeProductionCostPolicyAudit(tx, context.actor, policy.id, correlationId, result);
      return result;
    });
  }

  public calculate(input: CalculateCostInput, context: Context, correlationId: string) {
    return this.db.transaction(async (tx) => {
      company(context);
      // Keep the key lock in a separate namespace from the tenant+order lock below.
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1::text||':production-cost-calculation:'||$2::text,0))`,
        [context.actor.companyId, input.idempotencyKey],
      );
      const replay = await findCostRunReplay(tx, context.actor.companyId, input.idempotencyKey);
      if (replay) return replayCostRun(replay, input, context.actor.employeeId);

      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text||$2::text,0))', [
        context.actor.companyId,
        input.productionOrderId,
      ]);
      const revision = await resolveCostRevision(
        tx,
        context.actor.companyId,
        input.productionOrderId,
        input.expectedRejectedRunId,
      );
      const { revisionNumber, supersedesCostRunId, bomVersionId } = revision;
      const material = (
        await tx.query<{
          item_version_id: string;
          sku: string;
          planned_quantity: string;
          actual_quantity: string;
          unit_cost: string;
        }>(
          `WITH chosen_bom AS(
        SELECT b.id,b.output_quantity FROM manufacturing_bom_versions b JOIN production_orders o ON o.tenant_id=b.tenant_id AND o.item_version_id=b.product_item_version_id
        WHERE o.tenant_id=$1 AND o.id=$2 AND b.status='PUBLISHED'
          AND b.id=coalesce(o.bom_version_id,(
            SELECT d.id FROM manufacturing_bom_versions d
            WHERE d.tenant_id=o.tenant_id AND d.product_item_version_id=o.item_version_id AND d.status='PUBLISHED'
            ORDER BY d.published_at DESC LIMIT 1)))
        ,actual_material AS(
          SELECT t.tenant_id,t.production_order_id,t.item_version_id,
            trunc(sum(CASE WHEN t.transaction_type='ISSUE' THEN t.quantity ELSE -t.quantity END),6)::text actual_quantity
          FROM production_material_transactions t
          WHERE t.tenant_id=$1 AND t.production_order_id=$2
          GROUP BY t.tenant_id,t.production_order_id,t.item_version_id)
        SELECT l.component_item_version_id item_version_id,i.sku,
          trunc(l.quantity*(1+l.scrap_basis_points::numeric/10000)*o.planned_quantity/c.output_quantity,6)::text planned_quantity,
          coalesce(a.actual_quantity,'0') actual_quantity,
          r.unit_cost::text FROM chosen_bom c JOIN manufacturing_bom_lines l ON l.bom_version_id=c.id
        JOIN production_orders o ON o.tenant_id=l.tenant_id AND o.id=$2 JOIN production_cost_policy_material_rates r ON r.tenant_id=l.tenant_id AND r.policy_id=$3 AND r.item_version_id=l.component_item_version_id
        JOIN manufacturing_item_versions v ON v.tenant_id=l.tenant_id AND v.id=l.component_item_version_id JOIN manufacturing_items i ON i.tenant_id=v.tenant_id AND i.id=v.item_id
        LEFT JOIN actual_material a ON a.tenant_id=l.tenant_id AND a.production_order_id=o.id AND a.item_version_id=l.component_item_version_id
        ORDER BY l.line_number`,
          [context.actor.companyId, input.productionOrderId, input.policyId],
        )
      ).rows;
      if (!material.length)
        throw new DomainError(
          'conflict',
          'Cost calculation requires a published BOM and material rates',
        );
      const labor = (
        await tx.query<{
          operation_id: string;
          operation_code: string;
          planned_minutes: string;
          actual_labor_minutes: string;
          actual_machine_minutes: string;
        }>(
          `SELECT op.id operation_id,op.operation_code,trunc(op.setup_minutes+op.run_minutes_per_unit*o.planned_quantity,6)::text planned_minutes,
        coalesce((SELECT sum(x.labor_minutes) FROM production_operation_reports x WHERE x.tenant_id=op.tenant_id AND x.production_order_operation_id=op.id),0)::text actual_labor_minutes,
        coalesce((SELECT sum(x.machine_minutes) FROM production_operation_reports x WHERE x.tenant_id=op.tenant_id AND x.production_order_operation_id=op.id),0)::text actual_machine_minutes
        FROM production_order_operations op JOIN production_orders o ON o.tenant_id=op.tenant_id AND o.id=op.production_order_id WHERE op.tenant_id=$1 AND op.production_order_id=$2 ORDER BY op.sequence`,
          [context.actor.companyId, input.productionOrderId],
        )
      ).rows;
      const policy = (
        await tx.query<{
          labor_rate_per_hour: string;
          machine_rate_per_hour: string;
          overhead_rate_per_machine_hour: string;
        }>(
          `SELECT labor_rate_per_hour::text,machine_rate_per_hour::text,overhead_rate_per_machine_hour::text FROM production_cost_policies WHERE tenant_id=$1 AND id=$2`,
          [context.actor.companyId, input.policyId],
        )
      ).rows[0];
      if (!policy) throw new DomainError('not_found', 'Manufacturing cost policy not found');
      const snapshot = calculateSnapshot(material, labor, policy);
      const { detailedMaterialSnapshot, laborSnapshot, trace, values } = snapshot;
      const plannedTotal = values[8];
      const actualTotal = values[9];
      const varianceTotal = values[10];
      if (plannedTotal === undefined || actualTotal === undefined || varianceTotal === undefined)
        throw new Error('Manufacturing cost totals are incomplete');
      const row = (
        await tx.query<{ id: string }>(
          `INSERT INTO production_cost_runs(tenant_id,production_order_id,policy_id,run_number,revision_number,supersedes_cost_run_id,bom_version_id,planned_material,actual_material,planned_labor,actual_labor,planned_machine,actual_machine,planned_overhead,actual_overhead,planned_total,actual_total,variance_total,material_snapshot,labor_snapshot,calculation_trace,created_by,correlation_id,idempotency_key,canonical_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25) RETURNING id`,
          [
            context.actor.companyId,
            input.productionOrderId,
            input.policyId,
            input.runNumber,
            revisionNumber,
            supersedesCostRunId,
            bomVersionId,
            ...values,
            JSON.stringify(detailedMaterialSnapshot),
            JSON.stringify(laborSnapshot),
            trace,
            context.actor.employeeId,
            correlationId,
            input.idempotencyKey,
            hash({
              input,
              revisionNumber,
              supersedesCostRunId,
              bomVersionId,
              detailedMaterialSnapshot,
              laborSnapshot,
              trace,
              values,
            }),
          ],
        )
      ).rows[0];
      if (!row) throw new Error('Cost run insert failed');
      const calculationEvent = (
        await tx.query<{ id: string }>(
          `INSERT INTO production_cost_run_events(tenant_id,cost_run_id,sequence,state,reason,evidence,actor_id,correlation_id,idempotency_key,canonical_hash) VALUES($1,$2,1,'CALCULATED','Actual manufacturing cost calculated',$3,$4,$5,$6,$7) RETURNING id`,
          [
            context.actor.companyId,
            row.id,
            trace,
            context.actor.employeeId,
            correlationId,
            `${input.idempotencyKey}:calculated`,
            hash({ id: row.id, trace }),
          ],
        )
      ).rows[0];
      if (!calculationEvent) throw new Error('Cost calculation event insert failed');
      const result = {
        id: row.id,
        receiptId: calculationEvent.id,
        state: 'CALCULATED',
        productionOrderId: input.productionOrderId,
        policyId: input.policyId,
        runNumber: input.runNumber,
        idempotencyKey: input.idempotencyKey,
        revisionNumber,
        supersedesCostRunId,
        bomVersionId,
        plannedTotal,
        actualTotal,
        varianceTotal,
        materialSnapshot: detailedMaterialSnapshot,
        laborSnapshot,
        calculationTrace: trace,
      };
      const activity = {
        receiptId: calculationEvent.id,
        costRunId: row.id,
        productionOrderId: input.productionOrderId,
        revisionNumber,
        state: 'CALCULATED',
      };
      await writeAuditOutbox(
        tx,
        'manufacturing-cost.calculated',
        'production-cost-run',
        row.id,
        1,
        context.actor,
        correlationId,
        activity,
      );
      return result;
    });
  }

  public decide(
    id: string,
    state: 'APPROVED' | 'REJECTED',
    input: { reason: string; evidence: JsonObject; idempotencyKey: string },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1::text||':production-cost-decision:'||$2::text,0))`,
        [context.actor.companyId, input.idempotencyKey],
      );
      const replay = (
        await tx.query<{
          id: string;
          cost_run_id: string;
          state: string;
          reason: string;
          evidence: JsonObject;
          actor_id: string;
        }>(
          `SELECT id,cost_run_id,state,reason,evidence,actor_id
           FROM production_cost_run_events
           WHERE tenant_id=$1 AND idempotency_key=$2`,
          [context.actor.companyId, input.idempotencyKey],
        )
      ).rows[0];
      if (replay) {
        const matches =
          replay.cost_run_id === id &&
          replay.state === state &&
          replay.reason === input.reason &&
          canonicalize(replay.evidence) === canonicalize(input.evidence) &&
          replay.actor_id === context.actor.employeeId;
        if (!matches)
          throw new DomainError(
            'conflict',
            'Idempotency key is already used for another cost decision',
          );
        return {
          id,
          state,
          reason: input.reason,
          evidence: input.evidence,
          idempotencyKey: input.idempotencyKey,
          receiptId: replay.id,
        };
      }
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text||$2::text,0))', [
        context.actor.companyId,
        id,
      ]);
      const current = (
        await tx.query<{
          sequence: number;
          state: string;
          production_order_id: string;
          revision_number: number;
        }>(
          `SELECT s.sequence,s.state,r.production_order_id,r.revision_number
           FROM production_cost_run_effective_states s
           JOIN production_cost_runs r ON r.tenant_id=s.tenant_id AND r.id=s.cost_run_id
           WHERE s.tenant_id=$1 AND s.cost_run_id=$2`,
          [context.actor.companyId, id],
        )
      ).rows[0];
      if (!current) throw new DomainError('not_found', 'Cost run not found');
      if (current.state !== 'CALCULATED')
        throw new DomainError('conflict', 'Only a calculated cost run may be approved or rejected');
      const payload = { id, state, ...input };
      const event = (
        await tx.query<{ id: string }>(
          `INSERT INTO production_cost_run_events(tenant_id,cost_run_id,sequence,state,reason,evidence,actor_id,correlation_id,idempotency_key,canonical_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
          [
            context.actor.companyId,
            id,
            current.sequence + 1,
            state,
            input.reason,
            input.evidence,
            context.actor.employeeId,
            correlationId,
            input.idempotencyKey,
            hash(payload),
          ],
        )
      ).rows[0];
      if (!event) throw new Error('Cost decision event insert failed');
      const result = { ...payload, receiptId: event.id };
      const activity = {
        receiptId: event.id,
        costRunId: id,
        productionOrderId: current.production_order_id,
        revisionNumber: current.revision_number,
        state,
      };
      await writeAuditOutbox(
        tx,
        `manufacturing-cost.${state.toLowerCase()}`,
        'production-cost-run',
        id,
        current.sequence + 1,
        context.actor,
        correlationId,
        activity,
      );
      return result;
    });
  }
}
