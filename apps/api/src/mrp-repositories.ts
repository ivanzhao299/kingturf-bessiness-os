import { createHash } from 'node:crypto';
import { canonicalize, DomainError, type Actor, type ScopeAnchor } from '@kingturf/domain';
import type { Database, SqlClient, Transaction } from '@kingturf/database';
import type { DataScope, JsonObject } from '@kingturf/types';
import { writeFixedVersionOneEvidence as evidence } from './audit-outbox.ts';
import { MRP_LIST_QUERIES, PostgresMrpReadRepository } from './mrp-read-repositories.ts';

type Db = SqlClient & Pick<Database, 'transaction'>;
type Context = Readonly<{
  actor: Actor;
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
}>;
const hash = (value: unknown) => createHash('sha256').update(canonicalize(value)).digest('hex');
const hashSnapshot = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const json = (value: unknown) => value as JsonObject;
// TD-MFG-012（项目所有者裁定 2026-11-26）：需求来源类型以 SALES_ORDER 为准。SALES-ORDER 是历史
// 写法（迁移 0051 之前的行与旧词表用过它），作为别名接受并归一存储为 SALES_ORDER——于是它和
// SALES_ORDER 走同一条销售订单校验。存量行不改（无迁移），读取仍兼容两种写法。
const normalizeDemandSource = (sourceType: string): string =>
  sourceType === 'SALES-ORDER' ? 'SALES_ORDER' : sourceType;
const freezeDaysFromPolicies = (policies: unknown): number => {
  if (!Array.isArray(policies)) return 0;
  const capturedPolicies: readonly unknown[] = policies;
  return capturedPolicies.reduce<number>((maximum, policy) => {
    if (typeof policy !== 'object' || policy === null || !('freeze_window_days' in policy))
      return maximum;
    const days = Number(policy.freeze_window_days);
    return Number.isInteger(days) && days > maximum ? days : maximum;
  }, 0);
};
const company = (context: Context) => {
  if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP'))
    throw new DomainError('forbidden', 'MRP planning requires company scope');
};

