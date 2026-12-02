import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

const stableToken = (value) =>
  createHash('sha256').update(String(value)).digest('hex').slice(0, 20).toUpperCase();

function employeeFor(accounts, roleCode) {
  const account = accounts?.[roleCode];
  assert.ok(account?.employeeId, `${roleCode} synthetic employee is required`);
  return account.employeeId;
}

const quoteIdentifier = (value) => `"${String(value).replaceAll('"', '""')}"`;

/** Seed inquiry and command preconditions; T1's customer/opportunity stay UI-created. */
export async function seedMvpJourneyFixture(database, { companyId, accounts, runId, suiteId }) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T1 seed requires explicit opt-in');
  assert.ok(
    ['mvp-full', 'mvp-t1-batch'].includes(suiteId),
    'T1 seed is limited to the complete release suite or the isolated T1 batch',
  );
  assert.equal(process.env.MVP_JOURNEY_SUITE_ID, suiteId);
  const expectedDatabase =
    suiteId === 'mvp-full' && ['desktop', 'mobile'].includes(process.env.MVP_JOURNEY_VIEWPORT)
      ? `kingturf_test_gov_mvp_${process.env.MVP_JOURNEY_VIEWPORT}`
      : 'kingturf_test_gov_mvp';
  assert.match(companyId, /^[0-9a-f-]{36}$/iu, 'companyId must be a UUID');
  assert.match(runId, /^[A-Za-z0-9._:-]{1,128}$/u, 'journey run id is invalid');
  const leadOperatorId = employeeFor(accounts, 'KT_LEAD_OPERATOR');
  const customerStewardId = employeeFor(accounts, 'KT_CUSTOMER_STEWARD');

  const seedRows = await database.query(
    `SELECT id,organization_id
       FROM employees
      WHERE id=ANY($1::uuid[]) AND company_id=$2 AND active=true AND deleted_at IS NULL`,
    [[leadOperatorId, customerStewardId], companyId],
  );
  assert.equal(seedRows.rows.length, 2, 'T1 roles must be active in the fixture tenant');
  const target = await database.query('SELECT current_database() AS name');
  assert.equal(
    target.rows[0]?.name,
    expectedDatabase,
    'T1 rollback hook is restricted to the dedicated disposable database',
  );
  const ownerOrganizationId = seedRows.rows.find(
    (row) => row.id === leadOperatorId,
  ).organization_id;

  // All inserts and hook DDL share one transaction: a failed seed leaves no partial fixtures/hooks.
  return database.transaction(async (tx) => {
    const result = {};
    for (const viewport of ['desktop', 'mobile']) {
      for (const caseName of ['primary', 'concurrent', 'rollback']) {
        const token = stableToken(`${runId}:T1:${viewport}:${caseName}:${randomUUID()}`);
        const leadId = randomUUID();
        const leadTitle = `MVP-T1-${caseName}-${viewport}-${token}`;
        const externalRef = `MVP-T1-${caseName}-${viewport}-${token}`;
        const companyName = `MVP T1 ${caseName} ${viewport} ${token}`;
        await tx.query(
          `INSERT INTO leads
            (id,tenant_id,title,source,status,owner_id,owner_organization_id,created_by,updated_by)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
          [
            leadId,
            companyId,
            leadTitle,
            caseName === 'primary' ? 'WEBSITE' : 'MVP',
            caseName === 'primary' ? 'POOL' : 'CLAIMED',
            caseName === 'primary' ? null : leadOperatorId,
            ownerOrganizationId,
            leadOperatorId,
          ],
        );
        if (caseName === 'primary')
          await tx.query(
            `INSERT INTO website_lead_ingests
              (tenant_id,lead_id,external_ref,contact_name,company_name,contact,country,
               application,project_brief,locale,source_page)
             VALUES($1,$2,$3,$4,$5,$6,'US','Sports field','Synthetic MVP journey inquiry','en','/mvp-journey')`,
            [
              companyId,
              leadId,
              externalRef,
              `T1 Contact ${caseName} ${viewport}`,
              companyName,
              `t1-${caseName}-${viewport}-${token.toLowerCase()}@example.test`,
            ],
          );
        if (caseName === 'primary') {
          result[viewport] = { leadId, leadTitle, externalRef, companyName };
        } else {
          const prefix = caseName === 'concurrent' ? 'concurrent' : 'rollback';
          result[viewport][`${prefix}LeadId`] = leadId;
          result[viewport][`${prefix}LeadTitle`] = leadTitle;
        }
      }
    }

    for (const viewport of ['desktop', 'mobile']) {
      const rollbackLeadId = result[viewport]?.rollbackLeadId;
      assert.match(rollbackLeadId, /^[0-9a-f-]{36}$/iu, 'rollback lead fixture must be a UUID');
      const schemaName = `mvp_t1_${randomUUID().replaceAll('-', '')}`;
      const functionName = `rollback_${randomUUID().replaceAll('-', '')}`;
      const triggerName = `aaa_mvp_t1_rb_${randomUUID().replaceAll('-', '')}`;
      const injectionId = randomUUID();
      const schema = quoteIdentifier(schemaName);
      const routine = `${schema}.${quoteIdentifier(functionName)}`;
      await tx.query(`CREATE SCHEMA ${schema}`);
      await tx.query(
        `CREATE FUNCTION ${routine}() RETURNS trigger LANGUAGE plpgsql AS $mvp$
         BEGIN
           RAISE EXCEPTION 'MVP_T1_LATE_ROLLBACK_INJECTION:${injectionId}' USING ERRCODE='P0001';
         END
         $mvp$`,
      );
      await tx.query(
        `CREATE TRIGGER ${quoteIdentifier(triggerName)} BEFORE INSERT ON public.lead_conversions
         FOR EACH ROW WHEN (NEW.lead_id = '${rollbackLeadId}'::uuid)
         EXECUTE FUNCTION ${routine}()`,
      );
      Object.assign(result[viewport], {
        rollbackTriggerName: triggerName,
        rollbackFunctionName: functionName,
        rollbackSchemaName: schemaName,
        rollbackInjectionId: injectionId,
      });
    }
    return result;
  });
}

/** Admin-only hook; registry invokes it from seed failure cleanup and normal teardown. */
export async function cleanupMvpJourneyFixture(database, { suiteId, journeyFixtures }) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T1 cleanup is suite-gated');
  assert.ok(
    ['mvp-full', 'mvp-t1-batch'].includes(suiteId),
    'T1 cleanup is limited to the complete release suite or the isolated T1 batch',
  );
  const target = await database.query('SELECT current_database() AS name');
  const expectedDatabase =
    suiteId === 'mvp-full' && ['desktop', 'mobile'].includes(process.env.MVP_JOURNEY_VIEWPORT)
      ? `kingturf_test_gov_mvp_${process.env.MVP_JOURNEY_VIEWPORT}`
      : 'kingturf_test_gov_mvp';
  assert.equal(target.rows[0]?.name, expectedDatabase);
  for (const fixture of Object.values(journeyFixtures?.T1 ?? {})) {
    const leadId = fixture?.rollbackLeadId;
    const triggerName = fixture?.rollbackTriggerName;
    const functionName = fixture?.rollbackFunctionName;
    const schemaName = fixture?.rollbackSchemaName;
    if (!leadId && !triggerName && !functionName && !schemaName) continue;
    assert.match(leadId, /^[0-9a-f-]{36}$/iu, 'cleanup lead ID is invalid');
    assert.match(triggerName, /^aaa_mvp_t1_rb_[0-9a-f]{32}$/u, 'cleanup trigger name is invalid');
    assert.match(functionName, /^rollback_[0-9a-f]{32}$/u, 'cleanup function name is invalid');
    assert.match(schemaName, /^mvp_t1_[0-9a-f]{32}$/u, 'cleanup schema name is invalid');
    await database.query(
      `DROP TRIGGER IF EXISTS ${quoteIdentifier(triggerName)} ON public.lead_conversions`,
    );
    await database.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)} CASCADE`);
    const remaining = await database.query(
      `SELECT t.tgname,p.proname,n.nspname
         FROM pg_trigger t
         JOIN pg_proc p ON p.oid=t.tgfoid
         JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE NOT t.tgisinternal AND t.tgname=$1 AND p.proname=$2 AND n.nspname=$3`,
      [triggerName, functionName, schemaName],
    );
    assert.equal(remaining.rowCount, 0, 'T1 rollback hook cleanup left database objects behind');
  }
}
