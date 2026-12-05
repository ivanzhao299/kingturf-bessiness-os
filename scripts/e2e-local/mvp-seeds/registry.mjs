import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  ACCOUNT_SELF_SERVICE_JOURNEY_IDS,
  journeyIdsForSuite,
  MVP_JOURNEY_IDS,
} from './suite-id.mjs';

export { MVP_JOURNEY_IDS } from './suite-id.mjs';

const SEEDER_URLS = new Map(
  [...MVP_JOURNEY_IDS, ...ACCOUNT_SELF_SERVICE_JOURNEY_IDS].map((id) => [
    id,
    new URL(`./${id.toLowerCase()}.mjs`, import.meta.url),
  ]),
);

function assertNoCredentialLikeKeys(value, path = 'fixture') {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoCredentialLikeKeys(entry, `${path}[${index}]`));
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    assert.doesNotMatch(
      key,
      /password|secret|token|credential|cookie|csrf/iu,
      `${path}.${key} must not contain credentials`,
    );
    assertNoCredentialLikeKeys(child, `${path}.${key}`);
  }
}

export async function seedMvpJourneyFixtures(database, context) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1');
  const journeyIds = journeyIdsForSuite(context.suiteId);
  assert.ok(journeyIds, 'unsupported MVP journey fixture suite');
  assert.match(context.runId, /^[A-Za-z0-9._:-]{1,128}$/u, 'journey run id is invalid');
  const fixtures = {};
  try {
    for (const id of journeyIds) {
      const seederUrl = SEEDER_URLS.get(id);
      assert.ok(seederUrl);
      try {
        await access(fileURLToPath(seederUrl));
      } catch {
        throw new Error(`required ${id} database fixture seeder is missing`);
      }
      const { seedMvpJourneyFixture } = await import(seederUrl.href);
      assert.equal(
        typeof seedMvpJourneyFixture,
        'function',
        `${id} fixture seeder must export seedMvpJourneyFixture`,
      );
      const value = await seedMvpJourneyFixture(database, {
        ...context,
        journeyFixtures: fixtures,
      });
      fixtures[id] = value;
      assert.ok(
        value && typeof value === 'object' && !Array.isArray(value),
        `${id} fixture is empty`,
      );
      assertNoCredentialLikeKeys(value, id);
    }
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    try {
      await cleanupMvpJourneyFixtures(database, {
        ...context,
        journeyFixtures: fixtures,
      });
    } catch (cleanupError) {
      failure.message += `; partial fixture cleanup failed: ${cleanupError.message}`;
    }
    throw failure;
  }
  return fixtures;
}

export async function cleanupMvpJourneyFixtures(database, context) {
  const errors = [];
  const suiteIds = journeyIdsForSuite(context.suiteId);
  assert.ok(suiteIds, 'unsupported MVP cleanup fixture suite');
  const seededIds = suiteIds.filter((id) => Object.hasOwn(context.journeyFixtures ?? {}, id));
  for (const id of seededIds.reverse()) {
    const seederUrl = SEEDER_URLS.get(id);
    try {
      await access(fileURLToPath(seederUrl));
      const seeder = await import(seederUrl.href);
      if (seeder.cleanupMvpJourneyFixture)
        await seeder.cleanupMvpJourneyFixture(database, {
          ...context,
          journeyFixtures: context.journeyFixtures ?? {},
        });
    } catch (error) {
      errors.push(`${id}: ${error.message}`);
    }
  }
  assert.equal(errors.length, 0, `MVP fixture cleanup failed: ${errors.join('; ')}`);
}

export async function assertNoMvpRollbackHooks(database, journeyFixtures = {}) {
  const t1Fixtures = Object.values(journeyFixtures.T1 ?? {});
  const triggerNames = [
    ...new Set(t1Fixtures.map((fixture) => fixture.rollbackTriggerName).filter(Boolean)),
  ];
  const functionNames = [
    ...new Set(t1Fixtures.map((fixture) => fixture.rollbackFunctionName).filter(Boolean)),
  ];
  const schemaNames = [
    ...new Set(t1Fixtures.map((fixture) => fixture.rollbackSchemaName).filter(Boolean)),
  ];
  if (triggerNames.length) {
    const remaining = await database.query(
      'SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname=ANY($1::text[])',
      [triggerNames],
    );
    assert.equal(remaining.rowCount, 0, 'rollback test trigger remains after cleanup');
  }
  if (functionNames.length) {
    const remaining = await database.query(
      'SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE p.proname=ANY($1::text[])',
      [functionNames],
    );
    assert.equal(remaining.rowCount, 0, 'rollback test function remains after cleanup');
  }
  if (schemaNames.length) {
    const remaining = await database.query(
      'SELECT nspname FROM pg_namespace WHERE nspname=ANY($1::text[])',
      [schemaNames],
    );
    assert.equal(remaining.rowCount, 0, 'rollback test schema remains after cleanup');
  }
}
