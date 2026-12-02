#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertE2ELocalUrl } from '../db-target.mjs';
import { seedMvpJourneyFixtures } from './registry.mjs';

assert.equal(
  process.env.E2E_LOCAL_MVP_JOURNEYS,
  '1',
  'MVP journey seeder requires explicit opt-in',
);
assert.equal(
  process.env.E2E_LOCAL_MVP_ACCEPTANCE,
  '1',
  'MVP journey seeder requires acceptance mode',
);
assert.equal(process.env.E2E_LOCAL_GOVERNANCE, '1', 'MVP journey seeder requires governance mode');
assert.ok(
  ['mvp-full', 'mvp-t1-batch'].includes(process.env.MVP_JOURNEY_SUITE_ID),
  'only approved complete or single-batch MVP suite may seed business fixtures',
);
const connectionString = process.env.DATABASE_URL ?? '';
const target = new URL(connectionString);
target.search = '';
target.hash = '';
const requiredDatabase =
  process.env.MVP_JOURNEY_SUITE_ID === 'mvp-full' &&
  ['desktop', 'mobile'].includes(process.env.MVP_JOURNEY_VIEWPORT)
    ? `/kingturf_test_gov_mvp_${process.env.MVP_JOURNEY_VIEWPORT}`
    : '/kingturf_test_gov_mvp';
assertE2ELocalUrl(connectionString, requiredDatabase.slice(1));
assert.equal(target.pathname, requiredDatabase);

const credsFile = process.env.E2E_LOCAL_CREDS_FILE;
assert.ok(credsFile, 'E2E_LOCAL_CREDS_FILE is required');
const credentials = JSON.parse(readFileSync(credsFile, 'utf8'));
assert.equal(typeof credentials.admin?.login, 'string');
const { Database } = await import(
  new URL('../../../packages/database/src/index.ts', import.meta.url)
);
const database = new Database(connectionString);
const quoteIdentifier = (value) => `"${String(value).replaceAll('"', '""')}"`;
const oracleRole = `mvp_oracle_${randomBytes(8).toString('hex')}`;
const oraclePassword = randomBytes(32).toString('base64url');
let oracleCreated = false;
let fixtures;
try {
  const company = await database.query(
    'SELECT e.company_id AS id FROM identities i JOIN employees e ON e.id=i.employee_id WHERE i.login_name=$1',
    [credentials.admin.login],
  );
  assert.equal(company.rowCount, 1, 'synthetic company admin must resolve');
  const roleAccounts = Object.fromEntries(
    Object.entries(credentials)
      .filter(([, account]) => typeof account?.roleKey === 'string')
      .map(([key, account]) => [key, account]),
  );
  const roleLogins = Object.values(roleAccounts).map((account) => account.login);
  const employees = await database.query(
    'SELECT i.login_name AS login,e.id AS "employeeId",e.company_id AS "companyId",e.organization_id AS "teamId" FROM identities i JOIN employees e ON e.id=i.employee_id WHERE i.login_name=ANY($1::text[])',
    [roleLogins],
  );
  const byLogin = new Map(employees.rows.map((row) => [row.login, row]));
  const accounts = Object.fromEntries(
    Object.entries(roleAccounts).map(([key, account]) => {
      const found = byLogin.get(account.login);
      assert.ok(found, `${account.roleKey} synthetic employee is missing`);
      return [key, { ...account, ...found }];
    }),
  );
  fixtures = await seedMvpJourneyFixtures(database, {
    companyId: company.rows[0].id,
    accounts,
    runId: process.env.MVP_JOURNEY_RUN_ID ?? '',
    suiteId: process.env.MVP_JOURNEY_SUITE_ID,
  });
  await database.query(
    `CREATE ROLE ${quoteIdentifier(oracleRole)} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${oraclePassword}'`,
  );
  oracleCreated = true;
  await database.query(
    `ALTER ROLE ${quoteIdentifier(oracleRole)} SET default_transaction_read_only = on`,
  );
  await database.query(
    `GRANT CONNECT ON DATABASE ${quoteIdentifier(target.pathname.slice(1))} TO ${quoteIdentifier(oracleRole)}`,
  );
  await database.query(`GRANT USAGE ON SCHEMA public TO ${quoteIdentifier(oracleRole)}`);
  await database.query(
    `GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${quoteIdentifier(oracleRole)}`,
  );
  await database.query(
    `GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO ${quoteIdentifier(oracleRole)}`,
  );
  const oracleUrl = new URL(connectionString);
  oracleUrl.username = oracleRole;
  oracleUrl.password = oraclePassword;
  credentials.__journeyFixtures = fixtures;
  credentials.__journeyOracleDatabaseUrl = oracleUrl.href;
  credentials.__journeyOracleRoleName = oracleRole;
  const temporary = `${credsFile}.${process.pid}.tmp`;
  mkdirSync(dirname(credsFile), { recursive: true, mode: 0o700 });
  writeFileSync(temporary, JSON.stringify(credentials), { mode: 0o600, flag: 'wx' });
  chmodSync(temporary, 0o600);
  renameSync(temporary, credsFile);
  process.stdout.write('MVP journey fixture seed completed\n');
} catch (error) {
  if (fixtures) {
    try {
      const { cleanupMvpJourneyFixtures } = await import('./registry.mjs');
      await cleanupMvpJourneyFixtures(database, {
        runId: process.env.MVP_JOURNEY_RUN_ID ?? '',
        suiteId: process.env.MVP_JOURNEY_SUITE_ID,
        journeyFixtures: fixtures,
      });
    } catch (cleanupError) {
      error.message += `; fixture cleanup failed: ${cleanupError.message}`;
    }
  }
  if (oracleCreated) await database.query(`DROP ROLE IF EXISTS ${quoteIdentifier(oracleRole)}`);
  throw error;
} finally {
  await database.close();
}
