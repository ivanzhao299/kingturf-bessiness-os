import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { journeyIdsForSuite } from './suite-id.mjs';

const jsonHash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const accountFor = (accounts, key, roleKey) => {
  const direct = accounts?.[key] ?? accounts?.[roleKey];
  if (direct?.employeeId) return direct;
  const found = Object.values(accounts ?? {}).find(
    (account) => account?.roleKey === roleKey && account?.employeeId,
  );
  return found;
};

/** Seed only frozen, synthetic cost-policy inputs. Work orders and cost runs remain UI-created. */
export async function seedMvpJourneyFixture(
  database,
  { companyId, accounts, runId, suiteId, journeyFixtures },
) {
  assert.match(companyId, /^[0-9a-f-]{36}$/iu, 'companyId must be a UUID');
  assert.ok(journeyIdsForSuite(suiteId)?.includes('T3'), 'T3 seed requires a T3 batch');
  assert.match(runId, /^[a-z0-9-]{4,64}$/iu, 'runId must be a stable synthetic identifier');
  const t2 = journeyFixtures?.T2;
  assert.ok(t2 && typeof t2 === 'object', 'T2 per-viewport BOM fixture is required');
  const accountant = accountFor(accounts, 'mfgCostAccountant', 'KT_MANUFACTURING_COST_ACCOUNTANT');
  const approver = accountFor(accounts, 'mfgCostApprover', 'KT_MANUFACTURING_COST_APPROVER');
  const supervisor = accountFor(accounts, 'KT_PRODUCTION_SUPERVISOR', 'KT_PRODUCTION_SUPERVISOR');
  assert.ok(accountant?.employeeId, 'manufacturing cost accountant employee is required');
  assert.ok(approver?.employeeId, 'manufacturing cost approver employee is required');
  assert.ok(supervisor?.employeeId, 'production supervisor employee is required');
  assert.equal(
    new Set([accountant.employeeId, approver.employeeId, supervisor.employeeId]).size,
    3,
    'cost calculation, cost approval, and order close must use distinct employees',
  );
  const bomIds = [
    ...new Set(
      Object.values(t2)
        .map((entry) => entry?.bomV1Id)
        .filter(Boolean),
    ),
  ];
  assert.ok(bomIds.length > 0, 'published T2 BOM v1 IDs are required');

  const components = await database.query(
    `SELECT DISTINCT component_item_version_id
       FROM manufacturing_bom_lines
      WHERE tenant_id=$1 AND bom_version_id=ANY($2::uuid[])
      ORDER BY component_item_version_id`,
    [companyId, bomIds],
  );
  const itemVersionIds = components.rows.map((row) => row.component_item_version_id);
  assert.ok(itemVersionIds.length > 0, 'T2 BOM v1 must contain at least one material line');

  const current = await database.query(
    'SELECT coalesce(max(version),0)::int AS version FROM production_cost_policies WHERE tenant_id=$1',
    [companyId],
  );
  const version = Number(current.rows[0]?.version ?? 0) + 1;
  const effectiveFrom = new Date().toISOString().slice(0, 10);
  const sourceReference = `MVP-COST-${runId.slice(0, 20)}`;
  const policyInput = {
    version,
    currency: 'CNY',
    laborRatePerHour: '42.125000',
    machineRatePerHour: '31.750000',
    overheadRatePerMachineHour: '7.625000',
    effectiveFrom,
    sourceReference,
    materialRates: itemVersionIds.map((itemVersionId, index) => ({
      itemVersionId,
      unitCost: '12.345678',
      sourceReference: `${sourceReference}-M${String(index + 1)}`,
    })),
  };
  const policy = await database.transaction(async (tx) => {
    const inserted = await tx.query(
      `INSERT INTO production_cost_policies
        (tenant_id,version,currency,labor_rate_per_hour,machine_rate_per_hour,
         overhead_rate_per_machine_hour,effective_from,source_reference,created_by,canonical_hash)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [
        companyId,
        version,
        policyInput.currency,
        policyInput.laborRatePerHour,
        policyInput.machineRatePerHour,
        policyInput.overheadRatePerMachineHour,
        effectiveFrom,
        sourceReference,
        accountant.employeeId,
        jsonHash(policyInput),
      ],
    );
    const id = inserted.rows[0]?.id;
    assert.ok(id, 'cost policy insert must return an ID');
    for (const rate of policyInput.materialRates)
      await tx.query(
        `INSERT INTO production_cost_policy_material_rates
          (tenant_id,policy_id,item_version_id,unit_cost,source_reference)
         VALUES($1,$2,$3,$4,$5)`,
        [companyId, id, rate.itemVersionId, rate.unitCost, rate.sourceReference],
      );
    return id;
  });

  const productVersions = await database.query(
    `SELECT DISTINCT id AS bom_version_id,product_item_version_id
       FROM manufacturing_bom_versions
      WHERE tenant_id=$1 AND id=ANY($2::uuid[])
      ORDER BY product_item_version_id,id`,
    [companyId, bomIds],
  );
  assert.ok(productVersions.rows.length > 0, 'T2 BOM v1 must identify a finished product version');
  const uniqueProducts = [
    ...new Map(productVersions.rows.map((row) => [row.product_item_version_id, row])).values(),
  ];
  const qualityPlans = new Map();
  await database.transaction(async (tx) => {
    for (const [index, row] of uniqueProducts.entries()) {
      const itemVersionId = row.product_item_version_id;
      const code = `MVP-QA-${String(index + 1).padStart(2, '0')}-${runId.slice(0, 12)}`;
      const plan = await tx.query(
        `INSERT INTO quality_inspection_plans
          (tenant_id,code,name,item_version_id,inspection_stage,created_by)
         VALUES($1,$2,$3,$4,'FINAL',$5) RETURNING id`,
        [
          companyId,
          code,
          `MVP 成品终检 ${String(index + 1)}`,
          itemVersionId,
          supervisor.employeeId,
        ],
      );
      const planId = plan.rows[0]?.id;
      assert.ok(planId, 'quality plan insert must return an ID');
      const planInput = {
        samplingMethod: 'MVP_TWO_ROLLS',
        acceptanceRule: { description: '合成验收：长度位于规格区间' },
        effectiveAt: new Date().toISOString(),
        characteristics: [
          {
            sequence: 1,
            code: 'LENGTH',
            name: '卷长',
            dataType: 'NUMERIC',
            unitCode: 'M',
            lowerLimit: '0',
            upperLimit: '100',
            required: true,
            instructions: '记录实际卷长（米）',
          },
        ],
      };
      const version = await tx.query(
        `INSERT INTO quality_inspection_plan_versions
          (tenant_id,inspection_plan_id,version,status,sampling_method,acceptance_rule,
           effective_at,published_at,canonical_hash,created_by)
         VALUES($1,$2,1,'DRAFT',$3,$4,$5,NULL,$6,$7) RETURNING id`,
        [
          companyId,
          planId,
          planInput.samplingMethod,
          planInput.acceptanceRule,
          planInput.effectiveAt,
          jsonHash(planInput),
          supervisor.employeeId,
        ],
      );
      const versionId = version.rows[0]?.id;
      assert.ok(versionId, 'quality plan version insert must return an ID');
      await tx.query(
        `INSERT INTO quality_plan_characteristics
          (tenant_id,inspection_plan_version_id,sequence,code,name,data_type,unit_code,
           lower_limit,upper_limit,required,instructions)
         VALUES($1,$2,1,'LENGTH','卷长','NUMERIC','M',0,100,true,'记录实际卷长（米）')`,
        [companyId, versionId],
      );
      await tx.query(
        `UPDATE quality_inspection_plan_versions SET status='PUBLISHED',published_at=now()
          WHERE tenant_id=$1 AND id=$2 AND status='DRAFT'`,
        [companyId, versionId],
      );
      // Reinspection must bind to a newly published, immutable plan version.
      const nextInput = {
        ...planInput,
        acceptanceRule: { description: '合成复检：使用新版长度规格' },
      };
      const nextVersion = await tx.query(
        `INSERT INTO quality_inspection_plan_versions
          (tenant_id,inspection_plan_id,version,status,sampling_method,acceptance_rule,
           effective_at,published_at,canonical_hash,created_by)
         VALUES($1,$2,2,'DRAFT',$3,$4,$5,NULL,$6,$7) RETURNING id`,
        [
          companyId,
          planId,
          nextInput.samplingMethod,
          nextInput.acceptanceRule,
          nextInput.effectiveAt,
          jsonHash(nextInput),
          supervisor.employeeId,
        ],
      );
      const nextVersionId = nextVersion.rows[0]?.id;
      assert.ok(nextVersionId, 'quality reinspection plan version insert must return an ID');
      await tx.query(
        `INSERT INTO quality_plan_characteristics
          (tenant_id,inspection_plan_version_id,sequence,code,name,data_type,unit_code,
           lower_limit,upper_limit,required,instructions)
         VALUES($1,$2,1,'LENGTH','卷长','NUMERIC','M',0,100,true,'新版计划记录实际卷长（米）')`,
        [companyId, nextVersionId],
      );
      await tx.query(
        `UPDATE quality_inspection_plan_versions SET status='PUBLISHED',published_at=now()
          WHERE tenant_id=$1 AND id=$2 AND status='DRAFT'`,
        [companyId, nextVersionId],
      );
      qualityPlans.set(itemVersionId, { first: versionId, reinspection: nextVersionId });
    }
  });

  return Object.fromEntries(
    Object.keys(t2).map((viewportId) => {
      const bomVersionId = t2[viewportId]?.bomV1Id;
      assert.ok(bomVersionId, `T2 ${viewportId} published BOM v1 ID is required`);
      const workOrderNumber = t2[viewportId]?.workOrderNumber;
      assert.ok(workOrderNumber, `T2 ${viewportId} work order number is required`);
      const productVersionId = productVersions.rows.find(
        (row) => row.bom_version_id === bomVersionId,
      )?.product_item_version_id;
      assert.ok(productVersionId, `T2 ${viewportId} BOM must reference a finished product version`);
      const qualityPlan = qualityPlans.get(productVersionId);
      assert.ok(
        qualityPlan?.first && qualityPlan?.reinspection,
        `T3 quality plan versions missing for ${viewportId}`,
      );
      return [
        viewportId,
        {
          companyId,
          workOrderNumber,
          policyId: policy,
          policyVersion: version,
          accountantEmployeeId: accountant.employeeId,
          approverEmployeeId: approver.employeeId,
          supervisorEmployeeId: supervisor.employeeId,
          bomV1Id: t2[viewportId]?.bomV1Id,
          qualityPlanVersionId: qualityPlan.first,
          qualityReinspectionPlanVersionId: qualityPlan.reinspection,
          qualityFailSample: '101',
          qualityPassSample: '50',
        },
      ];
    }),
  );
}
