#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bringUp,
  knownSecrets,
  newContainerName,
  prepareDatabase,
  readCredentials,
  resolveContext,
  runPlaywright,
  tearDown,
} from './stack.mjs';
import { dedicatedUrl } from './db-target.mjs';

assert.ok(
  process.env.E2E_LOCAL_ADMIN_DATABASE_URL,
  'E2E_LOCAL_ADMIN_DATABASE_URL is required; its value is never printed',
);
assert.notEqual(process.env.E2E_LOCAL_MVP_JOURNEYS, '1');
const runId = randomUUID().replaceAll('-', '').slice(0, 12);
const prefix = 'MVP3B-';
process.env.E2E_LOCAL_DATABASE = `kingturf_test_3b_${runId}`;
process.env.E2E_LOCAL_OUT = mkdtempSync(join(tmpdir(), `kingturf-3b-directory-${runId}-`));
process.env.E2E_LOCAL_API_PORT = '3990';
process.env.E2E_LOCAL_WEB_PORT = '4191';
const context = resolveContext();
context.container = newContainerName();
let credentials;
let started = false;

try {
  started = true;
  await prepareDatabase(context);
  await bringUp(context);
  credentials = readCredentials(context);
  const { Database } = await import('../../packages/database/src/index.ts');
  const { PostgresAuthorizationRepository } = await import('../../apps/api/src/repositories.ts');
  const database = new Database(dedicatedUrl());
  let companyId;
  let explainSummary;
  try {
    const company = await database.query(
      'SELECT e.company_id AS id,e.organization_id AS "organizationId",e.id AS "employeeId" FROM identities i JOIN employees e ON e.id=i.employee_id WHERE i.login_name=$1',
      [credentials.admin.login],
    );
    assert.equal(company.rowCount, 1, 'disposable system admin must resolve to one company');
    companyId = company.rows[0].id;
    const organizationId = company.rows[0].organizationId;
    const employeeId = company.rows[0].employeeId;
    const existing = await database.query(
      'SELECT count(*)::int AS count FROM employees WHERE company_id=$1 AND employee_number LIKE $2',
      [companyId, `${prefix}%`],
    );
    assert.equal(existing.rows[0].count, 0, 'run-specific directory seed must start empty');
    await database.query(
      `INSERT INTO employees(company_id,organization_id,employee_number,display_name,normalized_email)
       SELECT $1,$2,$3 || lpad(n::text,5,'0'),$4 || lpad(n::text,5,'0'),
              lower($3 || lpad(n::text,5,'0')) || '@kingturf.invalid'
       FROM generate_series(1,10000) AS n`,
      [companyId, organizationId, prefix, 'MVP3B directory employee '],
    );
    await database.query(
      `INSERT INTO customers(tenant_id,customer_number,name,normalized_name,status,owner_id,owner_organization_id,created_by,updated_by,updated_at)
       SELECT $1,$2 || lpad(n::text,4,'0'),$3 || lpad(n::text,4,'0'),lower($3 || lpad(n::text,4,'0')),
              'PROSPECT',$4,$5,$4,$4,now() - n * interval '1 second'
       FROM generate_series(1,250) AS n`,
      [companyId, 'MVP3B-CUST-', 'MVP3B customer ', employeeId, organizationId],
    );
    await database.query(
      `INSERT INTO opportunities(tenant_id,customer_id,name,status,owner_id,owner_organization_id,value,currency,probability_basis_points,expected_close_date,created_by,updated_by,updated_at)
       SELECT $1,c.id,$2 || lpad(n::text,4,'0'),'OPEN',$3,$4,1000,'CNY',5000,CURRENT_DATE + n,$3,$3,now() - n * interval '1 second'
       FROM generate_series(1,250) AS n
       JOIN customers c ON c.tenant_id=$1 AND c.customer_number=$5 || lpad(n::text,4,'0')`,
      [companyId, 'MVP3B-OPP-', employeeId, organizationId, 'MVP3B-CUST-'],
    );
    await database.query(
      `INSERT INTO business_documents(tenant_id,template_key,title,route,state,created_by,updated_at)
       SELECT $1,'01-mvp3b-page',$2 || lpad(n::text,4,'0'),'opportunities','DRAFT',$3,now() - n * interval '1 second'
       FROM generate_series(1,210) AS n`,
      [companyId, 'MVP3B-DOC-', employeeId],
    );
    await database.query('ANALYZE employees');
    let capturedQuery;
    const repository = new PostgresAuthorizationRepository({
      query: async (sql, values) => {
        if (sql.includes('FROM employees e LEFT JOIN identities i'))
          capturedQuery = { sql, values };
        return database.query(sql, values);
      },
    });
    const firstPage = await repository.listUserAccessProfiles(companyId, {
      limit: 100,
      q: prefix,
      sort: 'number',
    });
    await repository.listUserAccessProfiles(companyId, {
      limit: 100,
      q: prefix,
      sort: 'number',
      cursor: firstPage.items.at(-1).employeeId,
    });
    assert.ok(capturedQuery, 'directory repository must issue its production SQL query');
    const measured = await database.query(
      `EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${capturedQuery.sql}`,
      capturedQuery.values,
    );
    const result = measured.rows[0]['QUERY PLAN'][0];
    const planNodes = [];
    const visitPlan = (node) => {
      planNodes.push({
        type: node['Node Type'],
        relation: node['Relation Name'] ?? null,
        index: node['Index Name'] ?? null,
        rows: node['Actual Rows'] ?? null,
        loops: node['Actual Loops'] ?? null,
      });
      for (const child of node.Plans ?? []) visitPlan(child);
    };
    visitPlan(result.Plan);
    explainSummary = {
      planningTimeMs: result['Planning Time'],
      executionTimeMs: result['Execution Time'],
      limitActualRows: result.Plan['Actual Rows'],
      indexes: [...new Set(planNodes.map((node) => node.index).filter(Boolean))],
      topNode: {
        type: result.Plan['Node Type'],
        actualRows: result.Plan['Actual Rows'],
        actualTotalTimeMs: result.Plan['Actual Total Time'],
        sharedHitBlocks: result.Plan['Shared Hit Blocks'],
        sharedReadBlocks: result.Plan['Shared Read Blocks'],
      },
    };
    assert.equal(
      Number(
        (
          await database.query(
            'SELECT count(*)::int AS count FROM employees WHERE company_id=$1 AND employee_number LIKE $2',
            [companyId, `${prefix}%`],
          )
        ).rows[0].count,
      ),
      10000,
    );
  } finally {
    await database.close();
  }
  process.stdout.write(
    `3B_DIRECTORY_SQL ${JSON.stringify({ fixtureRows: 10000, ...explainSummary })}\n`,
  );
  const status = await runPlaywright(context, credentials, { secrets: knownSecrets(credentials) }, [
    'tests/e2e/mvp-journeys/3b-directory.spec.ts',
    'tests/e2e/mvp-journeys/3b-commercial-documents.spec.ts',
  ]);
  assert.equal(status, 0, '3B directory desktop/mobile acceptance failed');
} finally {
  if (started) await tearDown(context, { secrets: knownSecrets(credentials ?? {}) });
}
