import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate } from '@kingturf/database';
import { PostgresComplaintRepository } from '../src/complaint-repositories.js';

const connectionString = (() => {
  const value = process.env.DATABASE_URL;
  if (!value)
    throw new Error(
      'DATABASE_URL is required; complaint assignment PostgreSQL tests may not be skipped',
    );
  return value;
})();

describe('complaint assignment option PostgreSQL scope', () => {
  const schema = `complaint_assignment_${randomUUID().replaceAll('-', '')}`;
  const company = randomUUID();
  const otherCompany = randomUUID();
  const team = randomUUID();
  const childTeam = randomUUID();
  const otherTeam = randomUUID();
  const otherTenantTeam = randomUUID();
  const actor = randomUUID();
  const candidate = randomUUID();
  const outOfScope = randomUUID();
  const wrongTenant = randomUUID();
  const noNcrGrant = randomUUID();
  const inactive = randomUUID();
  const role = randomUUID();
  const otherRole = randomUUID();
  let admin: Database | undefined;
  let db: Database | undefined;

  beforeAll(async () => {
    admin = new Database(connectionString);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const scoped = new URL(connectionString);
    scoped.searchParams.set('options', `-csearch_path=${schema}`);
    db = new Database(scoped.toString());
    await migrate(db);
    await db.query(
      "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'KT','KingTurf','COMPANY'),($2,'OTHER','Other','COMPANY')",
      [company, otherCompany],
    );
    await db.query(
      "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES($1,$2,$3,'QA','Quality','TEAM'),($4,$2,$1,'SUBQA','Sub quality','TEAM'),($5,$2,$3,'OTHERQA','Other quality','TEAM'),($6,$7,$7,'OTHER-T','Other tenant team','TEAM')",
      [team, company, company, childTeam, otherTeam, otherTenantTeam, otherCompany],
    );
    await db.query(
      `INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES
       ($1,$2,$3,'ACTOR','Actor','actor@kt.test'),($4,$2,$3,'CANDIDATE','Candidate','candidate@kt.test'),
       ($5,$2,$6,'OUTSIDE','Outside','outside@kt.test'),($7,$8,$9,'OTHER','Other tenant','other@kt.test'),
       ($10,$2,$3,'NO-NCR','No NCR grant','no-ncr@kt.test'),($11,$2,$3,'INACTIVE','Inactive','inactive@kt.test')`,
      [
        actor,
        company,
        team,
        candidate,
        outOfScope,
        otherTeam,
        wrongTenant,
        otherCompany,
        otherTenantTeam,
        noNcrGrant,
        inactive,
      ],
    );
    await db.query(
      'INSERT INTO organization_memberships(organization_id,employee_id) SELECT $1,id FROM employees WHERE id=ANY($2::uuid[])',
      [company, [actor, candidate, outOfScope, noNcrGrant, inactive]],
    );
    await db.query(
      "INSERT INTO roles(id,organization_id,code,name) VALUES($1,$2,'QUALITY-INVESTIGATOR','Quality investigator')",
      [role, company],
    );
    await db.query(
      "INSERT INTO roles(id,organization_id,code,name) VALUES($1,$2,'OTHER-QUALITY-INVESTIGATOR','Other quality investigator')",
      [otherRole, otherCompany],
    );
    await db.query(
      `INSERT INTO role_permission_grants(role_id,permission_id,data_scopes)
       SELECT r.id,p.id,ARRAY['COMPANY']::data_scope[] FROM roles r
       CROSS JOIN permissions p WHERE r.id=ANY($1::uuid[]) AND p.capability='ncr:manage'`,
      [[role, otherRole]],
    );
    await db.query(
      'INSERT INTO employee_role_assignments(employee_id,role_id) VALUES($1,$3),($2,$3),($4,$5),($6,$3)',
      [candidate, outOfScope, role, wrongTenant, otherRole, inactive],
    );
    await db.query('UPDATE employees SET active=false WHERE id=$1', [inactive]);
    await db.query(
      'INSERT INTO organization_memberships(organization_id,employee_id) VALUES($1,$2)',
      [otherCompany, wrongTenant],
    );
  });

  afterAll(async () => {
    if (db) await db.close();
    if (admin) {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.close();
    }
  });

  it('returns only active same-tenant ncr:manage employees within the caller team scope', async () => {
    if (!db) throw new Error('Database fixture was not initialized');
    const repository = new PostgresComplaintRepository(db);
    const items = await repository.listAssignmentOptions({
      actor: { companyId: company, employeeId: actor },
      scopes: ['TEAM'],
      anchors: [{ scope: 'TEAM', organizationId: team }],
    });

    expect(items).toEqual([{ id: candidate, name: 'Candidate', employeeNumber: 'CANDIDATE' }]);
  });
});
