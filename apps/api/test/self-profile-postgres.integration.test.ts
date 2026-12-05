import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertTestDatabaseTarget, Database, migrate } from '@kingturf/database';
import {
  PostgresEmployeeRepository,
  PostgresOrganizationRepository,
  PostgresSecurityStore,
} from '../src/repositories.js';
import { PostgresCredentialChangeAttemptStore } from '../src/credential-change-attempts.ts';
import { buildApp, type ApiApplication, type ApiRequest } from '../src/app.js';
import { AuthenticationService, PasswordHasher } from '../src/security.ts';

const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('DATABASE_URL is required; self profile PostgreSQL tests may not be skipped');
assertTestDatabaseTarget(connectionString, process.env.NODE_ENV);

const password = 'self-profile-test-password';
const passwordOptions = {
  saltBytes: 16,
  keyLength: 32,
  cost: 16_384,
  blockSize: 8,
  parallelization: 1,
} as const;

type User = Readonly<{
  employeeId: string;
  identityId: string;
  companyId: string;
  login: string;
  displayName: string;
  employeeNumber: string;
  workEmail: string;
}>;

describe('self profile API with real PostgreSQL', () => {
  const schema = `self_profile_${randomUUID().replaceAll('-', '')}`;
  const companies = [randomUUID(), randomUUID()] as const;
  const teams = [randomUUID(), randomUUID()] as const;
  const secret = randomBytes(32).toString('hex');
  let admin: Database;
  let database: Database;
  let application: ApiApplication;
  let employees: PostgresEmployeeRepository;
  let users: readonly [User, User];
  let schemaCreated = false;
  let adminCreated = false;
  let databaseCreated = false;

  async function seedUser(index: 0 | 1): Promise<User> {
    const companyId = companies[index];
    const teamId = teams[index];
    const employeeId = randomUUID();
    const identityId = randomUUID();
    const login = `profile-${String(index)}-${randomUUID()}`;
    const displayName = index === 0 ? '企业姓名甲' : '企业姓名乙';
    const employeeNumber = `PROFILE-${String(index)}-${randomUUID().slice(0, 8)}`;
    const workEmail = `${login}@example.test`;
    const hasher = new PasswordHasher(passwordOptions);
    await database.query(
      'INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,$4,$5,$6)',
      [employeeId, companyId, teamId, employeeNumber, displayName, workEmail],
    );
    await database.query('INSERT INTO identities(id,employee_id,login_name) VALUES($1,$2,$3)', [
      identityId,
      employeeId,
      login,
    ]);
    await database.query(
      "INSERT INTO password_credentials(identity_id,algorithm,password_hash) VALUES($1,'scrypt',$2)",
      [identityId, await hasher.hash(password)],
    );
    await database.query(
      'INSERT INTO organization_memberships(organization_id,employee_id) VALUES($1,$2)',
      [companyId, employeeId],
    );
    return { employeeId, identityId, companyId, login, displayName, employeeNumber, workEmail };
  }

  async function dispatch(
    request: Omit<ApiRequest, 'headers'> & Readonly<{ headers?: ApiRequest['headers'] }>,
    token?: string,
  ) {
    return application.dispatch({
      ...request,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'x-correlation-id': randomUUID(),
        ...(request.headers ?? {}),
      },
    });
  }

  async function login(user: User): Promise<string> {
    const response = await dispatch({
      method: 'POST',
      pathname: '/api/v1/auth/token-login',
      headers: { 'content-type': 'application/json' },
      body: { login: user.login, password },
    });
    expect(response.statusCode).toBe(200);
    const result = response.body as { token?: unknown };
    expect(typeof result.token).toBe('string');
    return result.token as string;
  }

  async function profile(token: string) {
    return dispatch({ method: 'GET', pathname: '/api/v1/me/profile' }, token);
  }

  beforeAll(async () => {
    admin = new Database(connectionString);
    adminCreated = true;
    await admin.query(`CREATE SCHEMA ${schema}`);
    schemaCreated = true;
    const scoped = new URL(connectionString);
    scoped.searchParams.set('options', `-csearch_path=${schema}`);
    database = new Database(scoped.toString());
    databaseCreated = true;
    await migrate(database);
    await database.query(
      "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'SELF-A','Company A','COMPANY'),($2,'SELF-B','Company B','COMPANY')",
      companies,
    );
    await database.query(
      "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES($1,$3,$3,'TEAM-A','Sales A','TEAM'),($2,$4,$4,'TEAM-B','Sales B','TEAM')",
      [...teams, ...companies],
    );
    users = [await seedUser(0), await seedUser(1)];
    const securityStore = new PostgresSecurityStore(database);
    const auth = new AuthenticationService(
      securityStore,
      new PasswordHasher(passwordOptions),
      { secret, ttlSeconds: 3600, idleSeconds: 3600 },
      securityStore,
      undefined,
      new PostgresCredentialChangeAttemptStore(database),
    );
    employees = new PostgresEmployeeRepository(database);
    application = buildApp({
      auth,
      employees,
      organizations: new PostgresOrganizationRepository(database),
    });
  });

  afterAll(async () => {
    if (databaseCreated) await database.close();
    if (adminCreated) {
      if (schemaCreated) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.close();
    }
  });

  it('serves the fixed self projection to permissionless users and keeps tenants isolated', async () => {
    const userA = users[0];
    const userB = users[1];
    const tokenA = await login(userA);
    const tokenB = await login(userB);
    const resultA = await profile(tokenA);
    const resultB = await profile(tokenB);
    expect(resultA.statusCode).toBe(200);
    expect(resultA.body).toEqual({
      displayName: userA.displayName,
      employeeNumber: userA.employeeNumber,
      organizationName: 'Sales A',
      workEmail: userA.workEmail,
      preferredName: null,
      version: 1,
    });
    expect(resultB.statusCode).toBe(200);
    expect(resultB.body).toMatchObject({
      displayName: userB.displayName,
      employeeNumber: userB.employeeNumber,
      organizationName: 'Sales B',
      workEmail: userB.workEmail,
      preferredName: null,
    });
    expect(
      await employees.getOwnProfile({ employeeId: userA.employeeId, companyId: userB.companyId }),
    ).toBeNull();
    await database.query(
      'UPDATE organization_memberships SET active=false WHERE organization_id=$1 AND employee_id=$2',
      [userA.companyId, userA.employeeId],
    );
    expect(
      await employees.getOwnProfile({ employeeId: userA.employeeId, companyId: userA.companyId }),
    ).toBeNull();
    await database.query(
      'UPDATE organization_memberships SET active=true WHERE organization_id=$1 AND employee_id=$2',
      [userA.companyId, userA.employeeId],
    );
    await database.query('UPDATE organizations SET active=false WHERE id=$1', [teams[0]]);
    expect(
      await employees.getOwnProfile({ employeeId: userA.employeeId, companyId: userA.companyId }),
    ).toBeNull();
    await database.query('UPDATE organizations SET active=true WHERE id=$1', [teams[0]]);
    await database.query('UPDATE employees SET active=false WHERE id=$1', [userA.employeeId]);
    expect(
      await employees.getOwnProfile({ employeeId: userA.employeeId, companyId: userA.companyId }),
    ).toBeNull();
    await database.query('UPDATE employees SET active=true WHERE id=$1', [userA.employeeId]);
  });

  it('rejects query and caller-supplied subject/company fields', async () => {
    const user = users[0];
    const token = await login(user);
    expect(
      (
        await dispatch(
          {
            method: 'GET',
            pathname: '/api/v1/me/profile',
            hasQuery: true,
            query: { employeeId: users[1].employeeId },
          },
          token,
        )
      ).statusCode,
    ).toBe(400);
    for (const body of [
      { preferredName: 'Sam', expectedVersion: 1, employeeId: users[1].employeeId },
      { preferredName: 'Sam', expectedVersion: 1, companyId: users[1].companyId },
      { preferredName: 'Sam', expectedVersion: 1, targetId: users[1].employeeId },
    ])
      expect(
        (await dispatch({ method: 'PATCH', pathname: '/api/v1/me/profile', body }, token))
          .statusCode,
      ).toBe(400);
    expect((await profile(token)).body).toMatchObject({ preferredName: null, version: 1 });
  });

  it('normalizes, saves, clears, and leaves the enterprise name and employee version semantics intact', async () => {
    const user = users[0];
    const token = await login(user);
    const saved = await dispatch(
      {
        method: 'PATCH',
        pathname: '/api/v1/me/profile',
        body: { preferredName: '  Jose\u0301  ', expectedVersion: 1 },
      },
      token,
    );
    expect(saved.statusCode).toBe(200);
    expect(saved.body).toMatchObject({
      preferredName: 'José',
      displayName: user.displayName,
      version: 2,
    });
    const session = await dispatch({ method: 'GET', pathname: '/api/v1/auth/session' }, token);
    expect(session.body).toMatchObject({ preferredName: 'José', displayName: user.displayName });

    const noop = await dispatch(
      {
        method: 'PATCH',
        pathname: '/api/v1/me/profile',
        body: { preferredName: 'José', expectedVersion: 2 },
      },
      token,
    );
    expect(noop.statusCode).toBe(200);
    expect(noop.body).toMatchObject({ preferredName: 'José', version: 2 });
    let audit = await database.query<{ count: number }>(
      "SELECT count(*)::integer count FROM audit_events WHERE action='employee.profile_update' AND target_id=$1",
      [user.employeeId],
    );
    expect(audit.rows[0]?.count).toBe(1);

    const cleared = await dispatch(
      {
        method: 'PATCH',
        pathname: '/api/v1/me/profile',
        body: { preferredName: null, expectedVersion: 2 },
      },
      token,
    );
    expect(cleared.body).toMatchObject({
      preferredName: null,
      displayName: user.displayName,
      version: 3,
    });
    audit = await database.query<{ count: number }>(
      "SELECT count(*)::integer count FROM audit_events WHERE action='employee.profile_update' AND target_id=$1",
      [user.employeeId],
    );
    expect(audit.rows[0]?.count).toBe(2);
    const unchanged = await database.query<{ display_name: string }>(
      'SELECT display_name FROM employees WHERE id=$1',
      [user.employeeId],
    );
    expect(unchanged.rows[0]?.display_name).toBe(user.displayName);
  });

  it('enforces code point limits, rejects raw controls and bidi controls before trim, and returns version conflicts', async () => {
    const user = users[1];
    const token = await login(user);
    for (const preferredName of [
      '😀'.repeat(41),
      '\nSam',
      'Sam\n',
      '\tSam',
      'Sam\t',
      '\n\t',
      'Sam\u202eName',
      '\u2066Sam',
      '\ud800',
    ])
      expect(
        (
          await dispatch(
            {
              method: 'PATCH',
              pathname: '/api/v1/me/profile',
              body: { preferredName, expectedVersion: 1 },
            },
            token,
          )
        ).statusCode,
      ).toBe(400);
    const valid = await dispatch(
      {
        method: 'PATCH',
        pathname: '/api/v1/me/profile',
        body: { preferredName: '😀'.repeat(40), expectedVersion: 1 },
      },
      token,
    );
    expect(valid.statusCode).toBe(200);
    const stale = await dispatch(
      {
        method: 'PATCH',
        pathname: '/api/v1/me/profile',
        body: { preferredName: 'Other name', expectedVersion: 1 },
      },
      token,
    );
    expect(stale.statusCode).toBe(409);
  });

  it('serializes simultaneous saves and commits the profile audit atomically without storing the value', async () => {
    const user = await seedUser(0);
    const token = await login(user);
    const changes = await Promise.all([
      dispatch(
        {
          method: 'PATCH',
          pathname: '/api/v1/me/profile',
          body: { preferredName: 'Choice One', expectedVersion: 1 },
        },
        token,
      ),
      dispatch(
        {
          method: 'PATCH',
          pathname: '/api/v1/me/profile',
          body: { preferredName: 'Choice Two', expectedVersion: 1 },
        },
        token,
      ),
    ]);
    expect(changes.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    const profileAfterConcurrent = await profile(token);
    const chosenName = (profileAfterConcurrent.body as { preferredName: string }).preferredName;
    const audit = await database.query<{
      action: string;
      actor_id: string;
      metadata: Record<string, unknown>;
    }>(
      "SELECT action,actor_id,metadata FROM audit_events WHERE action='employee.profile_update' AND target_id=$1",
      [user.employeeId],
    );
    expect(audit.rows).toEqual([
      {
        action: 'employee.profile_update',
        actor_id: user.employeeId,
        metadata: { fields: ['preferredName'] },
      },
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain(chosenName);

    await database.query('CREATE TABLE profile_audit_faults(employee_id uuid PRIMARY KEY)');
    await database.query('INSERT INTO profile_audit_faults(employee_id) VALUES($1)', [
      user.employeeId,
    ]);
    await database.query(`CREATE FUNCTION fail_profile_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.action='employee.profile_update' AND EXISTS(SELECT 1 FROM profile_audit_faults WHERE employee_id::text=NEW.target_id) THEN
        RAISE EXCEPTION 'Injected profile audit failure';
      END IF;
      RETURN NEW;
    END $$`);
    await database.query(
      'CREATE TRIGGER profile_audit_fault BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION fail_profile_audit()',
    );
    const failed = await dispatch(
      {
        method: 'PATCH',
        pathname: '/api/v1/me/profile',
        body: { preferredName: 'Uncommitted Name', expectedVersion: 2 },
      },
      token,
    );
    expect(failed.statusCode).toBe(500);
    const unchanged = await profile(token);
    expect(unchanged.body).toMatchObject({ preferredName: chosenName, version: 2 });
    const auditCount = await database.query<{ count: number }>(
      "SELECT count(*)::integer count FROM audit_events WHERE action='employee.profile_update' AND target_id=$1",
      [user.employeeId],
    );
    expect(auditCount.rows[0]?.count).toBe(1);
  });
});
