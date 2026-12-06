import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertTestDatabaseTarget, Database, migrate } from '@kingturf/database';
import { PostgresAuthorizationRepository } from '../src/repositories.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error(
    'DATABASE_URL required; identity session count PostgreSQL test may not be skipped',
  );
assertTestDatabaseTarget(connectionString, process.env.NODE_ENV);

describe('identity 360 session count with real PostgreSQL', () => {
  const schema = `identity_session_count_${randomUUID().replaceAll('-', '')}`;
  const companyId = randomUUID();
  const teamId = randomUUID();
  const activeEmployeeId = randomUUID();
  const inactiveEmployeeId = randomUUID();
  const activeIdentityId = randomUUID();
  const inactiveIdentityId = randomUUID();
  let admin: Database | undefined;
  let database: Database | undefined;
  let schemaCreated = false;
  let repository: PostgresAuthorizationRepository;

  beforeAll(async () => {
    admin = new Database(connectionString);
    await admin.query(`CREATE SCHEMA ${schema}`);
    schemaCreated = true;
    const scoped = new URL(connectionString);
    scoped.searchParams.set('options', `-csearch_path=${schema}`);
    database = new Database(scoped.toString());
    await migrate(database);
    await database.query(
      "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'SESSION-COUNT-COMPANY','Session count company','COMPANY')",
      [companyId],
    );
    await database.query(
      "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES($1,$2,$2,'SESSION-COUNT-TEAM','Session count team','TEAM')",
      [teamId, companyId],
    );
    await database.query(
      `INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email)
       VALUES($1,$3,$4,'SESSION-COUNT-ACTIVE','Active employee','active@example.test'),
             ($2,$3,$4,'SESSION-COUNT-INACTIVE','Inactive employee','inactive@example.test')`,
      [activeEmployeeId, inactiveEmployeeId, companyId, teamId],
    );
    await database.query(
      `INSERT INTO identities(id,employee_id,login_name)
       VALUES($1,$3,'session-count-active'),($2,$4,'session-count-inactive')`,
      [activeIdentityId, inactiveIdentityId, activeEmployeeId, inactiveEmployeeId],
    );
    await database.query('UPDATE employees SET active=false WHERE id=$1', [inactiveEmployeeId]);
    const tokenHashes = Array.from({ length: 5 }, () => randomBytes(32).toString('hex'));
    await database.query(
      `INSERT INTO sessions(identity_id,organization_id,token_hash,expires_at,revoked_at,last_seen_at)
       VALUES($1,$3,$4,now()+interval '1 hour',NULL,now()),
             ($1,$3,$5,now()+interval '1 hour',NULL,now()-interval '2 hours'),
             ($1,$3,$6,now()+interval '1 hour',now(),now()),
             ($1,$3,$7,now()-interval '1 hour',NULL,now()),
             ($2,$3,$8,now()+interval '1 hour',NULL,now())`,
      [activeIdentityId, inactiveIdentityId, companyId, ...tokenHashes],
    );
    repository = new PostgresAuthorizationRepository(database);
  });

  afterAll(async () => {
    await database?.close();
    if (admin) {
      if (schemaCreated) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.close();
    }
  });

  it('counts unrevoked, unexpired sessions, including idle and inactive-employee rows', async () => {
    const page = await repository.listUserAccessProfiles(companyId, {
      limit: 50,
      status: 'accounts',
    });
    const active = page.items.find((row) => row.employeeId === activeEmployeeId);
    const inactive = page.items.find((row) => row.employeeId === inactiveEmployeeId);

    expect(active?.activeSessionCount).toBe(2);
    expect(inactive?.employeeActive).toBe(false);
    expect(inactive?.activeSessionCount).toBe(1);
    expect(Object.hasOwn(active ?? {}, 'activeSessionCount')).toBe(true);
  });
});
