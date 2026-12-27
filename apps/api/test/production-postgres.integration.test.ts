import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate } from '@kingturf/database';
import { PostgresProductionRepository } from '../src/production-repositories.js';
import { PostgresProductionCostRepository } from '../src/production-cost-repositories.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('DATABASE_URL is required; production PostgreSQL tests may not be skipped');

describe.each([
  { outputQuantity: '1', plannedTotal: '88.500000' },
  { outputQuantity: '10', plannedTotal: '43.500000' },
])(
  'KT-L15 production acceptance with BOM output $outputQuantity',
  ({ outputQuantity, plannedTotal }) => {
    const schema = `production_${randomUUID().replaceAll('-', '')}`;
    const company = randomUUID(),
      team = randomUUID(),
      employee = randomUUID(),
      approver = randomUUID(),
      finishedItem = randomUUID(),
      finishedVersion = randomUUID(),
      materialItem = randomUUID(),
      materialVersion = randomUUID(),
      bom = randomUUID(),
      bomVersion = randomUUID(),
      routing = randomUUID(),
      routingVersion = randomUUID(),
      routingOperation = randomUUID(),
      location = randomUUID(),
      materialLot = randomUUID();
    const context = {
      actor: { companyId: company, employeeId: employee },
      scopes: ['COMPANY'] as const,
      anchors: [],
    };
    let admin: Database,
      db: Database,
      production: PostgresProductionRepository,
      costs: PostgresProductionCostRepository,
      scopedConnection: string;

    beforeAll(async () => {
      admin = new Database(connectionString);
      await admin.query(`CREATE SCHEMA ${schema}`);
      const scoped = new URL(connectionString);
      scoped.searchParams.set('options', `-csearch_path=${schema}`);
      scopedConnection = scoped.toString();
      db = new Database(scoped.toString());
      await migrate(db);
      await db.query(
        "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'PROD','Production','COMPANY')",
        [company],
      );
      await db.query(
        "INSERT INTO organizations(id,owner_organization_id,code,name,organization_type) VALUES($1,$2,'SHOP','Shop','TEAM')",
        [team, company],
      );
      await db.query(
        "INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,'E1','Operator','operator@production.test')",
        [employee, company, team],
      );
      await db.query(
        "INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,'E2','Cost Approver','approver@production.test')",
        [approver, company, team],
      );
      await db.query(
        "INSERT INTO manufacturing_items(id,tenant_id,sku,name,item_type,base_unit_code,created_by) VALUES($1,$2,'FG-1','Finished','FINISHED_GOOD','M2',$3),($4,$2,'RM-1','Material','RAW_MATERIAL','KG',$3)",
        [finishedItem, company, employee, materialItem],
      );
      await db.query(
        "INSERT INTO manufacturing_item_versions(id,tenant_id,item_id,version,status,specification,effective_at,canonical_hash,published_at,created_by) VALUES($1,$3,$4,1,'PUBLISHED','{}',now(),repeat('a',64),now(),$5),($2,$3,$6,1,'PUBLISHED','{}',now(),repeat('b',64),now(),$5)",
        [finishedVersion, materialVersion, company, finishedItem, employee, materialItem],
      );
      await db.query(
        "INSERT INTO manufacturing_boms(id,tenant_id,code,name,product_item_id,created_by) VALUES($1,$2,'BOM-1','BOM',$3,$4)",
        [bom, company, finishedItem, employee],
      );
      // TD-MFG-014：已发布版本的子行不可变（迁移 0078），行项必须在发布之前落到草稿上。
      // 夹具改为「建草稿版本 → 插入行项 → 发布」，端态与原先相同（已发布版本 + 一行组件）。
      await db.query(
        "INSERT INTO manufacturing_bom_versions(id,tenant_id,bom_id,version,product_item_version_id,status,output_quantity,effective_at,canonical_hash,created_by) VALUES($1,$2,$3,1,$4,'DRAFT',$6,now(),repeat('c',64),$5)",
        [bomVersion, company, bom, finishedVersion, employee, outputQuantity],
      );
      await db.query(
        'INSERT INTO manufacturing_bom_lines(tenant_id,bom_version_id,line_number,component_item_version_id,quantity) VALUES($1,$2,1,$3,1)',
        [company, bomVersion, materialVersion],
      );
      await db.query(
        "UPDATE manufacturing_bom_versions SET status='PUBLISHED',published_at=now() WHERE id=$1 AND tenant_id=$2",
        [bomVersion, company],
      );
      await db.query(
        "INSERT INTO manufacturing_routings(id,tenant_id,code,name,product_item_id,created_by) VALUES($1,$2,'RT-1','Routing',$3,$4)",
        [routing, company, finishedItem, employee],
      );
      await db.query(
        "INSERT INTO manufacturing_routing_versions(id,tenant_id,routing_id,version,product_item_version_id,status,effective_at,canonical_hash,created_by) VALUES($1,$2,$3,1,$4,'DRAFT',now(),repeat('d',64),$5)",
        [routingVersion, company, routing, finishedVersion, employee],
      );
      await db.query(
        "INSERT INTO manufacturing_routing_operations(id,tenant_id,routing_version_id,sequence,operation_code,name,work_center_code,setup_minutes,run_minutes_per_unit,instructions) VALUES($1,$2,$3,10,'MAKE','Make','WC-1',1,1,'{}')",
        [routingOperation, company, routingVersion],
      );
      await db.query(
        "UPDATE manufacturing_routing_versions SET status='PUBLISHED',published_at=now() WHERE id=$1 AND tenant_id=$2",
        [routingVersion, company],
      );
      await db.query(
        "INSERT INTO inventory_locations(id,tenant_id,code,name,location_type) VALUES($1,$2,'PROD-1','Production','PRODUCTION')",
        [location, company],
      );
      await db.query(
        "INSERT INTO inventory_lots(id,tenant_id,lot_number,item_version_id,quality_status) VALUES($1,$2,'RM-LOT-1',$3,'RELEASED')",
        [materialLot, company, materialVersion],
      );
      await db.query(
        "INSERT INTO inventory_movements(tenant_id,movement_type,item_version_id,lot_id,location_id,quantity_delta,occurred_at,source_type,source_id,canonical_hash,actor_id,correlation_id) VALUES($1,'ADJUSTMENT_IN',$2,$3,$4,20,now(),'TEST',$5,repeat('e',64),$6,$7)",
        [company, materialVersion, materialLot, location, randomUUID(), employee, randomUUID()],
      );
      production = new PostgresProductionRepository(db);
      costs = new PostgresProductionCostRepository(db);
    });

    afterAll(async () => {
      await db.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.close();
    });

    it('isolates transition and operation report replays by tenant without duplicating evidence', async () => {
      const createOrder = async (orderNumber: string, sourceReference: string) =>
        production.create(
          {
            orderNumber,
            itemVersionId: finishedVersion,
            routingVersionId: routingVersion,
            plannedQuantity: '1',
            plannedStartAt: '2026-08-16',
            plannedDueAt: '2026-08-20',
            sourceReference,
          },
          context,
          randomUUID(),
        );
      const order = await createOrder(
        `REPLAY-${outputQuantity}`,
        `REPLAY-SOURCE-${outputQuantity}`,
      );
      const key = `REPLAY-TRANSITION-${outputQuantity}`;
      const input = { reason: 'Ready', evidence: { reference: 'proof-1' }, idempotencyKey: key };
      const [first, concurrent] = await Promise.all([
        production.transition(order.id as string, 'RELEASED', input, context, randomUUID()),
        production.transition(order.id as string, 'RELEASED', input, context, randomUUID()),
      ]);
      expect(concurrent).toEqual(first);
      const retries = await Promise.all([
        production.transition(order.id as string, 'RELEASED', input, context, randomUUID()),
        production.transition(order.id as string, 'RELEASED', input, context, randomUUID()),
      ]);
      expect(retries).toEqual([first, first]);

      const anotherOrder = await createOrder(
        `REPLAY-OTHER-${outputQuantity}`,
        `REPLAY-OTHER-SOURCE-${outputQuantity}`,
      );
      await expect(
        production.transition(anotherOrder.id as string, 'RELEASED', input, context, randomUUID()),
      ).rejects.toMatchObject({ code: 'conflict' });
      await expect(
        production.transition(order.id as string, 'CANCELLED', input, context, randomUUID()),
      ).rejects.toMatchObject({ code: 'conflict' });
      await expect(
        production.transition(
          order.id as string,
          'RELEASED',
          { ...input, reason: 'Different reason' },
          context,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
      await expect(
        production.transition(
          order.id as string,
          'RELEASED',
          { ...input, evidence: { reference: 'proof-2' } },
          context,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
      await expect(
        production.transition(
          order.id as string,
          'RELEASED',
          input,
          { ...context, actor: { ...context.actor, employeeId: approver } },
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'conflict' });

      const secondTenant = {
        companyId: randomUUID(),
        teamId: randomUUID(),
        employeeId: randomUUID(),
        itemId: randomUUID(),
        itemVersionId: randomUUID(),
        routingId: randomUUID(),
        routingVersionId: randomUUID(),
        routingOperationId: randomUUID(),
      };
      await db.query(
        "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'PROD-2','Production 2','COMPANY')",
        [secondTenant.companyId],
      );
      await db.query(
        "INSERT INTO organizations(id,owner_organization_id,code,name,organization_type) VALUES($1,$2,'SHOP-2','Shop 2','TEAM')",
        [secondTenant.teamId, secondTenant.companyId],
      );
      await db.query(
        "INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,'E3','Other Tenant Operator','other@production.test')",
        [secondTenant.employeeId, secondTenant.companyId, secondTenant.teamId],
      );
      await db.query(
        "INSERT INTO manufacturing_items(id,tenant_id,sku,name,item_type,base_unit_code,created_by) VALUES($1,$2,'FG-2','Finished 2','FINISHED_GOOD','M2',$3)",
        [secondTenant.itemId, secondTenant.companyId, secondTenant.employeeId],
      );
      await db.query(
        "INSERT INTO manufacturing_item_versions(id,tenant_id,item_id,version,status,specification,effective_at,canonical_hash,published_at,created_by) VALUES($1,$2,$3,1,'PUBLISHED','{}',now(),repeat('c',64),now(),$4)",
        [
          secondTenant.itemVersionId,
          secondTenant.companyId,
          secondTenant.itemId,
          secondTenant.employeeId,
        ],
      );
      await db.query(
        "INSERT INTO manufacturing_routings(id,tenant_id,code,name,product_item_id,created_by) VALUES($1,$2,'ROUTE-2','Routing 2',$3,$4)",
        [
          secondTenant.routingId,
          secondTenant.companyId,
          secondTenant.itemId,
          secondTenant.employeeId,
        ],
      );
      await db.query(
        "INSERT INTO manufacturing_routing_versions(id,tenant_id,routing_id,version,product_item_version_id,status,effective_at,canonical_hash,published_at,created_by) VALUES($1,$2,$3,1,$4,'DRAFT',now(),repeat('d',64),NULL,$5)",
        [
          secondTenant.routingVersionId,
          secondTenant.companyId,
          secondTenant.routingId,
          secondTenant.itemVersionId,
          secondTenant.employeeId,
        ],
      );
      await db.query(
        "INSERT INTO manufacturing_routing_operations(id,tenant_id,routing_version_id,sequence,operation_code,name,work_center_code,setup_minutes,run_minutes_per_unit,instructions) VALUES($1,$2,$3,1,'CUT','Cut','WC-2',0,1,'{}')",
        [secondTenant.routingOperationId, secondTenant.companyId, secondTenant.routingVersionId],
      );
      await db.query(
        "UPDATE manufacturing_routing_versions SET status='PUBLISHED',published_at=now() WHERE tenant_id=$1 AND id=$2",
        [secondTenant.companyId, secondTenant.routingVersionId],
      );
      const secondTenantContext = {
        ...context,
        actor: { companyId: secondTenant.companyId, employeeId: secondTenant.employeeId },
      };
      const secondTenantOrder = await production.create(
        {
          orderNumber: 'REPLAY-CROSS-TENANT',
          itemVersionId: secondTenant.itemVersionId,
          routingVersionId: secondTenant.routingVersionId,
          plannedQuantity: '1',
          plannedStartAt: '2026-08-16',
          plannedDueAt: '2026-08-20',
          sourceReference: 'REPLAY-CROSS-TENANT-SOURCE',
        },
        secondTenantContext,
        randomUUID(),
      );
      const otherTenantReceipt = await production.transition(
        secondTenantOrder.id as string,
        'RELEASED',
        input,
        secondTenantContext,
        randomUUID(),
      );
      expect(otherTenantReceipt.sequence).toBe(2);
      expect(otherTenantReceipt.receiptId).not.toBe(first.receiptId);
      const reportInTenant = async (id: string, actor: typeof context.actor) => {
        const scope = { ...context, actor };
        await production.transition(
          id,
          'IN_PROGRESS',
          { ...input, idempotencyKey: randomUUID() },
          scope,
          randomUUID(),
        );
        const operation = await db.query<{ id: string }>(
          'SELECT id FROM production_order_operations WHERE tenant_id=$1 AND production_order_id=$2 ORDER BY sequence LIMIT 1',
          [actor.companyId, id],
        );
        const operationId = operation.rows[0]?.id;
        if (!operationId) throw new Error('Tenant operation missing');
        const body = {
          operationId,
          goodQuantity: '1',
          scrapQuantity: '0',
          laborMinutes: '1',
          machineMinutes: '1',
          startedAt: '2026-08-17T08:00:00Z',
          completedAt: '2026-08-17T08:01:00Z',
          notes: 'Cross-tenant replay',
          idempotencyKey: 'SHARED-REPORT',
        };
        const receipt = await production.reportOperation(id, body, scope, randomUUID());
        expect(await production.reportOperation(id, body, scope, randomUUID())).toEqual(receipt);
        return receipt.id;
      };
      const reportId = await reportInTenant(order.id as string, context.actor);
      expect(
        await reportInTenant(secondTenantOrder.id as string, secondTenantContext.actor),
      ).not.toBe(reportId);

      const evidenceCounts = await db.query<{
        audit_count: number;
        outbox_count: number;
        event_count: number;
      }>(
        `SELECT
          (SELECT count(*)::int FROM audit_events WHERE target_type='production-order' AND target_id=$2 AND action='production-order.released') audit_count,
          (SELECT count(*)::int FROM domain_event_outbox WHERE tenant_id=$1 AND aggregate_type='production-order' AND aggregate_id=$2 AND event_type='production-order.released') outbox_count,
          (SELECT count(*)::int FROM production_order_events WHERE tenant_id=$1 AND production_order_id=$2 AND idempotency_key=$3) event_count`,
        [company, order.id, key],
      );
      expect(evidenceCounts.rows).toEqual([{ audit_count: 1, outbox_count: 1, event_count: 1 }]);
    });

    it('executes and freezes order, material, operation, roll, inventory, and state evidence', async () => {
      const order = await production.create(
        {
          orderNumber: 'WO-1',
          itemVersionId: finishedVersion,
          routingVersionId: routingVersion,
          plannedQuantity: '10',
          plannedStartAt: '2026-08-16',
          plannedDueAt: '2026-08-20',
          sourceReference: 'TEST-WO-1',
        },
        context,
        randomUUID(),
      );
      await production.transition(
        order.id as string,
        'RELEASED',
        { reason: 'Ready', evidence: {}, idempotencyKey: 'WO-1-RELEASE' },
        context,
        randomUUID(),
      );
      await production.transition(
        order.id as string,
        'IN_PROGRESS',
        { reason: 'Start', evidence: {}, idempotencyKey: 'WO-1-START' },
        context,
        randomUUID(),
      );
      const issueInput = {
        transactionType: 'ISSUE',
        itemVersionId: materialVersion,
        lotId: materialLot,
        locationId: location,
        quantity: '10',
        reason: 'BOM issue',
        occurredAt: '2026-08-17T08:00:00Z',
        idempotencyKey: 'WO-1-ISSUE',
      } as const;
      const issue = await production.transactMaterial(
        order.id as string,
        issueInput,
        context,
        randomUUID(),
      );
      await production.transactMaterial(
        order.id as string,
        {
          transactionType: 'RETURN',
          itemVersionId: materialVersion,
          lotId: materialLot,
          locationId: location,
          quantity: '2',
          reason: 'Unused return',
          occurredAt: '2026-08-17T08:30:00Z',
          idempotencyKey: 'WO-1-RETURN',
        },
        context,
        randomUUID(),
      );
      const listed = await production.list(context);
      const operation = (listed[0]?.operations as { id: string }[])[0];
      expect(operation).toBeDefined();
      const reportInput = {
        operationId: operation?.id ?? '',
        goodQuantity: '10',
        scrapQuantity: '1',
        laborMinutes: '60',
        machineMinutes: '55',
        startedAt: '2026-08-17T08:00:00Z',
        completedAt: '2026-08-17T09:00:00Z',
        notes: 'Completed',
        idempotencyKey: 'WO-1-REPORT',
      };
      const report = await production.reportOperation(
        order.id as string,
        reportInput,
        context,
        randomUUID(),
      );
      await expect(
        production.reportOperation(
          order.id as string,
          {
            operationId: operation?.id ?? '',
            goodQuantity: '1',
            scrapQuantity: '0',
            laborMinutes: '1',
            machineMinutes: '1',
            startedAt: '2026-08-17T09:00:00Z',
            completedAt: '2026-08-17T09:01:00Z',
            notes: 'Excess',
            idempotencyKey: 'WO-1-REPORT-EXCESS',
          },
          context,
          randomUUID(),
        ),
      ).rejects.toThrow(/exceeds planned/u);
      await production.createOutput(
        order.id as string,
        {
          operationReportId: report.id as string,
          itemVersionId: finishedVersion,
          rollNumber: 'ROLL-1',
          lotNumber: 'FG-LOT-1',
          locationId: location,
          quantity: '10',
          manufacturedAt: '2026-08-17',
        },
        context,
        randomUUID(),
      );
      await production.transition(
        order.id as string,
        'COMPLETED',
        { reason: 'Done', evidence: {}, idempotencyKey: 'WO-1-COMPLETE' },
        context,
        randomUUID(),
      );
      const policy = await costs.createPolicy(
        {
          version: 1,
          currency: 'CNY',
          laborRatePerHour: '60',
          machineRatePerHour: '120',
          overheadRatePerMachineHour: '30',
          effectiveFrom: '2026-08-01',
          sourceReference: 'COST-POLICY-1',
          materialRates: [
            { itemVersionId: materialVersion, unitCost: '5', sourceReference: 'RM-1-STANDARD' },
          ],
        },
        context,
        randomUUID(),
      );
      const calculationInput = {
        productionOrderId: order.id as string,
        policyId: policy.id,
        runNumber: 'COST-WO-1',
        idempotencyKey: 'COST-WO-1-CALC',
      };
      const costRun = await costs.calculate(calculationInput, context, randomUUID());
      expect(costRun.plannedTotal).toBe(plannedTotal);
      expect(costRun.actualTotal).toBe('237.500000');
      await expect(costs.calculate(calculationInput, context, randomUUID())).resolves.toMatchObject(
        {
          id: costRun.id,
          receiptId: costRun.receiptId,
        },
      );
      await expect(
        costs.calculate(
          calculationInput,
          { ...context, actor: { companyId: company, employeeId: approver } },
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
      expect(
        (
          await db.query<{ count: number }>(
            `SELECT count(*)::int count FROM audit_events
             WHERE action='manufacturing-cost.calculated' AND target_id=$1`,
            [costRun.id],
          )
        ).rows,
      ).toEqual([{ count: 1 }]);
      const expectedCostActivity = {
        receiptId: costRun.receiptId,
        costRunId: costRun.id,
        productionOrderId: order.id,
        revisionNumber: 1,
        state: 'CALCULATED',
      };
      expect(
        (
          await db.query<{ metadata: unknown }>(
            `SELECT metadata FROM audit_events
             WHERE action='manufacturing-cost.calculated' AND target_id=$1`,
            [costRun.id],
          )
        ).rows,
      ).toEqual([{ metadata: expectedCostActivity }]);
      expect(
        (
          await db.query<{ payload: unknown }>(
            `SELECT payload FROM domain_event_outbox
             WHERE event_type='manufacturing-cost.calculated' AND aggregate_id=$1`,
            [costRun.id],
          )
        ).rows,
      ).toEqual([{ payload: expectedCostActivity }]);
      expect(
        (
          await db.query<{ count: number }>(
            `SELECT count(*)::int count FROM domain_event_outbox
             WHERE event_type='manufacturing-cost.calculated' AND aggregate_id=$1`,
            [costRun.id],
          )
        ).rows,
      ).toEqual([{ count: 1 }]);
      await expect(
        costs.decide(
          costRun.id,
          'APPROVED',
          { reason: 'Self approval', evidence: {}, idempotencyKey: 'COST-WO-1-SELF' },
          context,
          randomUUID(),
        ),
      ).rejects.toThrow(/cannot approve/u);
      const financeContext = {
        ...context,
        actor: { companyId: company, employeeId: approver },
      };
      const competingDecisions = await Promise.allSettled([
        costs.decide(
          costRun.id,
          'APPROVED',
          {
            reason: 'Finance approved',
            evidence: { review: 'OK' },
            idempotencyKey: 'COST-WO-1-APPROVE',
          },
          financeContext,
          randomUUID(),
        ),
        costs.decide(
          costRun.id,
          'REJECTED',
          {
            reason: 'Finance requires revision',
            evidence: { review: 'REVISE' },
            idempotencyKey: 'COST-WO-1-REJECT',
          },
          financeContext,
          randomUUID(),
        ),
      ]);
      const winningDecision = competingDecisions.find((result) => result.status === 'fulfilled');
      const losingDecision = competingDecisions.find((result) => result.status === 'rejected');
      if (!winningDecision || !losingDecision)
        throw new Error('Expected one cost decision winner and one conflicting decision');
      expect(competingDecisions.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(losingDecision.reason).toMatchObject({ code: 'conflict' });
      let approvedCostRun = costRun;
      let approvedDecisionReceiptId: string;
      if (winningDecision.value.state === 'REJECTED') {
        approvedCostRun = await costs.calculate(
          {
            ...calculationInput,
            runNumber: 'COST-WO-1-R2',
            idempotencyKey: 'COST-WO-1-CALC-R2',
            expectedRejectedRunId: costRun.id,
          },
          context,
          randomUUID(),
        );
        const revisedApproval = await costs.decide(
          approvedCostRun.id,
          'APPROVED',
          {
            reason: 'Revised cost approved',
            evidence: { review: 'REVISED' },
            idempotencyKey: 'COST-WO-1-APPROVE-R2',
          },
          financeContext,
          randomUUID(),
        );
        approvedDecisionReceiptId = revisedApproval.receiptId;
      } else {
        approvedDecisionReceiptId = winningDecision.value.receiptId;
      }
      const approvalReplay = await costs.decide(
        approvedCostRun.id,
        'APPROVED',
        {
          reason: approvedCostRun.id === costRun.id ? 'Finance approved' : 'Revised cost approved',
          evidence: approvedCostRun.id === costRun.id ? { review: 'OK' } : { review: 'REVISED' },
          idempotencyKey:
            approvedCostRun.id === costRun.id ? 'COST-WO-1-APPROVE' : 'COST-WO-1-APPROVE-R2',
        },
        financeContext,
        randomUUID(),
      );
      const decisionArtifacts = (
        await db.query<{ audit_count: number; outbox_count: number }>(
          `SELECT
             (SELECT count(*)::int FROM audit_events WHERE action='manufacturing-cost.approved' AND target_id=$1) audit_count,
             (SELECT count(*)::int FROM domain_event_outbox WHERE event_type='manufacturing-cost.approved' AND aggregate_id=$1) outbox_count`,
          [approvedCostRun.id],
        )
      ).rows[0];
      expect(decisionArtifacts).toEqual({ audit_count: 1, outbox_count: 1 });
      expect(approvalReplay.receiptId).toBe(approvedDecisionReceiptId);
      await expect(costs.calculate(calculationInput, context, randomUUID())).resolves.toMatchObject(
        {
          id: costRun.id,
          receiptId: costRun.receiptId,
          state: 'CALCULATED',
        },
      );
      const approvedActivity = {
        receiptId: approvedDecisionReceiptId,
        costRunId: approvedCostRun.id,
        productionOrderId: approvedCostRun.productionOrderId,
        revisionNumber: approvedCostRun.revisionNumber,
        state: 'APPROVED',
      };
      expect(
        (
          await db.query<{ metadata: unknown }>(
            `SELECT metadata FROM audit_events
             WHERE action='manufacturing-cost.approved' AND target_id=$1`,
            [approvedCostRun.id],
          )
        ).rows,
      ).toEqual([{ metadata: approvedActivity }]);
      expect(
        (
          await db.query<{ payload: unknown }>(
            `SELECT payload FROM domain_event_outbox
             WHERE event_type='manufacturing-cost.approved' AND aggregate_id=$1`,
            [approvedCostRun.id],
          )
        ).rows,
      ).toEqual([{ payload: approvedActivity }]);
      await production.transition(
        order.id as string,
        'CLOSED',
        { reason: 'Closed', evidence: {}, idempotencyKey: 'WO-1-CLOSE' },
        context,
        randomUUID(),
      );
      // 关单后仍可确认已提交的执行回执，不重新执行库存或报工写入。
      expect(
        await production.transactMaterial(order.id as string, issueInput, context, randomUUID()),
      ).toEqual(issue);
      expect(
        await production.reportOperation(order.id as string, reportInput, context, randomUUID()),
      ).toEqual(report);
      const result = (await production.list(context))[0];
      expect(result?.state).toBe('CLOSED');
      expect(result?.materials).toHaveLength(2);
      expect(result?.reports).toHaveLength(1);
      expect(result?.rolls).toHaveLength(1);
      await expect(
        db.query('UPDATE production_operation_reports SET notes=notes WHERE tenant_id=$1', [
          company,
        ]),
      ).rejects.toThrow(/immutable/u);
      await expect(
        db.query('UPDATE production_rolls SET quantity=quantity WHERE tenant_id=$1', [company]),
      ).rejects.toThrow(/immutable/u);
      const balance = await db.query<{ quantity: string }>(
        'SELECT quantity FROM inventory_balances WHERE tenant_id=$1 AND lot_id=$2',
        [company, materialLot],
      );
      expect(Number(balance.rows[0]?.quantity)).toBe(12);
    });
    it('TD-COST-003: aggregates one actual material movement once across duplicate BOM lines', async () => {
      // TD-MFG-014：已发布的第 1 版不能再追加行项。重复组件行改为经「新草稿 → 发布」建立：
      // 同一 BOM 的第 2 版带两行相同组件，发布时间晚于第 1 版，成本计算选用的就是它
      // （production-cost-repositories：ORDER BY published_at DESC LIMIT 1），场景与原先相同。
      const duplicateBomVersion = randomUUID();
      await db.query(
        "INSERT INTO manufacturing_bom_versions(id,tenant_id,bom_id,version,product_item_version_id,status,output_quantity,effective_at,canonical_hash,created_by) VALUES($1,$2,$3,2,$4,'DRAFT',$5,now(),repeat('e',64),$6)",
        [duplicateBomVersion, company, bom, finishedVersion, outputQuantity, employee],
      );
      for (const lineNumber of [1, 2])
        await db.query(
          'INSERT INTO manufacturing_bom_lines(tenant_id,bom_version_id,line_number,component_item_version_id,quantity) VALUES($1,$2,$3,$4,1)',
          [company, duplicateBomVersion, lineNumber, materialVersion],
        );
      await db.query(
        "UPDATE manufacturing_bom_versions SET status='PUBLISHED',published_at=now() WHERE id=$1 AND tenant_id=$2",
        [duplicateBomVersion, company],
      );
      const order = await production.create(
        {
          orderNumber: `DUPLICATE-BOM-${outputQuantity}`,
          itemVersionId: finishedVersion,
          routingVersionId: routingVersion,
          plannedQuantity: '10',
          plannedStartAt: '2026-08-16',
          plannedDueAt: '2026-08-20',
          sourceReference: 'TD-COST-003',
        },
        context,
        randomUUID(),
      );
      if (typeof order.id !== 'string') throw new Error('Order ID missing');
      expect(
        (
          await db.query<{ bom_version_id: string }>(
            'SELECT bom_version_id FROM production_orders WHERE tenant_id=$1 AND id=$2',
            [company, order.id],
          )
        ).rows[0]?.bom_version_id,
      ).toBe(duplicateBomVersion);
      const laterBomVersion = randomUUID();
      await db.query(
        "INSERT INTO manufacturing_bom_versions(id,tenant_id,bom_id,version,product_item_version_id,status,output_quantity,effective_at,canonical_hash,created_by) VALUES($1,$2,$3,3,$4,'DRAFT',$5,now(),repeat('f',64),$6)",
        [laterBomVersion, company, bom, finishedVersion, outputQuantity, employee],
      );
      await db.query(
        'INSERT INTO manufacturing_bom_lines(tenant_id,bom_version_id,line_number,component_item_version_id,quantity) VALUES($1,$2,1,$3,100)',
        [company, laterBomVersion, materialVersion],
      );
      await db.query(
        "UPDATE manufacturing_bom_versions SET status='PUBLISHED',published_at=now() WHERE id=$1 AND tenant_id=$2",
        [laterBomVersion, company],
      );
      const orderDetail = await production.findProductionOrder(order.id, context, {
        materialRequirements: true,
      });
      expect(orderDetail?.bomVersion).toMatchObject({
        id: duplicateBomVersion,
        version: 2,
        frozen: true,
      });
      expect(orderDetail?.materialRequirements).toHaveLength(2);
      for (const state of ['RELEASED', 'IN_PROGRESS'] as const)
        await production.transition(
          order.id,
          state,
          { reason: 'Duplicate BOM setup', evidence: {}, idempotencyKey: randomUUID() },
          context,
          randomUUID(),
        );
      await production.transactMaterial(
        order.id,
        {
          transactionType: 'ISSUE',
          itemVersionId: materialVersion,
          lotId: materialLot,
          locationId: location,
          quantity: '8',
          reason: 'Single actual movement for duplicate component',
          occurredAt: '2026-08-17T08:00:00Z',
          idempotencyKey: randomUUID(),
        },
        context,
        randomUUID(),
      );
      const operation = (
        await db.query<{ id: string }>(
          'SELECT id FROM production_order_operations WHERE production_order_id=$1',
          [order.id],
        )
      ).rows[0];
      if (!operation) throw new Error('Operation missing');
      const report = await production.reportOperation(
        order.id,
        {
          operationId: operation.id,
          goodQuantity: '10',
          scrapQuantity: '0',
          laborMinutes: '1',
          machineMinutes: '1',
          startedAt: '2026-08-17T09:00:00Z',
          completedAt: '2026-08-17T09:01:00Z',
          notes: 'Duplicate BOM cost sample',
          idempotencyKey: randomUUID(),
        },
        context,
        randomUUID(),
      );
      await production.createOutput(
        order.id,
        {
          operationReportId: report.id as string,
          itemVersionId: finishedVersion,
          rollNumber: `DUP-ROLL-${outputQuantity}`,
          lotNumber: `DUP-LOT-${outputQuantity}`,
          locationId: location,
          quantity: '10',
          manufacturedAt: '2026-08-17',
        },
        context,
        randomUUID(),
      );
      await production.transition(
        order.id,
        'COMPLETED',
        { reason: 'Duplicate BOM complete', evidence: {}, idempotencyKey: randomUUID() },
        context,
        randomUUID(),
      );
      const policy = await costs.createPolicy(
        {
          version: 700 + Number(outputQuantity),
          currency: 'CNY',
          laborRatePerHour: '60',
          machineRatePerHour: '120',
          overheadRatePerMachineHour: '30',
          effectiveFrom: '2026-08-01',
          sourceReference: 'TD-COST-003-POLICY',
          materialRates: [
            { itemVersionId: materialVersion, unitCost: '5', sourceReference: 'TD-COST-003-RATE' },
          ],
        },
        context,
        randomUUID(),
      );
      const costRun = await costs.calculate(
        {
          productionOrderId: order.id,
          policyId: policy.id,
          runNumber: `DUP-COST-${outputQuantity}`,
          idempotencyKey: randomUUID(),
        },
        context,
        randomUUID(),
      );
      expect(costRun.materialSnapshot).toHaveLength(2);
      expect(costRun.materialSnapshot[0]?.actual_quantity).toBe('8.000000');
      expect(costRun.materialSnapshot[1]?.actual_quantity).toBe('8.000000');
      expect(costRun.bomVersionId).toBe(duplicateBomVersion);
      expect(costRun.actualTotal).toBe('43.500000');
      expect(
        (
          await db.query<{ bom_version_id: string; order_bom_version_id: string }>(
            'SELECT bom_version_id,order_bom_version_id FROM production_cost_current_runs WHERE tenant_id=$1 AND production_order_id=$2',
            [company, order.id],
          )
        ).rows,
      ).toEqual([
        { bom_version_id: duplicateBomVersion, order_bom_version_id: duplicateBomVersion },
      ]);
    });
    it('TD-MFG-016: keeps no-effective-BOM orders nullable and preserves their dynamic read fallback', async () => {
      const noBomItemVersion = randomUUID();
      const noBomRoutingVersion = randomUUID();
      await db.query(
        "INSERT INTO manufacturing_item_versions(id,tenant_id,item_id,version,status,specification,effective_at,canonical_hash,published_at,created_by) VALUES($1,$2,$3,2,'PUBLISHED','{}',now(),repeat('1',64),now(),$4)",
        [noBomItemVersion, company, finishedItem, employee],
      );
      await db.query(
        "INSERT INTO manufacturing_routing_versions(id,tenant_id,routing_id,version,product_item_version_id,status,effective_at,canonical_hash,created_by) VALUES($1,$2,$3,2,$4,'DRAFT',now(),repeat('2',64),$5)",
        [noBomRoutingVersion, company, routing, noBomItemVersion, employee],
      );
      await db.query(
        "INSERT INTO manufacturing_routing_operations(tenant_id,routing_version_id,sequence,operation_code,name,work_center_code,setup_minutes,run_minutes_per_unit,instructions) VALUES($1,$2,10,'MAKE','Make','WC-1',1,1,'{}')",
        [company, noBomRoutingVersion],
      );
      await db.query(
        "UPDATE manufacturing_routing_versions SET status='PUBLISHED',published_at=now() WHERE tenant_id=$1 AND id=$2",
        [company, noBomRoutingVersion],
      );
      const order = await production.create(
        {
          orderNumber: `NO-BOM-${outputQuantity}`,
          itemVersionId: noBomItemVersion,
          routingVersionId: noBomRoutingVersion,
          plannedQuantity: '1',
          plannedStartAt: '2026-08-16',
          plannedDueAt: '2026-08-20',
          sourceReference: 'TD-MFG-016-NO-BOM',
        },
        context,
        randomUUID(),
      );
      expect(
        (
          await db.query<{ bom_version_id: string | null }>(
            'SELECT bom_version_id FROM production_orders WHERE tenant_id=$1 AND id=$2',
            [company, order.id],
          )
        ).rows[0]?.bom_version_id,
      ).toBeNull();
      const emptyDetail = await production.findProductionOrder(order.id as string, context, {
        materialRequirements: true,
      });
      expect(emptyDetail?.bomVersion).toMatchObject({
        id: null,
        version: null,
        frozen: false,
      });
      expect(emptyDetail?.materialRequirements).toEqual([]);

      const noBom = randomUUID();
      const dynamicBomVersion = randomUUID();
      await db.query(
        "INSERT INTO manufacturing_boms(id,tenant_id,code,name,product_item_id,created_by) VALUES($1,$2,$3,'Later BOM',$4,$5)",
        [noBom, company, `DYNAMIC-${outputQuantity}`, finishedItem, employee],
      );
      await db.query(
        "INSERT INTO manufacturing_bom_versions(id,tenant_id,bom_id,version,product_item_version_id,status,output_quantity,effective_at,canonical_hash,created_by) VALUES($1,$2,$3,1,$4,'DRAFT',1,now(),repeat('3',64),$5)",
        [dynamicBomVersion, company, noBom, noBomItemVersion, employee],
      );
      await db.query(
        'INSERT INTO manufacturing_bom_lines(tenant_id,bom_version_id,line_number,component_item_version_id,quantity) VALUES($1,$2,1,$3,2)',
        [company, dynamicBomVersion, materialVersion],
      );
      await db.query(
        "UPDATE manufacturing_bom_versions SET status='PUBLISHED',published_at=now() WHERE tenant_id=$1 AND id=$2",
        [company, dynamicBomVersion],
      );
      const dynamicDetail = await production.findProductionOrder(order.id as string, context, {
        materialRequirements: true,
      });
      expect(dynamicDetail?.bomVersion).toMatchObject({
        id: dynamicBomVersion,
        version: 1,
        frozen: false,
      });
      expect(dynamicDetail?.materialRequirements).toHaveLength(1);
    });
    it('TD-COST-002: allows one serialized revision after rejection and keeps close gated on the latest approval', async () => {
      const completeWorkOrder = async (orderNumber: string, reference: string): Promise<string> => {
        const order = await production.create(
          {
            orderNumber,
            itemVersionId: finishedVersion,
            routingVersionId: routingVersion,
            plannedQuantity: '1',
            plannedStartAt: '2026-08-16',
            plannedDueAt: '2026-08-20',
            sourceReference: `TEST-${reference}`,
          },
          context,
          randomUUID(),
        );
        if (typeof order.id !== 'string') throw new Error('Order ID missing');
        for (const state of ['RELEASED', 'IN_PROGRESS'] as const)
          await production.transition(
            order.id,
            state,
            { reason: 'Synthetic revision setup', evidence: {}, idempotencyKey: randomUUID() },
            context,
            randomUUID(),
          );
        const operation = (
          await db.query<{ id: string }>(
            'SELECT id FROM production_order_operations WHERE production_order_id=$1',
            [order.id],
          )
        ).rows[0];
        if (!operation) throw new Error('Operation missing');
        const report = await production.reportOperation(
          order.id,
          {
            operationId: operation.id,
            goodQuantity: '1',
            scrapQuantity: '0',
            laborMinutes: '1',
            machineMinutes: '1',
            startedAt: '2026-08-17T09:00:00Z',
            completedAt: '2026-08-17T09:01:00Z',
            notes: 'Synthetic report',
            idempotencyKey: randomUUID(),
          },
          context,
          randomUUID(),
        );
        await production.createOutput(
          order.id,
          {
            operationReportId: report.id as string,
            itemVersionId: finishedVersion,
            rollNumber: `${reference}-ROLL-${outputQuantity}`,
            lotNumber: `${reference}-LOT-${outputQuantity}`,
            locationId: location,
            quantity: '1',
            manufacturedAt: '2026-08-17',
          },
          context,
          randomUUID(),
        );
        await production.transition(
          order.id,
          'COMPLETED',
          { reason: 'Completed', evidence: {}, idempotencyKey: randomUUID() },
          context,
          randomUUID(),
        );
        return order.id;
      };
      const orderId = await completeWorkOrder('REJECT-WO', 'REJECT');
      const competingOrderId = await completeWorkOrder('REJECT-WO-OTHER', 'COMPETING');
      const policy = await costs.createPolicy(
        {
          version: 99,
          currency: 'CNY',
          laborRatePerHour: '60',
          machineRatePerHour: '120',
          overheadRatePerMachineHour: '30',
          effectiveFrom: '2026-08-01',
          sourceReference: 'REJECT-POLICY',
          materialRates: [
            { itemVersionId: materialVersion, unitCost: '5', sourceReference: 'FIXED' },
          ],
        },
        context,
        randomUUID(),
      );
      const sharedCalculationKey = randomUUID();
      const competingInputs = [
        {
          productionOrderId: orderId,
          policyId: policy.id,
          runNumber: 'REJECT-COST-RACE-A',
          idempotencyKey: sharedCalculationKey,
        },
        {
          productionOrderId: competingOrderId,
          policyId: policy.id,
          runNumber: 'REJECT-COST-RACE-B',
          idempotencyKey: sharedCalculationKey,
        },
      ] as const;
      const competingCalculations = await Promise.allSettled([
        costs.calculate(competingInputs[0], context, randomUUID()),
        costs.calculate(competingInputs[1], context, randomUUID()),
      ]);
      const calculationWinner = competingCalculations.find(
        (result) => result.status === 'fulfilled',
      );
      const calculationLoser = competingCalculations.find((result) => result.status === 'rejected');
      if (!calculationWinner || !calculationLoser)
        throw new Error('Expected one calculation to reserve the tenant-scoped key');
      expect(competingCalculations.filter((result) => result.status === 'fulfilled')).toHaveLength(
        1,
      );
      expect(calculationLoser.reason).toMatchObject({ code: 'conflict' });
      expect(
        (
          await db.query<{ run_count: number; event_count: number }>(
            `SELECT
               (SELECT count(*)::int FROM production_cost_runs WHERE tenant_id=$1 AND idempotency_key=$2) run_count,
               (SELECT count(*)::int FROM production_cost_run_events WHERE tenant_id=$1 AND idempotency_key=$2||':calculated') event_count`,
            [company, sharedCalculationKey],
          )
        ).rows,
      ).toEqual([{ run_count: 1, event_count: 1 }]);
      const occupiedOrderId = calculationWinner.value.productionOrderId;
      const orderIdForRevision = occupiedOrderId === orderId ? competingOrderId : orderId;
      const input = {
        productionOrderId: orderIdForRevision,
        policyId: policy.id,
        runNumber: 'REJECT-COST-1',
        idempotencyKey: randomUUID(),
      };
      const firstCorrelationId = randomUUID();
      const first = await costs.calculate(input, context, firstCorrelationId);
      const firstEvent = (
        await db.query<{ id: string; correlation_id: string }>(
          "SELECT id,correlation_id FROM production_cost_run_events WHERE tenant_id=$1 AND cost_run_id=$2 AND state='CALCULATED'",
          [company, first.id],
        )
      ).rows[0];
      expect(firstEvent).toEqual({ id: first.receiptId, correlation_id: firstCorrelationId });
      const orderBomVersionId = first.bomVersionId;
      const rejectionCorrelationIds = [randomUUID(), randomUUID()] as const;
      const rejectionKey = randomUUID();
      const rejectionInput = {
        reason: 'Synthetic finance rejection',
        evidence: { review: 'REVISE' },
        idempotencyKey: rejectionKey,
      };
      const rejectionContext = {
        ...context,
        actor: { companyId: company, employeeId: approver },
      };
      const concurrentRejections = await Promise.all([
        costs.decide(
          first.id,
          'REJECTED',
          rejectionInput,
          rejectionContext,
          rejectionCorrelationIds[0],
        ),
        costs.decide(
          first.id,
          'REJECTED',
          rejectionInput,
          rejectionContext,
          rejectionCorrelationIds[1],
        ),
      ]);
      const rejectionDecision = concurrentRejections[0];
      expect(concurrentRejections.map((decision) => decision.receiptId)).toEqual([
        rejectionDecision.receiptId,
        rejectionDecision.receiptId,
      ]);
      await expect(
        costs.decide(first.id, 'APPROVED', rejectionInput, rejectionContext, randomUUID()),
      ).rejects.toMatchObject({ code: 'conflict' });
      await expect(
        costs.decide(
          first.id,
          'REJECTED',
          { ...rejectionInput, reason: 'Changed request under same key' },
          rejectionContext,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
      await expect(
        costs.decide(
          first.id,
          'REJECTED',
          { ...rejectionInput, evidence: { review: 'CHANGED' } },
          rejectionContext,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
      await expect(
        costs.decide(
          first.id,
          'REJECTED',
          rejectionInput,
          { ...context, actor: { companyId: company, employeeId: employee } },
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
      expect(
        (
          await db.query<{ count: number }>(
            `SELECT count(*)::int count FROM production_cost_run_events
             WHERE tenant_id=$1 AND cost_run_id=$2 AND idempotency_key=$3`,
            [company, first.id, rejectionKey],
          )
        ).rows,
      ).toEqual([{ count: 1 }]);
      const rejectionEvent = (
        await db.query<{ id: string; correlation_id: string }>(
          "SELECT id,correlation_id FROM production_cost_run_events WHERE tenant_id=$1 AND cost_run_id=$2 AND state='REJECTED'",
          [company, first.id],
        )
      ).rows[0];
      expect(rejectionEvent?.id).toBe(rejectionDecision.receiptId);
      expect(rejectionCorrelationIds).toContain(rejectionEvent?.correlation_id);
      expect(
        (
          await db.query<{ audit_count: number; outbox_count: number }>(
            `SELECT
               (SELECT count(*)::int FROM audit_events WHERE action='manufacturing-cost.rejected' AND target_id=$1) audit_count,
               (SELECT count(*)::int FROM domain_event_outbox WHERE event_type='manufacturing-cost.rejected' AND aggregate_id=$1) outbox_count`,
            [first.id],
          )
        ).rows,
      ).toEqual([{ audit_count: 1, outbox_count: 1 }]);
      const rejectionActivity = {
        receiptId: rejectionDecision.receiptId,
        costRunId: first.id,
        productionOrderId: orderIdForRevision,
        revisionNumber: 1,
        state: 'REJECTED',
      };
      expect(
        (
          await db.query<{ metadata: unknown }>(
            `SELECT metadata FROM audit_events
             WHERE action='manufacturing-cost.rejected' AND target_id=$1`,
            [first.id],
          )
        ).rows,
      ).toEqual([{ metadata: rejectionActivity }]);
      expect(
        (
          await db.query<{ payload: unknown }>(
            `SELECT payload FROM domain_event_outbox
             WHERE event_type='manufacturing-cost.rejected' AND aggregate_id=$1`,
            [first.id],
          )
        ).rows,
      ).toEqual([{ payload: rejectionActivity }]);
      expect(
        (
          await db.query<{ id: string; revision_number: number; state: string }>(
            'SELECT id,revision_number,state FROM production_cost_current_runs WHERE tenant_id=$1 AND production_order_id=$2',
            [company, orderIdForRevision],
          )
        ).rows,
      ).toEqual([{ id: first.id, revision_number: 1, state: 'REJECTED' }]);
      await expect(
        production.transition(
          orderIdForRevision,
          'CLOSED',
          { reason: 'Current cost revision rejected', evidence: {}, idempotencyKey: randomUUID() },
          context,
          randomUUID(),
        ),
      ).rejects.toMatchObject({
        code: 'conflict',
        message: '工单最新成本版本尚未批准，暂不能关闭工单',
      });
      const revisionInput = {
        ...input,
        runNumber: 'REJECT-COST-R2',
        idempotencyKey: randomUUID(),
        expectedRejectedRunId: first.id,
      };
      const competingRevisionInput = {
        ...revisionInput,
        runNumber: 'REJECT-COST-R2-RACE',
        idempotencyKey: randomUUID(),
      };
      const raceCorrelationIds = [randomUUID(), randomUUID()] as const;
      const raceInputs = [revisionInput, competingRevisionInput] as const;
      const attempts = await Promise.allSettled([
        costs.calculate(raceInputs[0], context, raceCorrelationIds[0]),
        costs.calculate(raceInputs[1], context, raceCorrelationIds[1]),
      ]);
      const successful = attempts.filter((result) => result.status === 'fulfilled');
      expect(successful).toHaveLength(1);
      const rejected = attempts.filter((result) => result.status === 'rejected');
      expect(rejected).toHaveLength(1);
      const rejectedAttempt = attempts.find((result) => result.status === 'rejected');
      const successfulAttempt = attempts.find((result) => result.status === 'fulfilled');
      if (!rejectedAttempt || !successfulAttempt)
        throw new Error('Expected one successful cost revision and one conflict');
      expect(rejectedAttempt.reason).toMatchObject({ code: 'conflict' });
      const revision = successfulAttempt.value;
      expect(revision.revisionNumber).toBe(2);
      expect(revision.supersedesCostRunId).toBe(first.id);
      expect(revision.bomVersionId).toBe(orderBomVersionId);
      const revisionEvent = (
        await db.query<{ id: string; correlation_id: string }>(
          `SELECT id,correlation_id FROM production_cost_run_events
            WHERE tenant_id=$1 AND cost_run_id=$2 AND state='CALCULATED'`,
          [company, revision.id],
        )
      ).rows[0];
      expect(revisionEvent?.id).toBe(revision.receiptId);
      expect(raceCorrelationIds).toContain(revisionEvent?.correlation_id);
      const acceptedRaceIndex = raceCorrelationIds.indexOf(
        revisionEvent?.correlation_id as (typeof raceCorrelationIds)[number],
      );
      expect(acceptedRaceIndex).toBeGreaterThanOrEqual(0);
      const acceptedRevisionInput = raceInputs[acceptedRaceIndex];
      if (!acceptedRevisionInput) throw new Error('Could not identify the accepted cost revision');
      await expect(
        costs.calculate(acceptedRevisionInput, context, randomUUID()),
      ).resolves.toMatchObject({
        id: revision.id,
        receiptId: revision.receiptId,
        revisionNumber: 2,
        supersedesCostRunId: first.id,
      });
      await expect(
        production.transition(
          orderIdForRevision,
          'CLOSED',
          { reason: 'Must remain blocked', evidence: {}, idempotencyKey: randomUUID() },
          context,
          randomUUID(),
        ),
      ).rejects.toMatchObject({
        code: 'conflict',
        message: '工单最新成本版本尚未批准，暂不能关闭工单',
      });
      const history = await db.query<{
        id: string;
        revision_number: number;
        state: string;
        supersedes_cost_run_id: string | null;
        bom_version_id: string | null;
        order_bom_version_id: string | null;
      }>(
        `SELECT r.id,r.revision_number,r.state,r.supersedes_cost_run_id,r.bom_version_id,r.order_bom_version_id
         FROM production_cost_current_runs r WHERE r.tenant_id=$1 AND r.production_order_id=$2`,
        [company, orderIdForRevision],
      );
      expect(history.rows).toEqual([
        {
          id: revision.id,
          revision_number: 2,
          state: 'CALCULATED',
          supersedes_cost_run_id: first.id,
          bom_version_id: orderBomVersionId,
          order_bom_version_id: orderBomVersionId,
        },
      ]);
      expect(
        (
          await db.query<{ n: number }>(
            "SELECT count(*)::int n FROM production_cost_runs r JOIN production_cost_run_effective_states s ON s.tenant_id=r.tenant_id AND s.cost_run_id=r.id WHERE r.tenant_id=$1 AND r.production_order_id=$2 AND s.state='REJECTED'",
            [company, orderIdForRevision],
          )
        ).rows,
      ).toEqual([{ n: 1 }]);
      expect(
        (
          await db.query<{ n: number }>(
            'SELECT count(*)::int n FROM production_cost_runs WHERE production_order_id=$1',
            [orderIdForRevision],
          )
        ).rows,
      ).toEqual([{ n: 2 }]);
      const approvalCorrelationId = randomUUID();
      const approved = await costs.decide(
        revision.id,
        'APPROVED',
        {
          reason: 'Revised cost verified',
          evidence: { review: 'PASS' },
          idempotencyKey: randomUUID(),
        },
        { ...context, actor: { companyId: company, employeeId: approver } },
        approvalCorrelationId,
      );
      const approvalEvent = (
        await db.query<{ id: string; correlation_id: string }>(
          "SELECT id,correlation_id FROM production_cost_run_events WHERE tenant_id=$1 AND cost_run_id=$2 AND state='APPROVED'",
          [company, revision.id],
        )
      ).rows[0];
      expect(approvalEvent).toEqual({
        id: approved.receiptId,
        correlation_id: approvalCorrelationId,
      });
      const closeCorrelationId = randomUUID();
      const closed = await production.transition(
        orderIdForRevision,
        'CLOSED',
        { reason: 'Latest cost revision approved', evidence: {}, idempotencyKey: randomUUID() },
        context,
        closeCorrelationId,
      );
      const closeEvent = (
        await db.query<{ id: string; correlation_id: string }>(
          "SELECT id,correlation_id FROM production_order_events WHERE tenant_id=$1 AND production_order_id=$2 AND state='CLOSED'",
          [company, orderIdForRevision],
        )
      ).rows[0];
      expect(closeEvent).toEqual({ id: closed.receiptId, correlation_id: closeCorrelationId });
    });

    it('TD-COST-001: rounds each component to six places before summing the accepted total', async () => {
      const order = await production.create(
        {
          orderNumber: 'ROUND-WO',
          itemVersionId: finishedVersion,
          routingVersionId: routingVersion,
          plannedQuantity: '1',
          plannedStartAt: '2026-08-16',
          plannedDueAt: '2026-08-20',
          sourceReference: 'TEST-ROUND',
        },
        context,
        randomUUID(),
      );
      if (typeof order.id !== 'string') throw new Error('Synthetic rounding order missing');
      for (const state of ['RELEASED', 'IN_PROGRESS'] as const)
        await production.transition(
          order.id,
          state,
          { reason: 'Rounding setup', evidence: {}, idempotencyKey: randomUUID() },
          context,
          randomUUID(),
        );
      const operation = (
        await db.query<{ id: string }>(
          'SELECT id FROM production_order_operations WHERE production_order_id=$1',
          [order.id],
        )
      ).rows[0];
      if (!operation) throw new Error('Synthetic rounding operation missing');
      await production.reportOperation(
        order.id,
        {
          operationId: operation.id,
          goodQuantity: '1',
          scrapQuantity: '0',
          laborMinutes: '1',
          machineMinutes: '1',
          startedAt: '2026-08-17T09:00:00Z',
          completedAt: '2026-08-17T09:01:00Z',
          notes: 'Rounding setup',
          idempotencyKey: randomUUID(),
        },
        context,
        randomUUID(),
      );
      await production.transition(
        order.id,
        'COMPLETED',
        { reason: 'Rounding setup completed', evidence: {}, idempotencyKey: randomUUID() },
        context,
        randomUUID(),
      );
      const policy = await costs.createPolicy(
        {
          version: 100,
          currency: 'CNY',
          laborRatePerHour: '1',
          machineRatePerHour: '1',
          overheadRatePerMachineHour: '1',
          effectiveFrom: '2026-08-01',
          sourceReference: 'ROUND-POLICY',
          materialRates: [
            { itemVersionId: materialVersion, unitCost: '5', sourceReference: 'ROUND-FIXED' },
          ],
        },
        context,
        randomUUID(),
      );
      const reference = (
        await db.query<{ parts: string; total: string }>(
          'SELECT (3*round(2::numeric/60,6))::text parts,round(3*(2::numeric/60),6)::text total',
        )
      ).rows[0];
      expect(reference).toEqual({ parts: '0.099999', total: '0.100000' });
      const result = await costs.calculate(
        {
          productionOrderId: order.id,
          policyId: policy.id,
          runNumber: 'ROUND-COST',
          idempotencyKey: randomUUID(),
        },
        context,
        randomUUID(),
      );
      expect(result.plannedTotal).toBe(outputQuantity === '1' ? '500.099999' : '50.099999');
      expect(result.actualTotal).toBe('0.050001');
      expect(result.laborSnapshot[0]).toMatchObject({
        plannedLaborCost: '0.033333',
        plannedMachineCost: '0.033333',
        plannedOverheadCost: '0.033333',
        actualLaborCost: '0.016667',
        actualMachineCost: '0.016667',
        actualOverheadCost: '0.016667',
      });
      expect(result.calculationTrace).toMatchObject({
        roundingScale: 6,
        roundingMode: 'HALF_AWAY_FROM_ZERO',
        componentAggregation: 'ROUND_EACH_COMPONENT_THEN_SUM',
      });
      expect(
        (
          await db.query<{ n: number }>(
            'SELECT count(*)::int n FROM production_cost_runs WHERE production_order_id=$1',
            [order.id],
          )
        ).rows,
      ).toEqual([{ n: 1 }]);
    });

    it('R1 bounds cumulative returns, preserves idempotency, and rejects direct orphan movements', async () => {
      const order = await production.create(
        {
          orderNumber: `R1-WO-${outputQuantity}`,
          itemVersionId: finishedVersion,
          routingVersionId: routingVersion,
          plannedQuantity: '10',
          plannedStartAt: '2026-08-16',
          plannedDueAt: '2026-08-20',
          sourceReference: `R1-SOURCE-${outputQuantity}`,
        },
        context,
        randomUUID(),
      );
      if (typeof order.id !== 'string') throw new Error('R1 order missing');
      for (const state of ['RELEASED', 'IN_PROGRESS'] as const)
        await production.transition(
          order.id,
          state,
          { reason: 'R1 setup', evidence: {}, idempotencyKey: randomUUID() },
          context,
          randomUUID(),
        );
      await db.query(
        `INSERT INTO inventory_movements(tenant_id,movement_type,item_version_id,lot_id,location_id,quantity_delta,occurred_at,source_type,source_id,canonical_hash,actor_id,correlation_id)
         VALUES($1,'ADJUSTMENT_IN',$2,$3,$4,100,now(),'R1-TEST',$5,repeat('e',64),$6,$7)`,
        [company, materialVersion, materialLot, location, randomUUID(), employee, randomUUID()],
      );
      const material = (quantity: string, type: 'ISSUE' | 'RETURN', key: string) => ({
        transactionType: type,
        itemVersionId: materialVersion,
        lotId: materialLot,
        locationId: location,
        quantity,
        reason: 'R1 test',
        occurredAt: '2026-10-31T00:00:00Z',
        idempotencyKey: key,
      });
      await production.transactMaterial(
        order.id,
        material('10', 'ISSUE', `R1-ISSUE-${outputQuantity}`),
        context,
        randomUUID(),
      );
      await expect(
        production.transactMaterial(
          order.id,
          { ...material('9', 'ISSUE', `R1-ISSUE-${outputQuantity}`) },
          context,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
      await expect(
        production.transactMaterial(
          order.id,
          material('11', 'RETURN', `R1-OVER-${outputQuantity}`),
          context,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'P0001', message: /cumulative issue/u });
      await production.transactMaterial(
        order.id,
        material('3', 'ISSUE', `R1-ISSUE-2-${outputQuantity}`),
        context,
        randomUUID(),
      );
      await production.transactMaterial(
        order.id,
        material('4', 'RETURN', `R1-RETURN-4-${outputQuantity}`),
        context,
        randomUUID(),
      );
      const finalReturn = material('9', 'RETURN', `R1-RETURN-9-${outputQuantity}`);
      const original = await production.transactMaterial(
        order.id,
        finalReturn,
        context,
        randomUUID(),
      );
      await expect(
        production.transactMaterial(order.id, finalReturn, context, randomUUID()),
      ).resolves.toEqual(original);
      expect(
        (
          await db.query<{ issued: string; returned: string; net: string }>(
            `SELECT
              coalesce(sum(quantity) FILTER (WHERE transaction_type='ISSUE'),0)::text issued,
              coalesce(sum(quantity) FILTER (WHERE transaction_type='RETURN'),0)::text returned,
              (coalesce(sum(quantity) FILTER (WHERE transaction_type='ISSUE'),0)-coalesce(sum(quantity) FILTER (WHERE transaction_type='RETURN'),0))::text net
             FROM production_material_transactions
             WHERE tenant_id=$1 AND production_order_id=$2 AND item_version_id=$3 AND lot_id=$4 AND location_id=$5`,
            [company, order.id, materialVersion, materialLot, location],
          )
        ).rows,
      ).toEqual([{ issued: '13.000000', returned: '13.000000', net: '0.000000' }]);

      const concurrentOrder = await production.create(
        {
          orderNumber: `R1-CONCURRENT-${outputQuantity}`,
          itemVersionId: finishedVersion,
          routingVersionId: routingVersion,
          plannedQuantity: '1',
          plannedStartAt: '2026-08-16',
          plannedDueAt: '2026-08-20',
          sourceReference: `R1-CONCURRENT-SOURCE-${outputQuantity}`,
        },
        context,
        randomUUID(),
      );
      for (const state of ['RELEASED', 'IN_PROGRESS'] as const)
        await production.transition(
          concurrentOrder.id as string,
          state,
          { reason: 'R1 concurrency setup', evidence: {}, idempotencyKey: randomUUID() },
          context,
          randomUUID(),
        );
      await production.transactMaterial(
        concurrentOrder.id as string,
        material('10', 'ISSUE', `R1-CONCURRENT-ISSUE-${outputQuantity}`),
        context,
        randomUUID(),
      );
      const left = new Database(scopedConnection);
      const right = new Database(scopedConnection);
      try {
        const results = await Promise.allSettled([
          new PostgresProductionRepository(left).transactMaterial(
            concurrentOrder.id as string,
            material('7', 'RETURN', `R1-CONCURRENT-RETURN-A-${outputQuantity}`),
            context,
            randomUUID(),
          ),
          new PostgresProductionRepository(right).transactMaterial(
            concurrentOrder.id as string,
            material('7', 'RETURN', `R1-CONCURRENT-RETURN-B-${outputQuantity}`),
            context,
            randomUUID(),
          ),
        ]);
        expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
        expect(results.filter((item) => item.status === 'rejected')).toHaveLength(1);
      } finally {
        await left.close();
        await right.close();
      }
      expect(
        (
          await db.query<{ issued: string; returned: string; net: string }>(
            `SELECT
              coalesce(sum(quantity) FILTER (WHERE transaction_type='ISSUE'),0)::text issued,
              coalesce(sum(quantity) FILTER (WHERE transaction_type='RETURN'),0)::text returned,
              (coalesce(sum(quantity) FILTER (WHERE transaction_type='ISSUE'),0)-coalesce(sum(quantity) FILTER (WHERE transaction_type='RETURN'),0))::text net
             FROM production_material_transactions
             WHERE tenant_id=$1 AND production_order_id=$2 AND item_version_id=$3 AND lot_id=$4 AND location_id=$5`,
            [company, concurrentOrder.id, materialVersion, materialLot, location],
          )
        ).rows,
      ).toEqual([{ issued: '10.000000', returned: '7.000000', net: '3.000000' }]);

      for (const isolation of ['REPEATABLE READ', 'SERIALIZABLE'] as const) {
        const isolatedOrder = await production.create(
          {
            orderNumber: `R1-${isolation.replaceAll(' ', '-')}-${outputQuantity}`,
            itemVersionId: finishedVersion,
            routingVersionId: routingVersion,
            plannedQuantity: '1',
            plannedStartAt: '2026-08-16',
            plannedDueAt: '2026-08-20',
            sourceReference: `R1-${isolation}-SOURCE-${outputQuantity}`,
          },
          context,
          randomUUID(),
        );
        for (const state of ['RELEASED', 'IN_PROGRESS'] as const)
          await production.transition(
            isolatedOrder.id as string,
            state,
            { reason: 'R1 isolation setup', evidence: {}, idempotencyKey: randomUUID() },
            context,
            randomUUID(),
          );
        await production.transactMaterial(
          isolatedOrder.id as string,
          material('10', 'ISSUE', `R1-${isolation}-ISSUE-${outputQuantity}`),
          context,
          randomUUID(),
        );
        let ready = 0;
        let releaseBarrier!: () => void;
        const barrier = new Promise<void>((resolve) => {
          releaseBarrier = resolve;
        });
        const attempt = async (connection: Database, key: string) =>
          connection.transaction(async (tx) => {
            await tx.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
            await tx.query('SELECT 1');
            ready += 1;
            if (ready === 2) releaseBarrier();
            await barrier;
            const nested = {
              query: tx.query.bind(tx),
              transaction: <T>(work: (client: typeof tx) => Promise<T>) => work(tx),
            };
            return new PostgresProductionRepository(nested).transactMaterial(
              isolatedOrder.id as string,
              material('7', 'RETURN', key),
              context,
              randomUUID(),
            );
          });
        const left = new Database(scopedConnection);
        const right = new Database(scopedConnection);
        try {
          const results = await Promise.allSettled([
            attempt(left, `R1-${isolation}-A-${outputQuantity}`),
            attempt(right, `R1-${isolation}-B-${outputQuantity}`),
          ]);
          expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
          expect(results.filter((item) => item.status === 'rejected')).toHaveLength(1);
          const rejected = results.find((item) => item.status === 'rejected');
          if (rejected?.status === 'rejected')
            expect((rejected.reason as { code?: string }).code).toMatch(/^(40001|P0001|23505)$/u);
        } finally {
          await left.close();
          await right.close();
        }
        expect(
          (
            await db.query<{ issued: string; returned: string; net: string }>(
              `SELECT
                coalesce(sum(quantity) FILTER (WHERE transaction_type='ISSUE'),0)::text issued,
                coalesce(sum(quantity) FILTER (WHERE transaction_type='RETURN'),0)::text returned,
                (coalesce(sum(quantity) FILTER (WHERE transaction_type='ISSUE'),0)-coalesce(sum(quantity) FILTER (WHERE transaction_type='RETURN'),0))::text net
               FROM production_material_transactions
               WHERE tenant_id=$1 AND production_order_id=$2 AND item_version_id=$3 AND lot_id=$4 AND location_id=$5`,
              [company, isolatedOrder.id, materialVersion, materialLot, location],
            )
          ).rows,
        ).toEqual([{ issued: '10.000000', returned: '7.000000', net: '3.000000' }]);
      }

      const otherLot = randomUUID(),
        otherLocation = randomUUID(),
        otherMaterialVersion = randomUUID(),
        otherMaterialLot = randomUUID();
      await db.query(
        "INSERT INTO inventory_locations(id,tenant_id,code,name,location_type) VALUES($1,$2,$3,'R1 Other','STORAGE')",
        [otherLocation, company, `R1-LOC-${outputQuantity}`],
      );
      await db.query(
        "INSERT INTO inventory_lots(id,tenant_id,lot_number,item_version_id,quality_status) VALUES($1,$2,$3,$4,'RELEASED')",
        [otherLot, company, `R1-LOT-${outputQuantity}`, materialVersion],
      );
      await expect(
        production.transactMaterial(
          order.id,
          {
            ...material('1', 'RETURN', `R1-OTHER-LOCATION-${outputQuantity}`),
            locationId: otherLocation,
          },
          context,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'P0001', message: /cumulative issue/u });
      await expect(
        production.transactMaterial(
          order.id,
          { ...material('1', 'RETURN', `R1-OTHER-LOT-${outputQuantity}`), lotId: otherLot },
          context,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'P0001', message: /cumulative issue/u });

      await db.query(
        "INSERT INTO manufacturing_item_versions(id,tenant_id,item_id,version,status,specification,effective_at,canonical_hash,published_at,created_by) VALUES($1,$2,$3,2,'PUBLISHED','{}',now(),repeat('f',64),now(),$4)",
        [otherMaterialVersion, company, materialItem, employee],
      );
      await db.query(
        "INSERT INTO inventory_lots(id,tenant_id,lot_number,item_version_id,quality_status) VALUES($1,$2,$3,$4,'RELEASED')",
        [otherMaterialLot, company, `R1-OTHER-MATERIAL-${outputQuantity}`, otherMaterialVersion],
      );
      await expect(
        production.transactMaterial(
          order.id,
          {
            ...material('1', 'RETURN', `R1-OTHER-MATERIAL-${outputQuantity}`),
            itemVersionId: otherMaterialVersion,
            lotId: otherMaterialLot,
          },
          context,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'P0001', message: /cumulative issue/u });

      const otherOrder = await production.create(
        {
          orderNumber: `R1-OTHER-ORDER-${outputQuantity}`,
          itemVersionId: finishedVersion,
          routingVersionId: routingVersion,
          plannedQuantity: '1',
          plannedStartAt: '2026-08-16',
          plannedDueAt: '2026-08-20',
          sourceReference: `R1-OTHER-ORDER-SOURCE-${outputQuantity}`,
        },
        context,
        randomUUID(),
      );
      for (const state of ['RELEASED', 'IN_PROGRESS'] as const)
        await production.transition(
          otherOrder.id as string,
          state,
          { reason: 'R1 other order setup', evidence: {}, idempotencyKey: randomUUID() },
          context,
          randomUUID(),
        );
      await expect(
        production.transactMaterial(
          otherOrder.id as string,
          material('1', 'RETURN', `R1-OTHER-ORDER-${outputQuantity}`),
          context,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'P0001', message: /cumulative issue/u });

      await expect(
        production.transactMaterial(
          order.id,
          material('0', 'RETURN', `R1-ZERO-${outputQuantity}`),
          context,
          randomUUID(),
        ),
      ).rejects.toThrow();
      await expect(
        production.transactMaterial(
          order.id,
          material('-1', 'RETURN', `R1-NEGATIVE-${outputQuantity}`),
          context,
          randomUUID(),
        ),
      ).rejects.toThrow();

      const foreignContext = {
        actor: { companyId: randomUUID(), employeeId: randomUUID() },
        scopes: ['COMPANY'] as const,
        anchors: [],
      };
      await expect(
        production.transactMaterial(
          order.id,
          material('1', 'RETURN', `R1-FOREIGN-TENANT-${outputQuantity}`),
          foreignContext,
          randomUUID(),
        ),
      ).rejects.toThrow();

      const draft = await production.create(
        {
          orderNumber: `R1-DRAFT-${outputQuantity}`,
          itemVersionId: finishedVersion,
          routingVersionId: routingVersion,
          plannedQuantity: '1',
          plannedStartAt: '2026-08-16',
          plannedDueAt: '2026-08-20',
          sourceReference: `R1-DRAFT-SOURCE-${outputQuantity}`,
        },
        context,
        randomUUID(),
      );
      await expect(
        production.transactMaterial(
          draft.id as string,
          material('1', 'RETURN', `R1-DRAFT-RETURN-${outputQuantity}`),
          context,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: 'P0001', message: /released or active/u });

      await expect(
        db.transaction(async (tx) =>
          tx.query(
            `INSERT INTO inventory_movements(tenant_id,movement_type,item_version_id,lot_id,location_id,quantity_delta,occurred_at,source_type,source_id,canonical_hash,actor_id,correlation_id)
             VALUES($1,'RETURN',$2,$3,$4,1,now(),'PRODUCTION_ORDER',$5,repeat('f',64),$6,$7)`,
            [company, materialVersion, materialLot, location, order.id, employee, randomUUID()],
          ),
        ),
      ).rejects.toThrow(/requires a material transaction/u);
    });
  },
);