const captureMrpInputs = async (
  tx: Transaction,
  tenantId: string,
  asOf: string,
  horizonEnd: string,
): Promise<JsonObject | undefined> =>
  (
    await tx.query<{ snapshot: JsonObject }>(
      `SELECT jsonb_build_object(
        'demands',coalesce((
          SELECT jsonb_agg(bucket ORDER BY (bucket->>'required_at')::date,(bucket->>'priority')::integer,bucket->>'demand_signal_id')
          FROM (
            SELECT to_jsonb(d)||jsonb_build_object(
              'demand_signal_id',d.id,
              'required_at',coalesce(schedule.requested_required_at,line.required_at),
              'quantity',sum(allocation.base_quantity)::text,
              'canonical_hash',encode(sha256(convert_to(concat_ws('|',d.canonical_hash,coalesce(schedule.requested_required_at,line.required_at)::text,sum(allocation.base_quantity)::text),'UTF8')),'hex'),
              'line_allocations',jsonb_agg(jsonb_build_object(
                'sales_order_line_id',line.id,
                'base_quantity',allocation.base_quantity::text,
                'base_unit_code',allocation.base_unit_code,
                'schedule_approval_id',schedule.approval_id
              ) ORDER BY line.line_number,line.id)
            ) bucket
            FROM mrp_demand_signals d
            JOIN mrp_demand_line_allocations allocation
              ON allocation.tenant_id=d.tenant_id AND allocation.demand_signal_id=d.id
            JOIN sales_order_lines line
              ON line.tenant_id=allocation.tenant_id AND line.id=allocation.sales_order_line_id
            LEFT JOIN LATERAL (
              SELECT request.requested_required_at,approval.id approval_id
              FROM sales_order_line_schedule_requests request
              JOIN sales_order_line_schedule_approvals approval
                ON approval.tenant_id=request.tenant_id AND approval.request_id=request.id
              WHERE request.tenant_id=line.tenant_id AND request.sales_order_line_id=line.id
              ORDER BY approval.revision DESC LIMIT 1
            ) schedule ON true
            WHERE d.tenant_id=$1 AND d.source_type IN('SALES_ORDER','SALES-ORDER')
              AND coalesce(schedule.requested_required_at,line.required_at) BETWEEN $2::date AND $3::date
            GROUP BY d.id,d.tenant_id,d.item_version_id,d.source_type,d.source_id,d.required_at,d.quantity,d.priority,d.created_by,d.created_at,d.canonical_hash,coalesce(schedule.requested_required_at,line.required_at)
            UNION ALL
            SELECT to_jsonb(d)||jsonb_build_object(
              'demand_signal_id',d.id,
              'line_allocations','[]'::jsonb
            ) bucket
            FROM mrp_demand_signals d
            WHERE d.tenant_id=$1 AND d.required_at BETWEEN $2::date AND $3::date
              AND (d.source_type NOT IN('SALES_ORDER','SALES-ORDER') OR NOT EXISTS(
                SELECT 1 FROM mrp_demand_line_allocations allocation
                WHERE allocation.tenant_id=d.tenant_id AND allocation.demand_signal_id=d.id
              ))
          ) frozen_demands
        ),'[]'::jsonb),
        'policies',coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.item_version_id,p.effective_at,p.id) FROM mrp_planning_policies p WHERE p.tenant_id=$1 AND p.effective_at<=$2),'[]'::jsonb),
        'boms',coalesce((SELECT jsonb_agg(to_jsonb(v)||jsonb_build_object('lines',(SELECT jsonb_agg(to_jsonb(l) ORDER BY l.line_number) FROM manufacturing_bom_lines l WHERE l.bom_version_id=v.id AND l.tenant_id=v.tenant_id)) ORDER BY v.bom_id,v.version) FROM manufacturing_bom_versions v WHERE v.tenant_id=$1 AND v.status='PUBLISHED' AND v.effective_at<=$2),'[]'::jsonb),
        'inventory',coalesce((SELECT jsonb_agg(to_jsonb(b)||jsonb_build_object('quantity',b.quantity::text) ORDER BY b.item_version_id,b.lot_id,b.location_id) FROM inventory_balances b JOIN inventory_lot_effective_quality l ON l.lot_id=b.lot_id AND l.tenant_id=b.tenant_id WHERE b.tenant_id=$1 AND l.quality_status='RELEASED'),'[]'::jsonb),
        'purchaseOrders',coalesce((SELECT jsonb_agg(to_jsonb(l)||jsonb_build_object(
          'quantity',l.quantity::text,
          'status',p.status,
          'received_quantity',received.quantity::text,
          'short_closed_quantity',closed.quantity::text,
          'open_quantity',greatest(0,l.quantity-received.quantity-closed.quantity)::text) ORDER BY p.po_number,l.line_number)
          FROM purchase_order_lines l JOIN purchase_orders p ON p.id=l.purchase_order_id AND p.tenant_id=l.tenant_id
          LEFT JOIN LATERAL(SELECT coalesce(sum(grl.quantity),0) quantity FROM goods_receipt_lines grl WHERE grl.purchase_order_line_id=l.id AND grl.tenant_id=l.tenant_id) received ON true
          LEFT JOIN LATERAL(SELECT coalesce(sum(c.closed_quantity),0) quantity FROM purchase_order_line_short_closures c WHERE c.purchase_order_line_id=l.id AND c.tenant_id=l.tenant_id) closed ON true
          WHERE l.tenant_id=$1 AND p.status IN('ISSUED','PARTIALLY_RECEIVED')),'[]'::jsonb)) snapshot`,
      [tenantId, asOf, horizonEnd],
    )
  ).rows[0]?.snapshot;

// MFG-6：additive 只读方法（列表分页 / 批次详情）在 PostgresMrpReadRepository，本类只保留
// legacy list 与写路径；仓储实例仍是 server.ts 里那一个。
export class PostgresMrpRepository extends PostgresMrpReadRepository {
  public constructor(db: Db) {
    super(db);
  }

  public async list(view: 'policies' | 'demands' | 'runs', context: Context) {
    company(context);
    // MFG-6：三条列表查询与 additive 分页共用同一段 SQL（MRP_LIST_QUERIES，提取前后逐字节相等）。
    return (
      await this.db.query<{ item: JsonObject }>(MRP_LIST_QUERIES[view], [context.actor.companyId])
    ).rows.map((row) => row.item);
  }

