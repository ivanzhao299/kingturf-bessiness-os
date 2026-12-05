import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { expectedJourneyDatabase, journeyIdsForSuite } from './suite-id.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** Seed only employee directory targets; all identities, credentials, and sessions are created through the UI. */
export async function seedAccountSelfServiceFixture(
  database,
  { companyId, runId, suiteId, journeyId, journeyFixtures },
) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'account fixture requires explicit opt-in');
  assert.ok(journeyIdsForSuite(suiteId)?.includes(journeyId), 'account fixture suite is invalid');
  assert.match(companyId, UUID, 'synthetic company id must be a UUID');
  assert.match(runId, /^[A-Za-z0-9._:-]{1,128}$/u, 'journey run id is invalid');
  const viewportId = process.env.MVP_JOURNEY_VIEWPORT;
  const target = await database.query('SELECT current_database() AS name');
  assert.equal(
    target.rows[0]?.name,
    expectedJourneyDatabase(suiteId, viewportId, process.env.E2E_LOCAL_DATABASE),
    'account fixtures require the exact disposable viewport database',
  );

  if (journeyId !== 'A01') {
    const seeded = journeyFixtures?.A01?.targets?.[journeyId];
    assert.ok(seeded?.employeeId, `${journeyId} synthetic employee fixture is required`);
    return seeded;
  }

  const suffix = createHash('sha256')
    .update(`${runId}:${viewportId}`)
    .digest('hex')
    .slice(0, 10)
    .toUpperCase();
  const teamId = randomUUID();
  await database.query(
    "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES($1,$2,$2,$3,'账号自助验收组','TEAM')",
    [teamId, companyId, `AS-${suffix}`],
  );
  const targets = {};
  for (const [index, journey] of ['A01', 'A02', 'A03'].entries()) {
    const employeeId = randomUUID();
    const employeeNumber = `AS-${suffix}-${String(index + 1).padStart(2, '0')}`;
    await database.query(
      'INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email,active) VALUES($1,$2,$3,$4,$5,$6,true)',
      [
        employeeId,
        companyId,
        teamId,
        employeeNumber,
        `账号自助合成员工 ${journey}`,
        `${employeeNumber.toLowerCase()}@example.test`,
      ],
    );
    targets[journey] = {
      companyId,
      viewportId,
      employeeId,
      employeeNumber,
      displayName: `账号自助合成员工 ${journey}`,
    };
  }
  return { companyId, viewportId, targets };
}
