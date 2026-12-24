import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { authorizeQuery } from '../src/policy.ts';
import { PostgresAuthorizationRepository, PostgresSecurityStore } from '../src/repositories.ts';
import { ownedPostgres } from './fixtures/owned-postgres.ts';

it('removes the pilot assignment from a live session without altering the formal issuer', async () => {
  const fixture = await ownedPostgres('quote_pilot_revoke');
  try {
    const { db, company, team, employee } = fixture;
    const security = new PostgresSecurityStore(db);
    const authz = new PostgresAuthorizationRepository(db);
    const issuer = async (code: string) => {
      const employeeId = randomUUID(),
        roleId = randomUUID(),
        identityId = randomUUID();
      const testHash = randomBytes(32).toString('hex');
      await db.query(
        'INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,$4,$4,$5)',
        [employeeId, company, team, code, code.toLowerCase() + '@owned.test'],
      );
      await db.query(
        'INSERT INTO organization_memberships(employee_id,organization_id) VALUES($1,$2)',
        [employeeId, company],
      );
      await db.query('INSERT INTO identities(id,employee_id,login_name) VALUES($1,$2,$3)', [
        identityId,
        employeeId,
        code.toLowerCase(),
      ]);
      await db.query('INSERT INTO roles(id,organization_id,code,name) VALUES($1,$2,$3,$3)', [
        roleId,
        company,
        code,
      ]);
      await db.query(
        "INSERT INTO role_permission_grants(role_id,permission_id,data_scopes) SELECT $1,id,ARRAY['COMPANY']::data_scope[] FROM permissions WHERE capability IN ('quote:read','quote:issue')",
        [roleId],
      );
      await db.query('INSERT INTO employee_role_assignments(employee_id,role_id) VALUES($1,$2)', [
        employeeId,
        roleId,
      ]);
      await db.query(
        "INSERT INTO sessions(identity_id,organization_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [identityId, company, testHash],
      );
      return {
        employeeId,
        roleId,
        resolve: () => {
          const now = new Date();
          return security.resolveSession(testHash, now, new Date(now.getTime() - 3_600_000));
        },
        revoke: () => security.revokeSession(testHash),
      };
    };
    const pilot = await issuer('KT_FIELD_PILOT_ISSUER');
    const formal = await issuer('FORMAL_ISSUER');
    const previous = await pilot.resolve();
    const before = await formal.resolve();
    const correlation = randomUUID();
    await authz.unassign(
      pilot.employeeId,
      pilot.roleId,
      { employeeId: employee, companyId: company },
      correlation,
    );
    const after = await pilot.resolve();
    expect(after?.actor.employeeId).toBe(pilot.employeeId);
    for (const capability of ['quote:read', 'quote:issue'] as const) {
      expect(authorizeQuery(previous, capability).scopes).toEqual(['COMPANY']);
      expect(() => authorizeQuery(after, capability)).toThrow('Permission denied');
      expect(authorizeQuery(await formal.resolve(), capability).scopes).toEqual(
        authorizeQuery(before, capability).scopes,
      );
    }
    const audit = await db.query(
      "SELECT target_id FROM audit_events WHERE action='authorization.unassign' AND organization_id=$1 AND actor_id=$2 AND correlation_id=$3",
      [company, employee, correlation],
    );
    expect(audit.rows).toEqual([{ target_id: pilot.employeeId }]);
    expect(await pilot.revoke()).toBe(true);
    expect(await pilot.resolve()).toBeNull();
  } finally {
    await fixture.close();
  }
}, 60000);
