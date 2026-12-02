import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/iu;
const safeRunId = (runId) =>
  String(runId)
    .replaceAll(/[^A-Za-z0-9-]/gu, '')
    .slice(-24);
const quoteIdentifier = (value) => `"${String(value).replaceAll('"', '""')}"`;

/** T5 uses the real T1/T2/T3 objects; this seeder only provides stable identifiers. */
export async function seedMvpJourneyFixture(database, { companyId, runId, suiteId }) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T5 requires explicit opt-in');
  assert.equal(suiteId, 'mvp-full', 'T5 is release-suite-only');
  assert.match(companyId, UUID);
  const result = await database.query('SELECT current_database() AS name');
  const viewportId =
    result.rows[0]?.name === 'kingturf_test_gov_mvp_desktop'
      ? 'desktop'
      : result.rows[0]?.name === 'kingturf_test_gov_mvp_mobile'
        ? 'mobile'
        : null;
  assert.ok(viewportId, 'T5 requires an exact disposable viewport database');
  const suffix = `${safeRunId(runId)}-${viewportId}`;
  const lateEventRollbackKey = `T5-LATE-EVENT-${suffix}`;
  const lateEventRollbackCorrelationId = randomUUID();
  const hookSuffix = randomUUID().replaceAll('-', '');
  const hookFunction = `mvp_t5_late_event_${hookSuffix}`;
  const hookTrigger = `mvp_t5_late_event_${hookSuffix}`;
  const quoteLiteral = (value) => `'${String(value).replaceAll("'", "''")}'`;
  await database.query(`CREATE FUNCTION public.${quoteIdentifier(hookFunction)}() RETURNS trigger LANGUAGE plpgsql AS $mvp_t5$
    BEGIN
      IF NEW.event_type='shipment.confirmed'
         AND NEW.correlation_id=${quoteLiteral(lateEventRollbackCorrelationId)}::uuid THEN
        RAISE EXCEPTION 'MVP_T5_LATE_EVENT_CONFLICT'
          USING ERRCODE='23505', CONSTRAINT='mvp_t5_late_event_conflict';
      END IF;
      RETURN NEW;
    END
  $mvp_t5$`);
  try {
    await database.query(`CREATE TRIGGER ${quoteIdentifier(hookTrigger)} AFTER INSERT ON public.domain_event_outbox
      FOR EACH ROW EXECUTE FUNCTION public.${quoteIdentifier(hookFunction)}()`);
  } catch (error) {
    await database.query(`DROP FUNCTION IF EXISTS public.${quoteIdentifier(hookFunction)}()`);
    throw error;
  }
  return {
    [viewportId]: {
      companyId,
      viewportId,
      workOrderNumber: `WO-T2-${suffix}`,
      salesOrderNumber: `SO-T1-${suffix}`,
      lateEventRollbackKey,
      lateEventRollbackCorrelationId,
      lateEventRollbackHookName: hookTrigger,
    },
  };
}

/** Remove the one-shot failure hook and verify no database object remains. */
export async function cleanupMvpJourneyFixture(database, { companyId, suiteId, journeyFixtures }) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T5 cleanup requires explicit opt-in');
  assert.equal(suiteId, 'mvp-full', 'T5 cleanup is release-suite-only');
  assert.match(companyId, UUID);
  const target = await database.query('SELECT current_database() AS name');
  const viewportId = process.env.MVP_JOURNEY_VIEWPORT;
  const expectedDatabase =
    viewportId === 'desktop'
      ? 'kingturf_test_gov_mvp_desktop'
      : viewportId === 'mobile'
        ? 'kingturf_test_gov_mvp_mobile'
        : null;
  assert.ok(expectedDatabase, 'T5 cleanup requires an exact disposable viewport database');
  assert.equal(target.rows[0]?.name, expectedDatabase);
  for (const fixture of Object.values(journeyFixtures?.T5 ?? {})) {
    const hookName = fixture?.lateEventRollbackHookName;
    if (!hookName) continue;
    assert.match(hookName, /^mvp_t5_late_event_[a-f0-9]{32}$/u);
    await database.query(
      `DROP TRIGGER IF EXISTS ${quoteIdentifier(hookName)} ON public.domain_event_outbox`,
    );
    await database.query(`DROP FUNCTION IF EXISTS public.${quoteIdentifier(hookName)}()`);
    const remaining = await database.query(
      `SELECT t.tgname,p.proname FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
        WHERE NOT t.tgisinternal AND t.tgname=$1 AND p.proname=$1`,
      [hookName],
    );
    assert.equal(remaining.rowCount, 0, 'T5 late-event hook cleanup left database objects behind');
  }
}
