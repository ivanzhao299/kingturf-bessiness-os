#!/usr/bin/env node
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { assertNoMvpRollbackHooks, cleanupMvpJourneyFixtures } from './registry.mjs';
import { assertE2ELocalUrl } from '../db-target.mjs';

assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1');
assert.ok(['mvp-full', 'mvp-t1-batch'].includes(process.env.MVP_JOURNEY_SUITE_ID));
const credsFile = process.env.E2E_LOCAL_CREDS_FILE;
assert.ok(credsFile);
const credentials = JSON.parse(readFileSync(credsFile, 'utf8'));
const connectionString = process.env.DATABASE_URL;
assert.ok(connectionString, 'admin DATABASE_URL is required for fixture cleanup');
const expectedDatabaseName =
  process.env.MVP_JOURNEY_SUITE_ID === 'mvp-full' &&
  ['desktop', 'mobile'].includes(process.env.MVP_JOURNEY_VIEWPORT)
    ? `kingturf_test_gov_mvp_${process.env.MVP_JOURNEY_VIEWPORT}`
    : 'kingturf_test_gov_mvp';
assertE2ELocalUrl(connectionString, expectedDatabaseName);
const { Database } = await import(
  new URL('../../../packages/database/src/index.ts', import.meta.url)
);
const database = new Database(connectionString);
const quoteIdentifier = (value) => `"${String(value).replaceAll('"', '""')}"`;
let failure;
try {
  await cleanupMvpJourneyFixtures(database, {
    runId: process.env.MVP_JOURNEY_RUN_ID ?? '',
    suiteId: process.env.MVP_JOURNEY_SUITE_ID,
    journeyFixtures: credentials.__journeyFixtures ?? {},
  });
  await assertNoMvpRollbackHooks(database, credentials.__journeyFixtures ?? {});
} catch (error) {
  failure = error;
} finally {
  try {
    if (credentials.__journeyOracleRoleName) {
      const currentDatabase = await database.query('SELECT current_database() AS name');
      await database.query(
        `REVOKE CONNECT ON DATABASE ${quoteIdentifier(currentDatabase.rows[0].name)} FROM ${quoteIdentifier(credentials.__journeyOracleRoleName)}`,
      );
      await database.query(`DROP OWNED BY ${quoteIdentifier(credentials.__journeyOracleRoleName)}`);
      await database.query(`DROP ROLE ${quoteIdentifier(credentials.__journeyOracleRoleName)}`);
    }
  } catch (error) {
    failure ??= error;
  }
  await database.close();
}
delete credentials.__journeyOracleDatabaseUrl;
delete credentials.__journeyOracleRoleName;
delete credentials.__journeyFixtures;
const temporary = `${credsFile}.${process.pid}.cleanup`;
writeFileSync(temporary, JSON.stringify(credentials), { mode: 0o600, flag: 'wx' });
chmodSync(temporary, 0o600);
renameSync(temporary, credsFile);
if (failure) throw failure;
process.stdout.write('MVP journey fixture cleanup completed\n');
