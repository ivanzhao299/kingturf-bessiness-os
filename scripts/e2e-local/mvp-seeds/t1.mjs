import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { expectedJourneyDatabase, journeyIdsForSuite } from './suite-id.mjs';

const stableToken = (value) =>
  createHash('sha256').update(String(value)).digest('hex').slice(0, 20).toUpperCase();

function employeeFor(accounts, roleCode) {
  const account = accounts?.[roleCode];
  assert.ok(account?.employeeId, `${roleCode} synthetic employee is required`);
  return account.employeeId;
}

const quoteIdentifier = (value) => `"${String(value).replaceAll('"', '""')}"`;

async function ingestLead(database, companyId, token) {
  const url = new URL('/api/v1/integrations/website/leads', process.env.MVP_WEBSITE_INGEST_ORIGIN);
  assert.equal(url.protocol, 'http:');
  assert.ok(
    (url.hostname === 'api' && url.port === '3000') ||
      (url.hostname === '127.0.0.1' && /^\d+$/u.test(url.port)),
    'T1 website intake must target the isolated API',
  );
  assert.match(process.env.WEBSITE_LEAD_INGEST_SECRET ?? '', /^[a-f0-9]{64}$/u);
  const application = 'Football field';
  const companyName = `MVP T1 ${token}`;
  const externalRef = `MVP-T1-${token}`;
  const payload = {
    application,
    company: companyName,
    contact: `${token.toLowerCase()}@kingturf.invalid`,
    externalRef,
    locale: 'en',
    name: 'Synthetic website contact',
  };
  // All payload values are strings. Keep keys in the server's canonical order.
  const send = (data, timestamp, validSignature = true) => {
    const body = JSON.stringify(data);
    const signature = createHmac('sha256', process.env.WEBSITE_LEAD_INGEST_SECRET)
      .update(`${timestamp}.${body}`)
      .digest('hex');
    return fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-kingturf-timestamp': String(timestamp),
        'x-kingturf-signature': `sha256=${validSignature ? signature : '0'.repeat(64)}`,
      },
      body,
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    });
  };
  const timestamp = Math.floor(Date.now() / 1000);
  const rejected = await Promise.all([
    send(payload, timestamp, false),
    send(payload, timestamp - 301),
  ]);
  for (const response of rejected) {
    assert.equal(response.status, 403);
    await response.body?.cancel();
  }
  const rejectedIngest = await database.query(
    'SELECT id FROM website_lead_ingests WHERE tenant_id=$1 AND external_ref=$2',
    [companyId, externalRef],
  );
  assert.equal(rejectedIngest.rowCount, 0, 'rejected submissions must not create an inquiry');

  const concurrent = await Promise.all([send(payload, timestamp), send(payload, timestamp)]);
  assert.deepEqual(concurrent.map((response) => response.status).sort(), [200, 201]);
  const receipts = await Promise.all(concurrent.map((response) => response.json()));
  const { leadId } = receipts[0];
  assert.match(leadId, /^[0-9a-f-]{36}$/iu);
  assert.ok(receipts.every((receipt) => receipt.leadId === leadId));
  const retry = await send({ ...payload, company: 'Changed website retry' }, timestamp);
  assert.equal(retry.status, 200, 'website retry must reuse the inquiry');
  const repeated = await retry.json();
  assert.equal(repeated.leadId, leadId);
  assert.equal(repeated.duplicate, true);
  const lead = await database.query(
    `SELECT l.title, i.company_name FROM leads l JOIN website_lead_ingests i ON i.lead_id=l.id
      WHERE l.id=$1 AND l.tenant_id=$2 AND l.source='WEBSITE' AND l.status='POOL'
      AND i.tenant_id=$2 AND i.external_ref=$3`,
    [leadId, companyId, externalRef],
  );
  assert.equal(lead.rowCount, 1, 'signed inquiry must belong to the fixture company');
  assert.equal(lead.rows[0].company_name, companyName, 'retry must preserve the original company');
  const audit = await database.query(
    `SELECT id FROM audit_events
     WHERE target_id=$1 AND organization_id=$2 AND action='lead.website_ingested'`,
    [leadId, companyId],
  );
  assert.equal(audit.rowCount, 1, 'the inquiry must have exactly one successful intake audit');
  return { leadId, leadTitle: lead.rows[0].title, externalRef, companyName };
}

/** Seed inquiry and command preconditions; T1's customer/opportunity stay UI-created. */
export async function seedMvpJourneyFixture(database, { companyId, accounts, runId, suiteId }) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T1 seed requires explicit opt-in');
  assert.ok(journeyIdsForSuite(suiteId)?.includes('T1'), 'T1 seed requires a T1 suite');
  assert.equal(process.env.MVP_JOURNEY_SUITE_ID, suiteId);
  const viewportId = process.env.MVP_JOURNEY_VIEWPORT;
  const expectedDatabase = expectedJourneyDatabase(
    suiteId,
    viewportId,
    process.env.E2E_LOCAL_DATABASE,
  );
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

  assert.ok(viewportId, 'T1 seed requires one selected viewport');
  const newToken = (label) => stableToken(`${runId}:T1:${viewportId}:${label}:${randomUUID()}`);
  const fixture = {};
  const fixtures = await database.transaction(async (tx) => {
    const result = { [viewportId]: fixture };
    for (const prefix of ['concurrent', 'rollback']) {
      const leadId = randomUUID();
      const leadTitle = `MVP-T1-${prefix}-${viewportId}-${newToken(prefix)}`;
      await tx.query(
        `INSERT INTO leads
          (id,tenant_id,title,source,status,owner_id,owner_organization_id,created_by,updated_by)
         VALUES($1,$2,$3,'MVP','CLAIMED',$4,$5,$4,$4)`,
        [leadId, companyId, leadTitle, leadOperatorId, ownerOrganizationId],
      );
      Object.assign(fixture, { [`${prefix}LeadId`]: leadId, [`${prefix}LeadTitle`]: leadTitle });
    }

    for (const viewport of [viewportId]) {
      assert.ok(viewport, 'T1 seed requires one selected viewport');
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

  try {
    const primary = await ingestLead(database, companyId, newToken('primary'));
    const j04 = await ingestLead(database, companyId, newToken('j04'));
    Object.assign(fixture, primary, {
      j04LeadId: j04.leadId,
      j04LeadTitle: j04.leadTitle,
      j04ExternalRef: j04.externalRef,
      j04CompanyName: j04.companyName,
    });
    return fixtures;
  } catch (error) {
    await cleanupMvpJourneyFixture(database, { suiteId, journeyFixtures: { T1: fixtures } });
    throw error;
  }
}

/** Admin-only hook; registry invokes it from seed failure cleanup and normal teardown. */
export async function cleanupMvpJourneyFixture(database, { suiteId, journeyFixtures }) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T1 cleanup is suite-gated');
  assert.ok(journeyIdsForSuite(suiteId)?.includes('T1'), 'T1 cleanup requires a T1 suite');
  const target = await database.query('SELECT current_database() AS name');
  const expectedDatabase = expectedJourneyDatabase(
    suiteId,
    process.env.MVP_JOURNEY_VIEWPORT,
    process.env.E2E_LOCAL_DATABASE,
  );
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
