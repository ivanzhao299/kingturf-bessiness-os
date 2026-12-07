import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate } from '@kingturf/database';
import {
  PostgresAuthorizationRepository,
  PostgresEmployeeRepository,
  PostgresOrganizationRepository,
  PostgresSecurityStore,
} from '../src/repositories.js';
import { lockAdminReadiness } from '../src/admin-readiness.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('DATABASE_URL is required; A2 real PostgreSQL tests may not be skipped');
const required = <T>(value: T | undefined, label: string): T => {
  if (value === undefined) throw new Error(`Missing test fixture value: ${label}`);
  return value;
};

describe('A2 administrator readiness and employment session revocation (PostgreSQL)', () => {
  const schema = `api_admin_readiness_${randomUUID().replaceAll('-', '')}`;
  let admin: Database;
  let db: Database;
  const companyId = randomUUID();
  const firstOrgId = randomUUID();
  const secondOrgId = randomUUID();
  const employeeIds = [randomUUID(), randomUUID(), randomUUID()];
  const roleIds = [randomUUID(), randomUUID()];
  const identityIds = [randomUUID(), randomUUID()];
  const employeeRepo = () => new PostgresEmployeeRepository(db);
  const authorizationRepo = () => new PostgresAuthorizationRepository(db);
  const organizationRepo = () => new PostgresOrganizationRepository(db);
  const securityStore = () => new PostgresSecurityStore(db);
  const actor = { employeeId: required(employeeIds[0], 'admin 1'), companyId: companyId };
  const secondAdminActor = {
    employeeId: required(employeeIds[1], 'admin 2'),
    companyId: companyId,
  };
  const sessionTokens = ['a'.repeat(64), 'b'.repeat(64)];
  const recoverySessionToken = 'c'.repeat(64);

  beforeAll(async () => {
    admin = new Database(connectionString);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const scoped = new URL(connectionString);
    scoped.searchParams.set('options', `-csearch_path=${schema}`);
    db = new Database(scoped.toString());
    await migrate(db);
    await db.query(
      "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'ROOT','Root','COMPANY')",
      [companyId],
    );
    await db.query(
      "INSERT INTO organizations(id,owner_organization_id,code,name,organization_type) VALUES($1,$3,'DEPT-A','Dept A','DEPARTMENT'),($2,$3,'DEPT-B','Dept B','DEPARTMENT')",
      [firstOrgId, secondOrgId, companyId],
    );
    await db.query(
      "INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$4,$5,'A-1','Admin One','a1@example.test'),($2,$4,$6,'A-2','Admin Two','a2@example.test'),($3,$4,$5,'E-3','Employee Three','e3@example.test')",
      [employeeIds[0], employeeIds[1], employeeIds[2], companyId, firstOrgId, secondOrgId],
    );
    await db.query(
      'INSERT INTO organization_memberships(organization_id,employee_id) VALUES($1,$2),($1,$3)',
      [companyId, employeeIds[0], employeeIds[1]],
    );
    await db.query(
      "INSERT INTO roles(id,organization_id,code,name) VALUES($1,$2,'SYSTEM_ADMIN','System administrator')",
      [roleIds[0], companyId],
    );
    await db.query(
      'INSERT INTO employee_role_assignments(employee_id,role_id) VALUES($1,$3),($2,$3)',
      [employeeIds[0], employeeIds[1], roleIds[0]],
    );
    const capabilities = [
      'identity:read',
      'identity:manage',
      'authorization:read',
      'authorization:manage',
      'role:read',
      'role:manage',
      'role-assignment:read',
      'role-assignment:manage',
      'data-scope:read',
      'data-scope:manage',
      'permission:read',
      'employee:update',
    ];
    for (const capability of capabilities) {
      const permission = randomUUID();
      await db.query(
        'INSERT INTO permissions(id,capability,description) VALUES($1,$2,$2) ON CONFLICT(capability) DO NOTHING',
        [permission, capability],
      );
      await db.query(
        "INSERT INTO role_permission_grants(role_id,permission_id,data_scopes) SELECT $1,p.id,ARRAY['COMPANY']::data_scope[] FROM permissions p WHERE p.capability=$2 ON CONFLICT(role_id,permission_id) DO UPDATE SET data_scopes=EXCLUDED.data_scopes",
        [roleIds[0], capability],
      );
    }
    await db.query(
      "INSERT INTO identities(id,employee_id,login_name) VALUES($1,$3,'admin-a1'),($2,$4,'admin-a2')",
      [identityIds[0], identityIds[1], employeeIds[0], employeeIds[1]],
    );
    await db.query(
      "INSERT INTO password_credentials(identity_id,algorithm,password_hash) VALUES($1,'scrypt','fixture-hash'),($2,'scrypt','fixture-hash')",
      identityIds,
    );
    await db.query(
      "INSERT INTO sessions(identity_id,organization_id,token_hash,expires_at) VALUES($1,$3,$4,now()+interval '1 day'),($2,$3,$5,now()+interval '1 day')",
      [identityIds[0], identityIds[1], companyId, sessionTokens[0], sessionTokens[1]],
    );
  }, 60_000);

  afterAll(async () => {
    await db.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.close();
  });

  it('protects administrator readiness when editing and revoking reviewed grants', async () => {
    const roleId = required(roleIds[0], 'system admin role');
    const settings = { scopes: ['COMPANY'] as const, fields: null };
    const permission = await db.query<{ id: string }>(
      "SELECT id FROM permissions WHERE capability='identity:manage'",
    );
    const permissionId = required(permission.rows[0], 'identity manage permission').id;
    const editCorrelation = randomUUID();
    const revokeCorrelation = randomUUID();
    const repo = authorizationRepo();
    await expect(
      repo.editRoleGrant(
        roleId,
        { permissionId, scopes: ['SELF'], fields: null },
        settings,
        actor,
        editCorrelation,
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    // The production readiness policy allows the legacy fallback when the preferred grant is absent.
    const fallback = required(
      (
        await db.query<{ id: string }>(
          "SELECT id FROM permissions WHERE capability='authorization:manage'",
        )
      ).rows[0],
      'legacy authorization capability',
    ).id;
    await db.query('DELETE FROM role_permission_grants WHERE role_id=$1 AND permission_id=$2', [
      roleId,
      fallback,
    ]);
    try {
      await expect(
        repo.revoke(roleId, permissionId, actor, revokeCorrelation, settings),
      ).rejects.toMatchObject({ code: 'conflict' });
    } finally {
      await db.query(
        "INSERT INTO role_permission_grants (role_id,permission_id,data_scopes) VALUES($1,$2,ARRAY['COMPANY']::data_scope[]),($1,$3,ARRAY['COMPANY']::data_scope[]) ON CONFLICT DO NOTHING",
        [roleId, fallback, permissionId],
      );
    }
    const grants = await repo.listGrants(companyId, { limit: 100, roleId });
    expect(grants.items.find((grant) => grant.permissionId === permissionId)).toMatchObject(
      settings,
    );
    const events = await db.query('SELECT 1 FROM audit_events WHERE correlation_id IN ($1,$2)', [
      editCorrelation,
      revokeCorrelation,
    ]);
    expect(events.rowCount).toBe(0);
  });

  it('refuses to deactivate the last ready administrator atomically', async () => {
    await db.query('DELETE FROM employee_role_assignments WHERE employee_id=$1', [employeeIds[1]]);
    await expect(
      employeeRepo().update(
        required(employeeIds[0], 'admin 1'),
        companyId,
        { active: false },
        1,
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    const status = await db.query<{ active: boolean }>('SELECT active FROM employees WHERE id=$1', [
      employeeIds[0],
    ]);
    const session = await db.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM sessions WHERE token_hash=$1',
      [sessionTokens[0]],
    );
    expect(status.rows[0]?.active).toBe(true);
    expect(session.rows[0]?.revoked_at).toBeNull();
  });

  it('revokes every employee session on stop and resume while preserving identity state', async () => {
    await db.query(
      'INSERT INTO employee_role_assignments(employee_id,role_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
      [employeeIds[1], roleIds[0]],
    );
    const stop = await employeeRepo().update(
      required(employeeIds[0], 'admin 1'),
      companyId,
      { active: false },
      1,
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(stop.active).toBe(false);
    let rows = await db.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM sessions WHERE token_hash=$1',
      [sessionTokens[0]],
    );
    expect(rows.rows[0]?.revoked_at).not.toBeNull();
    await db.query('UPDATE identities SET active=true WHERE id=$1', [identityIds[0]]);
    const currentEmployee = await db.query<{ version: number }>(
      'SELECT version FROM employees WHERE id=$1',
      [employeeIds[0]],
    );
    const resume = await employeeRepo().update(
      required(employeeIds[0], 'admin 1'),
      companyId,
      { active: true },
      required(currentEmployee.rows[0], 'employee version').version,
      secondAdminActor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(resume.active).toBe(true);
    const identity = await db.query<{ active: boolean }>(
      'SELECT active FROM identities WHERE id=$1',
      [identityIds[0]],
    );
    rows = await db.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM sessions WHERE token_hash=$1',
      [sessionTokens[0]],
    );
    expect(identity.rows[0]?.active).toBe(true);
    expect(rows.rows[0]?.revoked_at).not.toBeNull();
  });

  it('revokes department sessions on stop and resume without changing identity active bits', async () => {
    await db.query('UPDATE employees SET active=true,version=1 WHERE id=$1', [employeeIds[1]]);
    const current = await db.query<{ version: number; active: boolean }>(
      'SELECT version,active FROM organizations WHERE id=$1',
      [secondOrgId],
    );
    await organizationRepo().update(
      secondOrgId,
      companyId,
      { active: false },
      required(current.rows[0], 'department version').version,
      actor,
      randomUUID(),
    );
    let rows = await db.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM sessions WHERE token_hash=$1',
      [sessionTokens[1]],
    );
    expect(rows.rows[0]?.revoked_at).not.toBeNull();
    await db.query('UPDATE sessions SET revoked_at=NULL WHERE token_hash=$1', [sessionTokens[1]]);
    await organizationRepo().update(
      secondOrgId,
      companyId,
      { active: true },
      required(current.rows[0], 'department version').version + 1,
      actor,
      randomUUID(),
    );
    rows = await db.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM sessions WHERE token_hash=$1',
      [sessionTokens[1]],
    );
    const identity = await db.query<{ active: boolean }>(
      'SELECT active FROM identities WHERE id=$1',
      [identityIds[1]],
    );
    expect(rows.rows[0]?.revoked_at).not.toBeNull();
    expect(identity.rows[0]?.active).toBe(true);
  });

  it('serializes concurrent stop requests so two administrators cannot both remove the final ready admin', async () => {
    const versions = await db.query<{ id: string; version: number }>(
      'SELECT id,version FROM employees WHERE id=ANY($1::uuid[]) ORDER BY id',
      [employeeIds.slice(0, 2)],
    );
    const byId = new Map(versions.rows.map((row) => [row.id, row.version]));
    const attempts = await Promise.allSettled([
      employeeRepo().update(
        required(employeeIds[0], 'admin 1'),
        companyId,
        { active: false },
        required(byId.get(required(employeeIds[0], 'admin 1')), 'admin 1 version'),
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
      employeeRepo().update(
        required(employeeIds[1], 'admin 2'),
        companyId,
        { active: false },
        required(byId.get(required(employeeIds[1], 'admin 2')), 'admin 2 version'),
        secondAdminActor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ]);
    expect(attempts.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const employees = await db.query<{ id: string; active: boolean; version: number }>(
      'SELECT id,active,version FROM employees WHERE id=ANY($1::uuid[]) ORDER BY id',
      [employeeIds.slice(0, 2)],
    );
    const disabled = required(
      employees.rows.find((row) => !row.active),
      'disabled administrator',
    );
    const reactivationActor = disabled.id === employeeIds[0] ? secondAdminActor : actor;
    await employeeRepo().update(
      disabled.id,
      companyId,
      { active: true },
      disabled.version,
      reactivationActor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
  });

  it('uses preferred capability, broad scope, and field allowlists when counting a ready administrator', async () => {
    const manage = await db.query<{ id: string }>(
      "SELECT id FROM permissions WHERE capability='identity:manage'",
    );
    await db.query(
      "UPDATE role_permission_grants SET data_scopes=ARRAY['SELF']::data_scope[],field_allowlist=ARRAY['active','revokeSessions'] WHERE role_id=$1 AND permission_id=$2",
      [roleIds[0], manage.rows[0]?.id],
    );
    let snapshot = await db.transaction((tx) => lockAdminReadiness(tx, companyId));
    expect([...snapshot.values()].some((row) => row.ready)).toBe(false);
    await expect(
      authorizationRepo().unassign(
        required(employeeIds[0], 'admin 1'),
        required(roleIds[0], 'system admin role'),
        actor,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    const ordinary = await db.query<{ version: number }>(
      'SELECT version FROM employees WHERE id=$1',
      [employeeIds[2]],
    );
    await expect(
      employeeRepo().update(
        required(employeeIds[2], 'employee 3'),
        companyId,
        { displayName: 'Updated non-admin' },
        required(ordinary.rows[0], 'employee version').version,
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).resolves.toMatchObject({ displayName: 'Updated non-admin' });

    await db.query(
      "UPDATE role_permission_grants SET data_scopes=ARRAY['COMPANY']::data_scope[],field_allowlist=ARRAY['active'] WHERE role_id=$1 AND permission_id=$2",
      [roleIds[0], manage.rows[0]?.id],
    );
    snapshot = await db.transaction((tx) => lockAdminReadiness(tx, companyId));
    expect([...snapshot.values()].some((row) => row.ready)).toBe(false);

    await expect(
      authorizationRepo().grant(
        {
          roleId: required(roleIds[0], 'system admin role'),
          permissionId: required(manage.rows[0]?.id, 'identity manage permission'),
          scopes: ['SELF'],
          fields: ['active', 'revokeSessions'],
        },
        actor,
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    const unchanged = await db.query<{ scopes: string[]; fields: string[] | null }>(
      'SELECT data_scopes::text[] scopes,field_allowlist fields FROM role_permission_grants WHERE role_id=$1 AND permission_id=$2',
      [roleIds[0], manage.rows[0]?.id],
    );
    expect(unchanged.rows[0]).toMatchObject({ scopes: ['COMPANY'], fields: ['active'] });

    await db.query(
      "UPDATE role_permission_grants SET data_scopes=ARRAY['COMPANY']::data_scope[],field_allowlist=NULL WHERE role_id=$1 AND permission_id=$2",
      [roleIds[0], manage.rows[0]?.id],
    );
    snapshot = await db.transaction((tx) => lockAdminReadiness(tx, companyId));
    expect([...snapshot.values()].some((row) => row.ready)).toBe(true);
  });

  it('rejects an authenticated write queued behind the tenant lock after its capability changes', async () => {
    const token = 'd'.repeat(64);
    await db.query(
      "INSERT INTO sessions(identity_id,organization_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
      [identityIds[0], companyId, token],
    );
    const now = new Date();
    const resolved = await securityStore().resolveSession(
      token,
      now,
      new Date(now.getTime() - 60 * 60 * 1000),
    );
    expect(resolved).not.toBeNull();
    if (!resolved) throw new Error('Unable to resolve synthetic admin session');
    const permission = await db.query<{ id: string }>(
      "SELECT id FROM permissions WHERE capability='employee:update'",
    );
    const version = await db.query<{ version: number; display_name: string }>(
      'SELECT version,display_name FROM employees WHERE id=$1',
      [employeeIds[2]],
    );

    let releaseLock: (() => void) | undefined;
    let lockAcquired: (() => void) | undefined;
    const lockReady = new Promise<void>((resolve) => (lockAcquired = resolve));
    const lockRelease = new Promise<void>((resolve) => (releaseLock = resolve));
    const mutator = db.transaction(async (tx) => {
      await tx.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('admin-readiness:' || $1::text, 0))",
        [companyId],
      );
      lockAcquired?.();
      await lockRelease;
      await tx.query(
        "UPDATE role_permission_grants SET data_scopes=ARRAY['SELF']::data_scope[] WHERE role_id=$1 AND permission_id=$2",
        [roleIds[0], permission.rows[0]?.id],
      );
    });
    await lockReady;

    const queuedWrite = employeeRepo().update(
      required(employeeIds[2], 'employee 3'),
      companyId,
      { displayName: 'Must not write with stale capability' },
      required(version.rows[0], 'employee version').version,
      resolved.actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const waiting = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM pg_locks WHERE locktype='advisory' AND NOT granted",
      );
      if ((waiting.rows[0]?.count ?? 0) > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const waiting = await db.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_locks WHERE locktype='advisory' AND NOT granted",
    );
    expect(waiting.rows[0]?.count).toBeGreaterThan(0);
    releaseLock?.();
    await mutator;
    await expect(queuedWrite).rejects.toMatchObject({ code: 'forbidden' });
    const unchanged = await db.query<{ display_name: string }>(
      'SELECT display_name FROM employees WHERE id=$1',
      [employeeIds[2]],
    );
    expect(unchanged.rows[0]?.display_name).toBe(version.rows[0]?.display_name);
    await db.query(
      "UPDATE role_permission_grants SET data_scopes=ARRAY['COMPANY']::data_scope[] WHERE role_id=$1 AND permission_id=$2",
      [roleIds[0], permission.rows[0]?.id],
    );
  });

  it.each([
    { reason: 'crosses its idle deadline', tokenPrefix: 'g', requirePasswordChange: false },
    { reason: 'requires a password change', tokenPrefix: '9', requirePasswordChange: true },
  ])(
    'rejects a queued write when the actor session $reason under the tenant lock',
    async ({ tokenPrefix, requirePasswordChange }) => {
      const token = tokenPrefix.repeat(64);
      await db.query(
        "INSERT INTO sessions(identity_id,organization_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
        [identityIds[0], companyId, token],
      );
      const now = new Date();
      const idleMs = requirePasswordChange ? 3_600_000 : 1000;
      const resolved = await securityStore().resolveSession(
        token,
        now,
        new Date(now.getTime() - idleMs),
      );
      expect(resolved).not.toBeNull();
      if (!resolved) throw new Error('Unable to resolve synthetic admin session');
      const employee = await db.query<{ version: number; display_name: string }>(
        'SELECT version,display_name FROM employees WHERE id=$1',
        [employeeIds[2]],
      );
      let releaseLock: (() => void) | undefined;
      let lockAcquired: (() => void) | undefined;
      const lockReady = new Promise<void>((resolve) => (lockAcquired = resolve));
      const lockRelease = new Promise<void>((resolve) => (releaseLock = resolve));
      const correlationId = randomUUID();
      const mutator = db.transaction(async (tx) => {
        await tx.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('admin-readiness:' || $1::text, 0))",
          [companyId],
        );
        lockAcquired?.();
        await lockRelease;
        if (requirePasswordChange)
          await tx.query(
            'UPDATE password_credentials SET must_change_password=true WHERE identity_id=$1',
            [identityIds[0]],
          );
      });
      await lockReady;
      const queuedWrite = employeeRepo().update(
        required(employeeIds[2], 'employee 3'),
        companyId,
        { displayName: 'Must not write with stale session state' },
        required(employee.rows[0], 'employee version').version,
        resolved.actor,
        ['COMPANY'],
        [],
        correlationId,
      );
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const waiting = await db.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM pg_locks WHERE locktype='advisory' AND NOT granted",
        );
        if ((waiting.rows[0]?.count ?? 0) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const waiting = await db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM pg_locks WHERE locktype='advisory' AND NOT granted",
      );
      try {
        expect(waiting.rows[0]?.count).toBeGreaterThan(0);
        if (!requirePasswordChange) await new Promise((resolve) => setTimeout(resolve, 1_100));
      } finally {
        releaseLock?.();
        await mutator;
      }
      try {
        await expect(queuedWrite).rejects.toMatchObject({ code: 'forbidden' });
      } finally {
        if (requirePasswordChange)
          await db.query(
            'UPDATE password_credentials SET must_change_password=false WHERE identity_id=$1',
            [identityIds[0]],
          );
      }
      const unchanged = await db.query<{ display_name: string }>(
        'SELECT display_name FROM employees WHERE id=$1',
        [employeeIds[2]],
      );
      const audit = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM audit_events WHERE correlation_id=$1',
        [correlationId],
      );
      expect(unchanged.rows[0]?.display_name).toBe(employee.rows[0]?.display_name);
      expect(audit.rows[0]?.count).toBe(0);
    },
  );

  it('revokes legacy sessions on identity enable and records the exact count', async () => {
    const firstToken = 'e'.repeat(64);
    const legacyToken = 'f'.repeat(64);
    await db.query(
      "INSERT INTO sessions(identity_id,organization_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
      [identityIds[0], companyId, firstToken],
    );
    const identity = await db.query<{ version: number }>(
      'SELECT version FROM identities WHERE id=$1',
      [identityIds[0]],
    );
    await authorizationRepo().setIdentityActive(
      required(identityIds[0], 'identity 1'),
      false,
      true,
      actor,
      randomUUID(),
      required(identity.rows[0], 'identity version').version,
    );
    await db.query(
      "INSERT INTO sessions(identity_id,organization_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
      [identityIds[0], companyId, legacyToken],
    );
    const afterDisable = await db.query<{ version: number }>(
      'SELECT version FROM identities WHERE id=$1',
      [identityIds[0]],
    );
    await authorizationRepo().setIdentityActive(
      required(identityIds[0], 'identity 1'),
      true,
      false,
      secondAdminActor,
      randomUUID(),
      required(afterDisable.rows[0], 'identity version').version,
    );
    const sessions = await db.query<{ token_hash: string; revoked_at: Date | null }>(
      'SELECT token_hash,revoked_at FROM sessions WHERE token_hash=ANY($1::text[]) ORDER BY token_hash',
      [[firstToken, legacyToken]],
    );
    expect(sessions.rows).toHaveLength(2);
    expect(sessions.rows.every((row) => row.revoked_at !== null)).toBe(true);
    const audit = await db.query<{ metadata: { active: boolean; sessionsRevoked: number } }>(
      "SELECT metadata FROM audit_events WHERE action='identity.enabled' AND target_id=$1 ORDER BY occurred_at DESC LIMIT 1",
      [identityIds[0]],
    );
    expect(audit.rows[0]?.metadata).toMatchObject({ active: true, sessionsRevoked: 1 });
    const status = await db.query<{ active: boolean }>(
      'SELECT active FROM identities WHERE id=$1',
      [identityIds[0]],
    );
    expect(status.rows[0]?.active).toBe(true);
  });

  it('blocks an ordinary reset of the last ready admin and allows the approved recovery and self-service password changes', async () => {
    const provision = (
      employeeId: string,
      login: string,
      operatorRecovery = false,
      identityVersion?: number,
    ) =>
      securityStore().provisionIdentity({
        employeeId,
        companyId,
        login,
        passwordHash: 'fixture-reset-hash',
        actorId: required(employeeIds[2], 'employee 3'),
        correlationId: randomUUID(),
        ...(operatorRecovery && identityVersion !== undefined
          ? {
              operatorRecovery: true,
              authorizationExpiresAt: new Date(Date.now() + 60_000),
              expectedIdentityId: identityIds[1],
              expectedIdentityVersion: identityVersion,
              auditMetadata: {
                operator_recovery: true,
                approval_reference: 'synthetic-approved-recovery',
                approver_id: randomUUID(),
                operator_id: randomUUID(),
                release_sha: 'a'.repeat(40),
              },
            }
          : {}),
      });
    await db.query(
      "INSERT INTO sessions(identity_id,organization_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
      [identityIds[1], companyId, recoverySessionToken],
    );
    await provision(required(employeeIds[0], 'admin 1'), 'admin-a1');
    await expect(provision(required(employeeIds[1], 'admin 2'), 'admin-a2')).rejects.toMatchObject({
      code: 'conflict',
    });
    const credentials = await db.query<{ must_change_password: boolean }>(
      'SELECT must_change_password FROM password_credentials WHERE identity_id=$1',
      [identityIds[1]],
    );
    const session = await db.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM sessions WHERE token_hash=$1',
      [recoverySessionToken],
    );
    expect(credentials.rows[0]?.must_change_password).toBe(false);
    expect(session.rows[0]?.revoked_at).toBeNull();

    const identity = await db.query<{ version: number }>(
      'SELECT version FROM identities WHERE id=$1',
      [identityIds[1]],
    );
    await provision(
      required(employeeIds[1], 'admin 2'),
      'admin-a2',
      true,
      required(identity.rows[0], 'identity version').version,
    );
    const recovered = await db.query<{ must_change_password: boolean }>(
      'SELECT must_change_password FROM password_credentials WHERE identity_id=$1',
      [identityIds[1]],
    );
    const recoveredSession = await db.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM sessions WHERE token_hash=$1',
      [recoverySessionToken],
    );
    expect(recovered.rows[0]?.must_change_password).toBe(true);
    expect(recoveredSession.rows[0]?.revoked_at).not.toBeNull();

    const employeeId = required(employeeIds[1], 'admin 2');
    const identityId = required(identityIds[1], 'identity 2');
    const security = securityStore();
    const signIn = (tokenHash: string, expectedPasswordHash: string) =>
      security.createSession({
        identityId,
        employeeId,
        expectedPasswordHash,
        correlationId: randomUUID(),
        organizationId: companyId,
        tokenHash,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    const change = (tokenHash: string, expectedPasswordHash: string, passwordHash: string) =>
      security.replacePasswordForEmployee({
        employeeId,
        companyId,
        expectedPasswordHash,
        passwordHash,
        tokenHash,
        correlationId: randomUUID(),
      });
    const recoveryToken = '6'.repeat(64);
    const normalToken = '7'.repeat(64);
    const newToken = '8'.repeat(64);
    const resolve = (tokenHash: string) => {
      const now = new Date();
      return security.resolveSession(tokenHash, now, new Date(now.getTime() - 1_800_000));
    };

    expect(await signIn(recoveryToken, 'fixture-reset-hash')).toBe(true);
    expect((await resolve(recoveryToken))?.credentialState).toBe('MUST_CHANGE');
    await change(recoveryToken, 'fixture-reset-hash', 'fixture-first-formal-hash');
    expect(await resolve(recoveryToken)).toBeNull();
    expect(await signIn(normalToken, 'fixture-first-formal-hash')).toBe(true);
    expect((await resolve(normalToken))?.credentialState).toBe('OK');
    await change(normalToken, 'fixture-first-formal-hash', 'fixture-second-formal-hash');
    expect(await resolve(normalToken)).toBeNull();
    expect(await signIn(newToken, 'fixture-second-formal-hash')).toBe(true);
    expect((await resolve(newToken))?.credentialState).toBe('OK');
  });

  it('keeps active sessions on same-state edits and still obeys explicit identity revocation', async () => {
    const employeeId = required(employeeIds[1], 'admin 2');
    const identityId = required(identityIds[1], 'identity 2');
    const token = '5'.repeat(64);
    await db.query(
      "INSERT INTO sessions(identity_id,organization_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
      [identityId, companyId, token],
    );
    const currentEmployee = required(
      (
        await db.query<{ organization_id: string; version: number }>(
          'SELECT organization_id,version FROM employees WHERE id=$1 AND active',
          [employeeId],
        )
      ).rows[0],
      'active employee',
    );
    await employeeRepo().update(
      employeeId,
      companyId,
      {
        displayName: 'Admin metadata edit',
        active: true,
        organizationId: currentEmployee.organization_id,
      },
      currentEmployee.version,
      secondAdminActor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    const currentOrg = required(
      (
        await db.query<{ parent_id: string | null; version: number }>(
          'SELECT parent_id,version FROM organizations WHERE id=$1 AND active',
          [currentEmployee.organization_id],
        )
      ).rows[0],
      'active employee organization',
    );
    await organizationRepo().update(
      currentEmployee.organization_id,
      companyId,
      { name: 'Renamed department', active: true, parentId: currentOrg.parent_id },
      currentOrg.version,
      secondAdminActor,
      randomUUID(),
    );
    const identity = required(
      (
        await db.query<{ version: number }>(
          'SELECT version FROM identities WHERE id=$1 AND active',
          [identityId],
        )
      ).rows[0],
      'active identity',
    );
    await authorizationRepo().setIdentityActive(
      identityId,
      true,
      false,
      secondAdminActor,
      randomUUID(),
      identity.version,
    );
    const readSession = async () =>
      (
        await db.query<{ revoked_at: Date | null }>(
          'SELECT revoked_at FROM sessions WHERE token_hash=$1',
          [token],
        )
      ).rows[0];
    expect(await readSession()).toMatchObject({ revoked_at: null });
    await authorizationRepo().setIdentityActive(
      identityId,
      true,
      true,
      secondAdminActor,
      randomUUID(),
      identity.version + 1,
    );
    expect((await readSession())?.revoked_at).toBeInstanceOf(Date);
  });
});