  public createPolicy(
    input: {
      itemVersionId: string;
      safetyStock: string;
      minimumOrderQuantity: string;
      orderMultiple: string;
      leadTimeDays: number;
      freezeWindowDays: number;
      makeOrBuy: 'MAKE' | 'BUY';
      effectiveAt: string;
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const row = (
        await tx.query<{ id: string }>(
          `INSERT INTO mrp_planning_policies(tenant_id,item_version_id,safety_stock,minimum_order_quantity,order_multiple,lead_time_days,freeze_window_days,make_or_buy,effective_at,created_by,canonical_hash)
           SELECT $1,v.id,$3,$4,$5,$6,$7,$8,$9,$10,$11 FROM manufacturing_item_versions v WHERE v.id=$2 AND v.tenant_id=$1 AND v.status='PUBLISHED' RETURNING id`,
          [
            context.actor.companyId,
            input.itemVersionId,
            input.safetyStock,
            input.minimumOrderQuantity,
            input.orderMultiple,
            input.leadTimeDays,
            input.freezeWindowDays,
            input.makeOrBuy,
            input.effectiveAt,
            context.actor.employeeId,
            hash(input),
          ],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'MRP policy requires a published item version');
      const result = json({ id: row.id, canonicalHash: hash(input), ...input });
      await evidence(
        tx,
        'mrp-policy.created',
        'mrp-policy',
        row.id,
        context,
        correlationId,
        result,
      );
      return result;
    });
  }

  public createDemand(
    input: {
      itemVersionId: string;
      sourceType: string;
      sourceId: string;
      requiredAt: string;
      quantity: string;
      priority: number;
    },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      // 别名先归一，再校验、落库与计算指纹：响应与审计证据里也是规范写法。
      const demand = { ...input, sourceType: normalizeDemandSource(input.sourceType) };
      const row = (
        await tx.query<{ id: string }>(
          `INSERT INTO mrp_demand_signals(tenant_id,item_version_id,source_type,source_id,required_at,quantity,priority,created_by,canonical_hash)
           SELECT $1,v.id,$3,$4,$5,$6,$7,$8,$9 FROM manufacturing_item_versions v WHERE v.id=$2 AND v.tenant_id=$1 AND v.status='PUBLISHED' AND ($3<>'SALES_ORDER' OR EXISTS(SELECT 1 FROM sales_orders source WHERE source.id=$4 AND source.tenant_id=$1 AND source.status='RELEASED')) RETURNING id`,
          [
            context.actor.companyId,
            demand.itemVersionId,
            demand.sourceType,
            demand.sourceId,
            demand.requiredAt,
            demand.quantity,
            demand.priority,
            context.actor.employeeId,
            hash(demand),
          ],
        )
      ).rows[0];
      if (!row)
        throw new DomainError(
          'conflict',
          'MRP demand requires a published item version and a valid declared source',
        );
      if (demand.sourceType === 'SALES_ORDER') {
        const sourceLines = await tx.query<{
          id: string;
          base_quantity: string;
          base_unit_code: string;
        }>(
          `SELECT id,base_quantity::text,base_unit_code
             FROM sales_order_lines
            WHERE tenant_id=$1 AND sales_order_id=$2 AND line_kind='PRODUCT'
              AND item_version_id=$3 AND required_at=$4::date
            ORDER BY line_number,id FOR UPDATE`,
          [context.actor.companyId, demand.sourceId, demand.itemVersionId, demand.requiredAt],
        );
        const total = await tx.query<{ matches: boolean }>(
          `SELECT coalesce(sum(base_quantity),0)=$3::numeric matches
             FROM sales_order_lines
            WHERE tenant_id=$1 AND sales_order_id=$2 AND line_kind='PRODUCT'
              AND item_version_id=$4 AND required_at=$5::date`,
          [
            context.actor.companyId,
            demand.sourceId,
            demand.quantity,
            demand.itemVersionId,
            demand.requiredAt,
          ],
        );
        if (total.rows[0]?.matches !== true)
          throw new DomainError(
            'conflict',
            'Sales-order demand must match its exact product-line quantity',
          );
        for (const line of sourceLines.rows) {
          await tx.query(
            `INSERT INTO mrp_demand_line_allocations(
               tenant_id,demand_signal_id,sales_order_line_id,base_quantity,base_unit_code,canonical_hash)
             VALUES($1,$2,$3,$4,$5,$6)`,
            [
              context.actor.companyId,
              row.id,
              line.id,
              line.base_quantity,
              line.base_unit_code,
              hash({
                demandSignalId: row.id,
                salesOrderLineId: line.id,
                baseQuantity: line.base_quantity,
                baseUnitCode: line.base_unit_code,
              }),
            ],
          );
        }
      }
      const result = json({ id: row.id, canonicalHash: hash(demand), ...demand });
      await evidence(
        tx,
        'mrp-demand.created',
        'mrp-demand',
        row.id,
        context,
        correlationId,
        result,
      );
      return result;
    });
  }

  public run(
    input: { runNumber: string; asOf: string; horizonEnd: string },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction((tx) => this.runInTransaction(tx, input, context, correlationId));
  }

  public async runInTransaction(
    tx: Transaction,
    input: { runNumber: string; asOf: string; horizonEnd: string },
    context: Context,
    correlationId: string,
  ): Promise<JsonObject> {
    company(context);
    // Keep ordinary materialization outside the successor's overlap check and insert.
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `mrp-replan:${context.actor.companyId}`,
    ]);
    const inputs = await captureMrpInputs(
      tx,
      context.actor.companyId,
      input.asOf,
      input.horizonEnd,
    );
    if (!inputs) throw new Error('MRP input snapshot failed');
    const bomInputs = JSON.stringify(inputs.boms ?? []);
    const freezeDays = freezeDaysFromPolicies(inputs.policies);
    const run = (
      await tx.query<{ id: string; freeze_until: string }>(
        `INSERT INTO mrp_runs(tenant_id,run_number,as_of,horizon_end,freeze_until,input_hash,created_by)
         VALUES($1,$2,$3::timestamptz,$4::date,$3::timestamptz::date+$5::integer,$6,$7) RETURNING id,freeze_until::text`,
        [
          context.actor.companyId,
          input.runNumber,
          input.asOf,
          input.horizonEnd,
          freezeDays,
          hashSnapshot(inputs),
          context.actor.employeeId,
        ],
      )
    ).rows[0];
    if (!run) throw new Error('MRP run insert failed');
    await tx.query(
      `INSERT INTO mrp_demand_snapshots(tenant_id,mrp_run_id,demand_signal_id,item_version_id,required_at,quantity,source_type,source_id,canonical_hash)
       SELECT $1,$2,d.demand_signal_id,d.item_version_id,d.required_at,d.quantity,d.source_type,d.source_id,
         encode(sha256(convert_to(concat_ws('|',d.canonical_hash,d.demand_signal_id::text,d.required_at::text,d.quantity::text),'UTF8')),'hex')
       FROM jsonb_to_recordset($3::jsonb) AS d(
         demand_signal_id uuid,item_version_id uuid,required_at date,quantity numeric,
         source_type text,source_id uuid,canonical_hash text
       )`,
      [context.actor.companyId, run.id, JSON.stringify(inputs.demands ?? [])],
    );
    await tx.query(
      `INSERT INTO mrp_demand_snapshot_line_allocations(tenant_id,mrp_run_id,demand_snapshot_id,sales_order_line_id,base_quantity,base_unit_code,schedule_approval_id,canonical_hash)
       SELECT $1,$2::uuid,s.id,(allocation->>'sales_order_line_id')::uuid,
         (allocation->>'base_quantity')::numeric,allocation->>'base_unit_code',
         nullif(allocation->>'schedule_approval_id','')::uuid,
         encode(sha256(convert_to(concat_ws('|',$2::uuid::text,s.id::text,allocation->>'sales_order_line_id',allocation->>'base_quantity',allocation->>'base_unit_code',allocation->>'schedule_approval_id'),'UTF8')),'hex')
       FROM mrp_demand_snapshots s
       JOIN jsonb_to_recordset($3::jsonb) AS d(
         demand_signal_id uuid,required_at date,line_allocations jsonb
       ) ON d.demand_signal_id=s.demand_signal_id AND d.required_at=s.required_at
       CROSS JOIN LATERAL jsonb_array_elements(d.line_allocations) allocation
       WHERE s.tenant_id=$1 AND s.mrp_run_id=$2
       ORDER BY s.id,(allocation->>'sales_order_line_id')::uuid`,
      [context.actor.companyId, run.id, JSON.stringify(inputs.demands ?? [])],
    );
    await this.validateAndRecordBomSnapshot(
      tx,
      context.actor.companyId,
      run.id,
      input.asOf,
      bomInputs,
    );
    const calculations = await tx.query<{ id: string }>(
      `WITH RECURSIVE input_inventory AS (
        SELECT item_version_id,quantity FROM jsonb_to_recordset($4::jsonb) AS x(item_version_id uuid,quantity numeric)
      ), input_purchase_orders AS (
        SELECT item_version_id,required_at,open_quantity FROM jsonb_to_recordset($5::jsonb) AS x(item_version_id uuid,required_at date,open_quantity numeric)
      ), input_policies AS (
        SELECT id,item_version_id,safety_stock,minimum_order_quantity,order_multiple,lead_time_days,freeze_window_days,make_or_buy,effective_at
        FROM jsonb_to_recordset($6::jsonb) AS p(id uuid,item_version_id uuid,safety_stock numeric,minimum_order_quantity numeric,order_multiple numeric,lead_time_days integer,freeze_window_days integer,make_or_buy text,effective_at timestamptz)
      ), input_bom_versions AS (
        SELECT id,product_item_version_id,output_quantity,effective_at,version,lines
        FROM jsonb_to_recordset($7::jsonb) AS b(id uuid,product_item_version_id uuid,output_quantity numeric,effective_at timestamptz,version integer,lines jsonb)
      ), exploded(item_version_id,required_at,quantity,path,depth) AS (
        SELECT d.item_version_id,d.required_at,d.quantity,ARRAY[d.item_version_id],0 FROM mrp_demand_snapshots d WHERE d.tenant_id=$1 AND d.mrp_run_id=$2
        UNION ALL
        SELECT l.component_item_version_id,e.required_at,(e.quantity/b.output_quantity*l.quantity*(1+l.scrap_basis_points::numeric/10000))::numeric(24,6),e.path||l.component_item_version_id,e.depth+1
        FROM exploded e JOIN LATERAL(SELECT v.id,v.output_quantity,v.lines FROM input_bom_versions v WHERE v.product_item_version_id=e.item_version_id AND v.effective_at<=$3 ORDER BY v.effective_at DESC,v.version DESC LIMIT 1)b ON true
        JOIN LATERAL jsonb_to_recordset(b.lines) AS l(component_item_version_id uuid,quantity numeric,scrap_basis_points integer) ON true WHERE e.depth<20 AND NOT l.component_item_version_id=ANY(e.path)
      ), gross AS (
        SELECT item_version_id,required_at,sum(quantity)::numeric(24,6) gross_demand FROM exploded GROUP BY item_version_id,required_at
      ), facts AS (
        SELECT g.*,coalesce(p.safety_stock,0) safety_stock,coalesce(p.minimum_order_quantity,0) minimum_order_quantity,
          coalesce(p.order_multiple,1) order_multiple,coalesce(p.lead_time_days,0) lead_time_days,coalesce(p.freeze_window_days,0) freeze_window_days,
          coalesce(p.make_or_buy,CASE WHEN i.item_type IN('FINISHED_GOOD','SEMI_FINISHED') THEN 'MAKE' ELSE 'BUY' END) make_or_buy,p.id policy_id,
          coalesce((SELECT sum(b.quantity) FROM input_inventory b WHERE b.item_version_id=g.item_version_id),0)::numeric(24,6) on_hand,
          coalesce((SELECT sum(po.open_quantity) FROM input_purchase_orders po WHERE po.item_version_id=g.item_version_id AND po.required_at<=g.required_at),0)::numeric(24,6) scheduled_receipts
        FROM gross g JOIN manufacturing_item_versions v ON v.id=g.item_version_id AND v.tenant_id=$1 JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id
        LEFT JOIN LATERAL(SELECT x.* FROM input_policies x WHERE x.item_version_id=g.item_version_id AND x.effective_at<=$3 ORDER BY x.effective_at DESC LIMIT 1)p ON true
      ), cumulative AS (
        SELECT f.*,sum(gross_demand) OVER(PARTITION BY item_version_id ORDER BY required_at) cumulative_gross,
          max(scheduled_receipts) OVER(PARTITION BY item_version_id ORDER BY required_at) cumulative_receipts FROM facts f
      ), rounded AS (
        SELECT c.*,greatest(0,cumulative_gross+safety_stock-on_hand-cumulative_receipts) cumulative_net,
          CASE WHEN cumulative_gross+safety_stock-on_hand-cumulative_receipts>0 THEN greatest(minimum_order_quantity,ceil((cumulative_gross+safety_stock-on_hand-cumulative_receipts)/order_multiple)*order_multiple) ELSE 0 END cumulative_plan FROM cumulative c
      ), bucketed AS (
        SELECT r.*,greatest(0,cumulative_net-coalesce(lag(cumulative_plan) OVER(PARTITION BY item_version_id ORDER BY required_at),0)) net_requirement,
          greatest(0,cumulative_plan-coalesce(lag(cumulative_plan) OVER(PARTITION BY item_version_id ORDER BY required_at),0)) planned_quantity FROM rounded r
      )
      INSERT INTO mrp_item_calculations(tenant_id,mrp_run_id,item_version_id,required_at,gross_demand,on_hand,scheduled_receipts,safety_stock,net_requirement,planned_quantity,make_or_buy,policy_id,trace,canonical_hash)
      SELECT $1,$2::uuid,item_version_id,required_at,gross_demand,on_hand,scheduled_receipts,safety_stock,net_requirement,planned_quantity,make_or_buy,policy_id,
        jsonb_build_object('bomFormulaVersion','KT-MRP-V1.1-BOM-OUTPUT','formula','max(0,cumulativeGross+safetyStock-onHand-scheduledReceipts-priorPlan)','cumulativeGross',cumulative_gross,'cumulativeScheduledReceipts',cumulative_receipts,'minimumOrderQuantity',minimum_order_quantity,'orderMultiple',order_multiple,'leadTimeDays',lead_time_days,'freezeWindowDays',freeze_window_days),
        encode(sha256(convert_to(concat_ws('|',$2::uuid::text,item_version_id::text,required_at::text,gross_demand::text,on_hand::text,scheduled_receipts::text,safety_stock::text,net_requirement::text,planned_quantity::text,make_or_buy),'UTF8')),'hex')
      FROM bucketed RETURNING id`,
      [
        context.actor.companyId,
        run.id,
        input.asOf,
        JSON.stringify(inputs.inventory ?? []),
        JSON.stringify(inputs.purchaseOrders ?? []),
        JSON.stringify(inputs.policies ?? []),
        bomInputs,
      ],
    );
    if (!calculations.rowCount)
      throw new DomainError('conflict', 'MRP horizon contains no demand to calculate');
    const proposals = await tx.query<{ id: string }>(
      `INSERT INTO mrp_proposals(tenant_id,mrp_run_id,calculation_id,proposal_type,item_version_id,quantity,start_at,due_at,frozen,explanation,canonical_hash)
       SELECT c.tenant_id,c.mrp_run_id,c.id,CASE c.make_or_buy WHEN 'BUY' THEN 'PURCHASE'::mrp_proposal_type ELSE 'PRODUCTION'::mrp_proposal_type END,c.item_version_id,c.planned_quantity,
         c.required_at-coalesce((c.trace->>'leadTimeDays')::integer,0),c.required_at,(c.required_at-coalesce((c.trace->>'leadTimeDays')::integer,0))<=$3::date,
         c.trace||jsonb_build_object('grossDemand',c.gross_demand,'onHand',c.on_hand,'scheduledReceipts',c.scheduled_receipts,'safetyStock',c.safety_stock,'netRequirement',c.net_requirement,'plannedQuantity',c.planned_quantity,'freezeUntil',$3::date),
         encode(sha256(convert_to(concat_ws('|',c.id::text,c.planned_quantity::text,c.required_at::text,c.make_or_buy),'UTF8')),'hex')
       FROM mrp_item_calculations c WHERE c.tenant_id=$1 AND c.mrp_run_id=$2 AND c.planned_quantity>0 RETURNING id`,
      [context.actor.companyId, run.id, run.freeze_until],
    );
    await tx.query(
      `WITH RECURSIVE input_bom_versions AS (
        SELECT id,product_item_version_id,output_quantity,effective_at,version,lines
        FROM jsonb_to_recordset($4::jsonb) AS b(id uuid,product_item_version_id uuid,output_quantity numeric,effective_at timestamptz,version integer,lines jsonb)
      ), source_explosion(sales_order_line_id,required_at,item_version_id,quantity,path,bom_paths,depth) AS (
        SELECT a.sales_order_line_id,d.required_at,d.item_version_id,a.base_quantity,
          ARRAY[d.item_version_id]::uuid[],ARRAY[]::uuid[],0
        FROM mrp_demand_snapshots d
        JOIN mrp_demand_snapshot_line_allocations a ON a.tenant_id=d.tenant_id AND a.demand_snapshot_id=d.id
        WHERE d.tenant_id=$1 AND d.mrp_run_id=$2
        UNION ALL
        SELECT e.sales_order_line_id,e.required_at,l.component_item_version_id,
          (e.quantity/b.output_quantity*l.quantity*(1+l.scrap_basis_points::numeric/10000))::numeric(24,6),
          e.path||l.component_item_version_id,e.bom_paths||b.id,e.depth+1
        FROM source_explosion e
        JOIN LATERAL(SELECT v.id,v.output_quantity,v.lines FROM input_bom_versions v WHERE v.product_item_version_id=e.item_version_id AND v.effective_at<=$3 ORDER BY v.effective_at DESC,v.version DESC LIMIT 1)b ON true
        JOIN LATERAL jsonb_to_recordset(b.lines) AS l(component_item_version_id uuid,quantity numeric,scrap_basis_points integer) ON true
        WHERE e.depth<20 AND NOT l.component_item_version_id=ANY(e.path)
      ), contributions AS (
        SELECT p.id proposal_id,e.sales_order_line_id,sum(e.quantity)::numeric(24,6) contribution,
          jsonb_agg(DISTINCT to_jsonb(e.bom_paths)) trace_paths
        FROM source_explosion e JOIN mrp_item_calculations c ON c.tenant_id=$1 AND c.mrp_run_id=$2 AND c.item_version_id=e.item_version_id AND c.required_at=e.required_at
        JOIN mrp_proposals p ON p.calculation_id=c.id AND p.tenant_id=c.tenant_id
        GROUP BY p.id,e.sales_order_line_id
      ), ordered AS (
        SELECT c.*,p.quantity proposal_quantity,l.line_number,l.base_unit_code,
          coalesce(sum(c.contribution) OVER(PARTITION BY c.proposal_id ORDER BY l.line_number,l.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)::numeric(24,6) preceding
        FROM contributions c JOIN mrp_proposals p ON p.id=c.proposal_id AND p.tenant_id=$1
        JOIN sales_order_lines l ON l.id=c.sales_order_line_id AND l.tenant_id=$1
      )
      INSERT INTO mrp_proposal_line_allocations(tenant_id,proposal_id,sales_order_line_id,allocated_quantity,proposal_unit_code,trace,canonical_hash)
      SELECT $1,o.proposal_id,o.sales_order_line_id,least(o.contribution,greatest(0,o.proposal_quantity-o.preceding)),i.base_unit_code,
        jsonb_build_object('sourceSalesOrderLineId',o.sales_order_line_id,'bomPaths',o.trace_paths),
        encode(sha256(convert_to(concat_ws('|',o.proposal_id::text,o.sales_order_line_id::text,least(o.contribution,greatest(0,o.proposal_quantity-o.preceding))::text,i.base_unit_code),'UTF8')),'hex')
      FROM ordered o JOIN mrp_proposals p ON p.id=o.proposal_id AND p.tenant_id=$1
      JOIN manufacturing_item_versions v ON v.id=p.item_version_id AND v.tenant_id=p.tenant_id
      JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id
      WHERE least(o.contribution,greatest(0,o.proposal_quantity-o.preceding))>0
      ORDER BY o.proposal_id,o.line_number,o.sales_order_line_id`,
      [context.actor.companyId, run.id, input.asOf, bomInputs],
    );
    await tx.query(
      `INSERT INTO mrp_proposal_events(tenant_id,proposal_id,sequence,state,reason,evidence,actor_id,correlation_id,canonical_hash)
       SELECT $1,p.id,1,'PROPOSED','Deterministic MRP calculation',p.explanation,$3,$4,
         encode(sha256(convert_to(concat_ws('|',p.id::text,'1','PROPOSED',p.canonical_hash),'UTF8')),'hex')
       FROM mrp_proposals p WHERE p.tenant_id=$1 AND p.mrp_run_id=$2`,
      [context.actor.companyId, run.id, context.actor.employeeId, correlationId],
    );
    await tx.query(
      "UPDATE mrp_runs SET status='COMPUTED',computed_at=now() WHERE id=$1 AND tenant_id=$2",
      [run.id, context.actor.companyId],
    );
    const result = json({
      id: run.id,
      status: 'COMPUTED',
      freezeUntil: run.freeze_until,
      inputHash: hashSnapshot(inputs),
      calculationCount: calculations.rowCount,
      proposalCount: proposals.rowCount,
      ...input,
    });
    await evidence(tx, 'mrp.computed', 'mrp-run', run.id, context, correlationId, result);
    return result;
  }

  private async validateAndRecordBomSnapshot(
    tx: Transaction,
    tenantId: string,
    runId: string,
    asOf: string,
    bomInputs: string,
  ): Promise<void> {
    const invalidBom = await tx.query(
      `WITH RECURSIVE input_bom_versions AS (
        SELECT id,product_item_version_id,output_quantity,effective_at,version,lines
        FROM jsonb_to_recordset($4::jsonb) AS b(id uuid,product_item_version_id uuid,output_quantity numeric,effective_at timestamptz,version integer,lines jsonb)
      ), graph(item_version_id,path,depth,cycle) AS (
        SELECT d.item_version_id,ARRAY[d.item_version_id],0,false FROM mrp_demand_snapshots d WHERE d.tenant_id=$1 AND d.mrp_run_id=$2
        UNION ALL
        SELECT l.component_item_version_id,g.path||l.component_item_version_id,g.depth+1,l.component_item_version_id=ANY(g.path)
        FROM graph g JOIN LATERAL(SELECT b.lines FROM input_bom_versions b WHERE b.product_item_version_id=g.item_version_id AND b.effective_at<=$3 ORDER BY b.effective_at DESC,b.version DESC LIMIT 1)b ON true
        JOIN LATERAL jsonb_to_recordset(b.lines) AS l(component_item_version_id uuid) ON true WHERE NOT g.cycle AND g.depth<21
      ) SELECT 1 FROM graph g WHERE g.cycle OR (g.depth=21 AND EXISTS(
        SELECT 1 FROM input_bom_versions b CROSS JOIN LATERAL jsonb_to_recordset(b.lines) AS l(component_item_version_id uuid)
        WHERE b.product_item_version_id=g.item_version_id
      )) LIMIT 1`,
      [tenantId, runId, asOf, bomInputs],
    );
    if (invalidBom.rowCount)
      throw new DomainError('conflict', 'MRP rejected a cyclic or excessively deep BOM graph');
    await tx.query(
      `INSERT INTO mrp_run_bom_snapshots(tenant_id,mrp_run_id,bom_versions,snapshot_hash)
       VALUES($1,$2,$3::jsonb,encode(sha256(convert_to($3::jsonb::text,'UTF8')),'hex'))`,
      [tenantId, runId, bomInputs],
    );
  }

  public transitionProposal(
    id: string,
    state: 'APPROVED' | 'REJECTED' | 'RELEASED' | 'CANCELLED',
    input: { reason: string; evidence: JsonObject },
    context: Context,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      company(context);
      const current = (
        await tx.query<{ sequence: number; state: string; frozen: boolean }>(
          `SELECT s.sequence,s.state,p.frozen FROM mrp_proposals p JOIN mrp_proposal_effective_states s ON s.proposal_id=p.id AND s.tenant_id=p.tenant_id
           WHERE p.id=$1 AND p.tenant_id=$2 FOR UPDATE OF p`,
          [id, context.actor.companyId],
        )
      ).rows[0];
      if (!current) throw new DomainError('not_found', 'MRP proposal not found');
      const payload = json({ id, state, sequence: current.sequence + 1, ...input });
      const row = (
        await tx.query<{ id: string }>(
          `INSERT INTO mrp_proposal_events(tenant_id,proposal_id,sequence,state,reason,evidence,actor_id,correlation_id,canonical_hash)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [
            context.actor.companyId,
            id,
            current.sequence + 1,
            state,
            input.reason,
            input.evidence,
            context.actor.employeeId,
            correlationId,
            hash(payload),
          ],
        )
      ).rows[0];
      if (!row) throw new Error('MRP proposal event insert failed');
      await evidence(
        tx,
        `mrp-proposal.${state.toLowerCase()}`,
        'mrp-proposal',
        id,
        context,
        correlationId,
        payload,
      );
      return payload;
    });
  }
}
