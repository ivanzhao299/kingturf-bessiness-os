import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertTestDatabaseTarget, Database, migrate } from '@kingturf/database';
import { SoleAdministratorRecoveryService } from '../src/operator-recovery.ts';
import { PostgresSecurityStore } from '../src/repositories.js';
import { hashSessionToken, PasswordHasher } from '../src/security.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('DATABASE_URL is required; authentication HTTP tests may not be skipped');
assertTestDatabaseTarget(connectionString, process.env.NODE_ENV);
const options = {
  saltBytes: 16,
  keyLength: 32,
  cost: 16384,
  blockSize: 8,
  parallelization: 1,
} as const;
const oldPassword = 'test-only original password';
const newPassword = 'test-only replacement password';
type User = { employeeId: string; identityId: string; companyId: string; login: string };
type RunningServer = { process: ChildProcess; origin: string; applicationName: string };

function credentialAttemptKey(secretValue: string, purpose: string, value: string): string {
  return createHmac('sha256', secretValue)
    .update(`kingturf:credential-change:${purpose}:`, 'utf8')
    .update(value, 'utf8')
    .digest('hex');
}

async function availablePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  if (!address || typeof address === 'string') throw new Error('Test port unavailable');
  await new Promise<void>((resolve, reject) => {
    socket.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  return address.port;
}

describe('real HTTP password security across two API instances and PostgreSQL', () => {
  const schema = `auth_http_${randomUUID().replaceAll('-', '')}`;
  const secret = randomBytes(32).toString('hex');
  const sensitiveValues = [secret, oldPassword, newPassword];
  const servers: RunningServer[] = [];
  const serverLogs: string[] = [];
  const cleanup: (() => Promise<unknown>)[] = [];
  let admin: Database;
  let database: Database;
  let store: PostgresSecurityStore;
  let initialHash: string;

  async function seed(adminRole = false, tenant?: string): Promise<User> {
    const companyId = tenant ?? randomUUID();
    if (!tenant)
      await database.query(
        "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,$2,'HTTP test company','COMPANY')",
        [companyId, randomUUID()],
      );
    const organizationId = randomUUID();
    await database.query(
      "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES($1,$2,$2,$3,'HTTP test team','TEAM')",
      [organizationId, companyId, randomUUID()],
    );
    const employeeId = randomUUID();
    await database.query(
      'INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,$4,$4,$5)',
      [employeeId, companyId, organizationId, randomUUID(), `${employeeId}@example.test`],
    );
    const identityId = randomUUID();
    const login = `http-${randomUUID()}`;
    await database.query('INSERT INTO identities(id,employee_id,login_name) VALUES($1,$2,$3)', [
      identityId,
      employeeId,
      login,
    ]);
    await database.query(
      "INSERT INTO password_credentials(identity_id,algorithm,password_hash) VALUES($1,'scrypt',$2)",
      [identityId, initialHash],
    );
    await database.query(
      'INSERT INTO organization_memberships(organization_id,employee_id) VALUES($1,$2)',
      [companyId, employeeId],
    );
    const roleId = randomUUID();
    await database.query(
      "INSERT INTO roles(id,organization_id,code,name) VALUES($1,$2,$3,'HTTP test role')",
      [roleId, companyId, randomUUID()],
    );
    await database.query(
      'INSERT INTO employee_role_assignments(employee_id,role_id) VALUES($1,$2)',
      [employeeId, roleId],
    );
    await database.query(
      "INSERT INTO role_permission_grants(role_id,permission_id,data_scopes) SELECT $1,id,ARRAY['SELF']::data_scope[] FROM permissions WHERE capability='employee:read'",
      [roleId],
    );
    if (adminRole)
      await database.query(
        "INSERT INTO role_permission_grants(role_id,permission_id,data_scopes) SELECT $1,id,ARRAY['COMPANY']::data_scope[] FROM permissions WHERE capability='authorization:manage'",
        [roleId],
      );
    return { employeeId, identityId, companyId, login };
  }

  async function request(
    server: number,
    path: string,
    token = '',
    method = 'GET',
    body?: unknown,
    correlationId = randomUUID(),
  ): Promise<Response> {
    return fetch(`${servers[server]?.origin ?? ''}/api/v1${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-correlation-id': correlationId,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });
  }
  async function login(user: User, password = oldPassword, server = 0): Promise<string> {
    const response = await request(server, '/auth/token-login', '', 'POST', {
      login: user.login,
      password,
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as { token: string };
    expect(typeof result.token).toBe('string');
    sensitiveValues.push(result.token, hashSessionToken(result.token, secret));
    return result.token;
  }
  const change = (
    token: string,
    password = newPassword,
    currentPassword = oldPassword,
    server = 0,
    correlationId = randomUUID(),
  ) =>
    request(server, '/auth/credential', token, 'PUT', { currentPassword, password }, correlationId);
  async function auditCount(action: string, targetId: string): Promise<number> {
    const rows = await database.query<{ count: string }>(
      "SELECT count(*) FROM audit_events WHERE action=$1 AND target_id=$2 AND outcome='SUCCESS'",
      [action, targetId],
    );
    return Number(rows.rows[0]?.count);
  }
  async function fault(action: string, targetId: string, work: () => Promise<void>): Promise<void> {
    await database.query('INSERT INTO auth_test_faults(action,target_id) VALUES($1,$2)', [
      action,
      targetId,
    ]);
    try {
      await work();
    } finally {
      await database.query('DELETE FROM auth_test_faults WHERE action=$1 AND target_id=$2', [
        action,
        targetId,
      ]);
    }
  }
  async function pendingLocks(
    count: number,
    queryPrefix = 'SELECT id FROM employees%',
  ): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt++) {
      const rows = await admin.query<{ count: string }>(
        "SELECT count(*) FROM pg_stat_activity WHERE application_name=ANY($1::text[]) AND wait_event_type='Lock' AND query LIKE $2",
        [servers.map((server) => server.applicationName), queryPrefix],
      );
      if (Number(rows.rows[0]?.count) >= count) return;
      await delay(10);
    }
    throw new Error('Expected authentication lock barrier was not reached');
  }
  async function lockedEmployee(
    user: User,
    work: (unlock: () => void) => Promise<void>,
  ): Promise<void> {
    let release!: () => void;
    let acquired!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const holding = database.transaction(async (tx) => {
      await tx.query('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE', [user.employeeId]);
      acquired();
      await released;
    });
    await ready;
    try {
      await work(release);
    } finally {
      release();
      await holding;
    }
  }

  beforeAll(async () => {
    admin = new Database(connectionString);
    cleanup.push(() => admin.close());
    await admin.query(`CREATE SCHEMA ${schema}`);
    cleanup.push(() => admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`));
    const scoped = new URL(connectionString);
    scoped.searchParams.set('options', `-csearch_path=${schema}`);
    database = new Database(scoped.toString());
    cleanup.push(() => database.close());
    store = new PostgresSecurityStore(database);
    await migrate(database);
    initialHash = await new PasswordHasher(options).hash(oldPassword);
    sensitiveValues.push(initialHash);
    // Fault injection lives exclusively in the random test schema, never in migrations.
    await database.query(`CREATE TABLE auth_test_faults(action text,target_id uuid,PRIMARY KEY(action,target_id));
      CREATE FUNCTION fail_auth_test_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF EXISTS(SELECT 1 FROM auth_test_faults WHERE action=NEW.action AND target_id=NEW.target_id) THEN RAISE EXCEPTION 'Injected audit failure'; END IF;
        RETURN NEW; END $$;
      CREATE TRIGGER auth_test_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION fail_auth_test_audit();
      CREATE FUNCTION fail_auth_test_revocation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.revoked_at IS NOT NULL AND EXISTS(SELECT 1 FROM auth_test_faults WHERE action='session.revoke' AND target_id=NEW.identity_id) THEN RAISE EXCEPTION 'Injected revocation failure'; END IF;
        RETURN NEW; END $$;
      CREATE TRIGGER auth_test_revocation BEFORE UPDATE ON sessions FOR EACH ROW EXECUTE FUNCTION fail_auth_test_revocation();`);
    for (let index = 0; index < 2; index++) {
      const port = await availablePort();
      const applicationName = `${schema}_${String(index)}`;
      const target = new URL(scoped);
      target.searchParams.set('application_name', applicationName);
      const child = spawn(
        process.execPath,
        ['--experimental-transform-types', 'apps/api/src/server.ts'],
        {
          cwd: fileURLToPath(new URL('../../../', import.meta.url)),
          env: {
            ...process.env,
            NODE_ENV: 'test',
            DATABASE_URL: target.toString(),
            SESSION_SECRET: secret,
            SESSION_TTL_SECONDS: '3600',
            API_HOST: '127.0.0.1',
            API_PORT: String(port),
            PASSWORD_SALT_BYTES: '16',
            PASSWORD_KEY_LENGTH: '32',
            PASSWORD_SCRYPT_COST: '16384',
            PASSWORD_SCRYPT_BLOCK_SIZE: '8',
            PASSWORD_SCRYPT_PARALLELIZATION: '1',
            ATTACHMENT_STORAGE_ADAPTER: 'local',
            ATTACHMENT_LOCAL_DIRECTORY: `/tmp/${schema}`,
            WEBSITE_LEAD_INGEST_SECRET: '',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      child.stdout.on('data', (chunk: Buffer) => serverLogs.push(chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => serverLogs.push(chunk.toString()));
      const origin = `http://127.0.0.1:${String(port)}`;
      servers.push({ process: child, origin, applicationName });
      let ready = false;
      for (let attempt = 0; attempt < 300; attempt++) {
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error('Isolated API process exited before readiness');
        try {
          ready = (await fetch(`${origin}/ready`, { signal: AbortSignal.timeout(500) })).ok;
        } catch {
          /* startup retry */
        }
        if (ready) break;
        await delay(20);
      }
      if (!ready) throw new Error('Isolated API did not become ready');
    }
  }, 30_000);

  afterAll(async () => {
    for (const server of servers) {
      if (server.process.exitCode === null && server.process.signalCode === null) {
        await new Promise<void>((resolve, reject) => {
          const force = setTimeout(() => {
            server.process.kill('SIGKILL');
          }, 3000);
          const deadline = setTimeout(() => {
            reject(new Error('Isolated API cleanup deadline exceeded'));
          }, 6000);
          server.process.once('exit', () => {
            clearTimeout(force);
            clearTimeout(deadline);
            resolve();
          });
          server.process.kill('SIGTERM');
        });
      }
    }
    for (const work of cleanup.reverse()) await work();
  });

  it('changes the password, atomically audits and rejects every old device through real HTTP on both instances', async () => {
    const user = await seed();
    const current = await login(user);
    const otherDevice = await login(user, oldPassword, 1);
    const unrelated = await seed();
    const unrelatedToken = await login(unrelated);
    expect((await request(0, '/auth/session', current)).status).toBe(200);
    const minimumLengthPassword = 'R8!uC5#k🪴晨海丘冰木风';
    expect((await change(current, minimumLengthPassword)).status).toBe(204);
    for (const token of [current, otherDevice])
      for (const server of [0, 1])
        expect((await request(server, '/auth/session', token)).status).toBe(401);
    expect(
      (
        await request(0, '/auth/token-login', '', 'POST', {
          login: user.login,
          password: oldPassword,
        })
      ).status,
    ).toBe(401);
    const fresh = await login(user, minimumLengthPassword, 1);
    expect((await request(0, '/auth/session', fresh)).status).toBe(200);
    expect((await request(1, '/auth/session', unrelatedToken)).status).toBe(200);
    expect(await auditCount('auth.password_change', user.employeeId)).toBe(1);
    const rows = await database.query<{ count: string }>(
      'SELECT count(*) FROM sessions WHERE identity_id=$1 AND revoked_at IS NULL',
      [user.identityId],
    );
    expect(Number(rows.rows[0]?.count)).toBe(1);
  });

  it('rejects a wrong current password and leaves credentials, original session and audit unchanged', async () => {
    const user = await seed();
    const token = await login(user);
    expect((await change(token, newPassword, 'wrong current password')).status).toBe(403);
    expect((await request(1, '/auth/session', token)).status).toBe(200);
    await login(user);
    expect(await auditCount('auth.password_change', user.employeeId)).toBe(0);
  });

  it('reserves five current-password checks per session, returns Retry-After and records a separate non-secret audit', async () => {
    const user = await seed();
    const token = await login(user);
    const rateCorrelation = randomUUID();
    for (let attempt = 0; attempt < 5; attempt++)
      expect(
        (
          await request(0, '/auth/credential', token, 'PUT', {
            currentPassword: 'incorrect current password',
            password: newPassword,
          })
        ).status,
      ).toBe(403);
    const limited = await request(
      1,
      '/auth/credential',
      token,
      'PUT',
      { currentPassword: 'incorrect current password', password: newPassword },
      rateCorrelation,
    );
    expect(limited.status).toBe(429);
    const retryAfter = Number(limited.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(900);
    expect(await limited.json()).toMatchObject({
      error: { code: 'rate_limited', correlationId: rateCorrelation },
    });
    const audit = await database.query<{
      actor_id: string | null;
      organization_id: string | null;
      target_type: string | null;
      target_id: string | null;
      metadata: Record<string, unknown>;
    }>(
      "SELECT actor_id,organization_id,target_type,target_id,metadata FROM audit_events WHERE action='auth.password_change_rate_limited' AND correlation_id=$1",
      [rateCorrelation],
    );
    expect(audit.rows).toEqual([
      {
        actor_id: user.employeeId,
        organization_id: user.companyId,
        target_type: 'employee',
        target_id: user.employeeId,
        metadata: { retry_after_seconds: retryAfter },
      },
    ]);
    const attempts = await database.query<{
      session_key: string;
      account_source_key: string;
    }>(
      'SELECT session_key,account_source_key FROM credential_change_attempts WHERE session_key=$1',
      [credentialAttemptKey(secret, 'session', token)],
    );
    expect(attempts.rows).toHaveLength(5);
    for (const attempt of attempts.rows) {
      expect(attempt.session_key).toMatch(/^[a-f0-9]{64}$/u);
      expect(attempt.account_source_key).toMatch(/^[a-f0-9]{64}$/u);
      expect(JSON.stringify(attempt)).not.toContain(token);
      expect(JSON.stringify(attempt)).not.toContain(oldPassword);
      expect(JSON.stringify(attempt)).not.toContain(newPassword);
    }
    const sessionKey = credentialAttemptKey(secret, 'session', token);
    await database.query(
      "UPDATE credential_change_attempts SET created_at=clock_timestamp()-interval '16 minutes' WHERE session_key=$1",
      [sessionKey],
    );
    expect(
      (
        await request(0, '/auth/credential', token, 'PUT', {
          currentPassword: 'incorrect current password',
          password: newPassword,
        })
      ).status,
    ).toBe(403);
    const pruned = await database.query<{ count: number }>(
      'SELECT count(*)::integer count FROM credential_change_attempts WHERE session_key=$1',
      [sessionKey],
    );
    expect(pruned.rows[0]?.count).toBe(1);
    const identity = await database.query<{ failed_attempts: number }>(
      'SELECT failed_attempts FROM identities WHERE id=$1',
      [user.identityId],
    );
    expect(identity.rows[0]?.failed_attempts).toBe(0);
    expect(await auditCount('auth.password_change', user.employeeId)).toBe(0);
  });

  it('releases a reservation after the current password verifies, including policy rejection', async () => {
    const user = await seed();
    const token = await login(user);
    for (let attempt = 0; attempt < 7; attempt++)
      expect(
        (
          await request(0, '/auth/credential', token, 'PUT', {
            currentPassword: oldPassword,
            password: 'short',
          })
        ).status,
      ).toBe(400);
    const rows = await database.query<{ count: number }>(
      'SELECT count(*)::integer count FROM credential_change_attempts WHERE session_key=$1',
      [credentialAttemptKey(secret, 'session', token)],
    );
    expect(rows.rows[0]?.count).toBe(0);
    expect(
      (
        await request(0, '/auth/credential', token, 'PUT', {
          currentPassword: 'incorrect current password',
          password: newPassword,
        })
      ).status,
    ).toBe(403);
    expect((await request(1, '/auth/session', token)).status).toBe(200);
  });

  it('atomically caps the account plus trusted-source bucket across sessions and API instances', async () => {
    const user = await seed();
    const tokens = await Promise.all(
      Array.from({ length: 5 }, (_, index) => login(user, oldPassword, index % 2)),
    );
    const attempts = await Promise.all(
      tokens.flatMap((token, tokenIndex) =>
        Array.from({ length: 4 }, () =>
          request(tokenIndex % 2, '/auth/credential', token, 'PUT', {
            currentPassword: 'incorrect current password',
            password: newPassword,
          }),
        ),
      ),
    );
    expect(attempts.map((response) => response.status)).toEqual(
      Array.from({ length: 20 }, () => 403),
    );
    const limited = await request(1, '/auth/credential', tokens[0] ?? '', 'PUT', {
      currentPassword: 'incorrect current password',
      password: newPassword,
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    const rows = await database.query<{ count: number }>(
      'SELECT count(*)::integer count FROM credential_change_attempts WHERE account_source_key=(SELECT account_source_key FROM credential_change_attempts WHERE session_key=$1 LIMIT 1)',
      [credentialAttemptKey(secret, 'session', tokens[0] ?? '')],
    );
    expect(rows.rows[0]?.count).toBe(20);
  });

  it('requires currentPassword, enforces password policy, rejects target injection and unauthenticated mutation', async () => {
    const user = await seed();
    const token = await login(user);
    expect(
      (await request(0, '/auth/credential', token, 'PUT', { password: newPassword })).status,
    ).toBe(400);
    expect(
      (
        await request(0, '/auth/credential', token, 'PUT', {
          currentPassword: oldPassword,
          password: newPassword,
          employeeId: randomUUID(),
        })
      ).status,
    ).toBe(400);
    expect((await change(token, '🟦'.repeat(14))).status).toBe(400);
    expect((await change('')).status).toBe(401);
    expect((await request(0, '/auth/session', token)).status).toBe(200);
    expect(await auditCount('auth.password_change', user.employeeId)).toBe(0);
  });

  it('rolls back password and all revocations when the success audit fails', async () => {
    const user = await seed();
    const token = await login(user);
    const other = await login(user, oldPassword, 1);
    await fault('auth.password_change', user.employeeId, async () => {
      expect((await change(token)).status).toBe(500);
      for (const saved of [token, other])
        expect((await request(1, '/auth/session', saved)).status).toBe(200);
      await login(user);
      expect(
        (
          await request(0, '/auth/token-login', '', 'POST', {
            login: user.login,
            password: newPassword,
          })
        ).status,
      ).toBe(401);
      expect(await auditCount('auth.password_change', user.employeeId)).toBe(0);
    });
  });

  it('rolls back the password when session revocation fails', async () => {
    const user = await seed();
    const token = await login(user);
    await fault('session.revoke', user.identityId, async () => {
      expect((await change(token)).status).toBe(500);
      expect((await request(1, '/auth/session', token)).status).toBe(200);
      await login(user);
      expect(await auditCount('auth.password_change', user.employeeId)).toBe(0);
    });
  });

  it('resets an employee password with tenant-scoped admin authority and revokes only the target sessions', async () => {
    const actor = await seed(true);
    const target = await seed(false, actor.companyId);
    const adminToken = await login(actor);
    const old = await login(target);
    const other = await login(target, oldPassword, 1);
    const minimumLengthPassword = 'D9%fW4$m🌿寒木川林火星';
    const identityBefore = await database.query<{ version: number }>(
      'SELECT version FROM identities WHERE id=$1',
      [target.identityId],
    );
    const expectedIdentityVersion = identityBefore.rows[0]?.version;
    expect(expectedIdentityVersion).toBeDefined();
    expect(
      (
        await request(0, `/employees/${target.employeeId}/identity`, adminToken, 'PUT', {
          login: target.login,
          password: minimumLengthPassword,
          expectedIdentityVersion,
        })
      ).status,
    ).toBe(204);
    for (const token of [old, other])
      expect((await request(1, '/auth/session', token)).status).toBe(401);
    expect((await request(1, '/auth/session', adminToken)).status).toBe(200);
    await login(target, minimumLengthPassword);
    expect(await auditCount('auth.identity_provision', target.identityId)).toBe(1);

    // Replaying the same expected version is rejected without replacing the accepted credential.
    expect(
      (
        await request(0, `/employees/${target.employeeId}/identity`, adminToken, 'PUT', {
          login: target.login,
          password: 'test-only replayed replacement password',
          expectedIdentityVersion,
        })
      ).status,
    ).toBe(409);
    await login(target, minimumLengthPassword);
    expect(
      (
        await request(0, '/auth/token-login', '', 'POST', {
          login: target.login,
          password: 'test-only replayed replacement password',
        })
      ).status,
    ).toBe(401);
    expect(await auditCount('auth.identity_provision', target.identityId)).toBe(1);
  });

  it('recovers a sole administrator without an authenticated admin session and forces a fresh credential', async () => {
    const soleAdmin = await seed(true);
    const systemAdminRoleId = randomUUID();
    await database.query(
      "INSERT INTO roles(id,organization_id,code,name) VALUES($1,$2,'SYSTEM_ADMIN','Synthetic system administrator')",
      [systemAdminRoleId, soleAdmin.companyId],
    );
    await database.query(
      'INSERT INTO employee_role_assignments(employee_id,role_id) VALUES($1,$2)',
      [soleAdmin.employeeId, systemAdminRoleId],
    );
    const unrelatedUser = await seed(false);
    const unrelatedSession = await login(unrelatedUser);
    const initial = await database.query<{ version: number }>(
      'SELECT version FROM identities WHERE id=$1',
      [soleAdmin.identityId],
    );
    const initialVersion = initial.rows[0]?.version;
    if (initialVersion === undefined) throw new Error('Synthetic sole-admin identity missing');
    const noSessions = await database.query<{ count: string }>(
      'SELECT count(*) FROM sessions WHERE identity_id=$1 AND revoked_at IS NULL',
      [soleAdmin.identityId],
    );
    expect(Number(noSessions.rows[0]?.count)).toBe(0);

    const releaseSha = 'a'.repeat(40);
    const now = new Date();
    const recovery = new SoleAdministratorRecoveryService(
      store,
      new PasswordHasher(options),
      { environment: 'test', releaseSha },
      () => now,
    );
    const approval = (identityVersion: number, approvedAt: string, expiresAt: string) => ({
      approvalReference: 'synthetic-a1-approval-001',
      approverId: randomUUID(),
      operatorId: randomUUID(),
      environment: 'test',
      tenantId: soleAdmin.companyId,
      employeeId: soleAdmin.employeeId,
      identityId: soleAdmin.identityId,
      login: soleAdmin.login,
      identityVersion,
      releaseSha,
      approvedAt,
      expiresAt,
    });
    const expired = approval(
      initialVersion,
      new Date(now.getTime() - 10 * 60_000).toISOString(),
      new Date(now.getTime() - 5 * 60_000).toISOString(),
    );
    await expect(recovery.recover(expired, 'Synthetic-Temp-🌿-Credential-2026')).rejects.toThrow(
      'Recovery approval is expired or outside its window',
    );

    // Synthetic drift emulates an operator reading a target, then finding its version changed.
    await database.query('UPDATE identities SET version=version+1 WHERE id=$1', [
      soleAdmin.identityId,
    ]);
    const stale = approval(
      initialVersion,
      new Date(now.getTime() - 5 * 60_000).toISOString(),
      new Date(now.getTime() + 30 * 60_000).toISOString(),
    );
    await expect(recovery.recover(stale, 'Synthetic-Temp-🌿-Credential-2026')).rejects.toThrow(
      'Approved recovery target changed; obtain a new approval',
    );
    expect(await auditCount('auth.identity_provision', soleAdmin.identityId)).toBe(0);

    const currentVersion = initialVersion + 1;
    const bindingApproval = approval(
      currentVersion,
      new Date(now.getTime() - 5 * 60_000).toISOString(),
      new Date(now.getTime() + 30 * 60_000).toISOString(),
    );
    const mismatchedApprovals = [
      { ...bindingApproval, environment: 'staging' },
      { ...bindingApproval, releaseSha: 'b'.repeat(40) },
      { ...bindingApproval, tenantId: randomUUID() },
      { ...bindingApproval, employeeId: randomUUID() },
      { ...bindingApproval, identityId: randomUUID() },
      { ...bindingApproval, login: `${soleAdmin.login}-other` },
    ];
    for (const mismatched of mismatchedApprovals)
      await expect(
        recovery.recover(mismatched, 'Synthetic-Temp-🌿-Credential-2026'),
      ).rejects.toThrow();
    expect(await auditCount('auth.identity_provision', soleAdmin.identityId)).toBe(0);

    const nonAdminApproval = {
      ...approval(
        1,
        new Date(now.getTime() - 5 * 60_000).toISOString(),
        new Date(now.getTime() + 30 * 60_000).toISOString(),
      ),
      tenantId: unrelatedUser.companyId,
      employeeId: unrelatedUser.employeeId,
      identityId: unrelatedUser.identityId,
      login: unrelatedUser.login,
    };
    await expect(
      recovery.recover(nonAdminApproval, 'Synthetic-Temp-🌿-Credential-2026'),
    ).rejects.toThrow('Approved recovery target changed; obtain a new approval');
    expect(await auditCount('auth.identity_provision', unrelatedUser.identityId)).toBe(0);

    const nearExpiry = approval(
      currentVersion,
      new Date(now.getTime() - 5 * 60_000).toISOString(),
      new Date(now.getTime() + 30_000).toISOString(),
    );
    let clockReads = 0;
    const expiresDuringHash = new SoleAdministratorRecoveryService(
      store,
      new PasswordHasher(options),
      { environment: 'test', releaseSha },
      () => (clockReads++ === 0 ? now : new Date(now.getTime() + 31_000)),
    );
    await expect(
      expiresDuringHash.recover(nearExpiry, 'Synthetic-Temp-🌿-Credential-2026'),
    ).rejects.toThrow('Recovery approval is expired or outside its window');
    expect(await auditCount('auth.identity_provision', soleAdmin.identityId)).toBe(0);

    const valid = approval(
      currentVersion,
      new Date(now.getTime() - 5 * 60_000).toISOString(),
      new Date(now.getTime() + 30 * 60_000).toISOString(),
    );
    const temporaryPassword = 'Synthetic-Temp-🌿-Credential-2026';
    // Keep a browser session only as a postcondition probe; the recovery service receives no token.
    const inaccessibleBrowserSession = await login(soleAdmin);
    await fault('auth.identity_provision', soleAdmin.identityId, async () => {
      await expect(recovery.recover(valid, temporaryPassword)).rejects.toThrow();
      expect((await request(0, '/auth/session', inaccessibleBrowserSession)).status).toBe(200);
      expect(await auditCount('auth.identity_provision', soleAdmin.identityId)).toBe(0);
    });
    const receipt = await recovery.recover(valid, temporaryPassword);
    expect(receipt.identityId).toBe(soleAdmin.identityId);
    expect(receipt.correlationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
    );

    const successAudit = await database.query<{
      correlation_id: string;
      metadata: Record<string, unknown>;
    }>(
      "SELECT correlation_id,metadata FROM audit_events WHERE action='auth.identity_provision' AND target_id=$1 AND outcome='SUCCESS'",
      [soleAdmin.identityId],
    );
    expect(successAudit.rows).toHaveLength(1);
    expect(successAudit.rows[0]?.correlation_id).toBe(receipt.correlationId);
    expect(successAudit.rows[0]?.metadata).toMatchObject({
      operator_recovery: true,
      approval_reference: 'synthetic-a1-approval-001',
      release_sha: releaseSha,
    });
    expect(JSON.stringify(successAudit.rows[0]?.metadata)).not.toContain(temporaryPassword);
    expect((await request(0, '/auth/session', inaccessibleBrowserSession)).status).toBe(401);
    expect((await request(1, '/auth/session', unrelatedSession)).status).toBe(200);
    await login(unrelatedUser);
    expect(
      (
        await request(0, '/auth/token-login', '', 'POST', {
          login: soleAdmin.login,
          password: oldPassword,
        })
      ).status,
    ).toBe(401);

    // The operator service has no browser-token parameter; owner login is used after the write.
    const forcedChangeToken = await login(soleAdmin, temporaryPassword);
    const forcedChange = await request(0, '/auth/session', forcedChangeToken);
    expect(((await forcedChange.json()) as { credentialState: string }).credentialState).toBe(
      'MUST_CHANGE',
    );
    expect((await request(0, '/roles', forcedChangeToken)).status).toBe(403);
    const finalPassword = 'Synthetic-Owner-Formal-🌲-Credential-2026';
    expect((await change(forcedChangeToken, finalPassword, temporaryPassword)).status).toBe(204);
    expect((await request(0, '/auth/session', forcedChangeToken)).status).toBe(401);
    const ownerToken = await login(soleAdmin, finalPassword);
    const finalSession = await request(1, '/auth/session', ownerToken);
    expect(((await finalSession.json()) as { credentialState: string }).credentialState).toBe('OK');

    await expect(recovery.recover(valid, 'Synthetic-Temp-🌿-Credential-2026')).rejects.toThrow(
      'Approved recovery target changed; obtain a new approval',
    );
    expect(await auditCount('auth.identity_provision', soleAdmin.identityId)).toBe(1);
  });

  it('rolls back admin password reset, identity update and revocation if its audit fails', async () => {
    const actor = await seed(true);
    const target = await seed(false, actor.companyId);
    const adminToken = await login(actor);
    const token = await login(target);
    await fault('auth.identity_provision', target.identityId, async () => {
      expect(
        (
          await request(0, `/employees/${target.employeeId}/identity`, adminToken, 'PUT', {
            login: `${target.login}-updated`,
            password: newPassword,
          })
        ).status,
      ).toBe(500);
      expect((await request(1, '/auth/session', token)).status).toBe(200);
      await login(target);
      expect(await auditCount('auth.identity_provision', target.identityId)).toBe(0);
    });
  });

  it('requires admin permission, rejects cross-tenant target IDs and retains SELF data scope', async () => {
    const actor = await seed(true);
    const ordinary = await seed(false, actor.companyId);
    const outsider = await seed();
    const adminToken = await login(actor);
    const ordinaryToken = await login(ordinary);
    const outsiderToken = await login(outsider);
    expect(
      (
        await request(0, `/employees/${actor.employeeId}/identity`, ordinaryToken, 'PUT', {
          login: actor.login,
          password: newPassword,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(0, `/employees/${outsider.employeeId}/identity`, adminToken, 'PUT', {
          login: outsider.login,
          password: newPassword,
        })
      ).status,
    ).toBe(404);
    expect((await request(1, '/auth/session', outsiderToken)).status).toBe(200);
    const response = await request(0, '/employees', ordinaryToken);
    expect(response.status).toBe(200);
    // B2（TD-API-003）：治理列表响应统一为 { items, nextCursor } 分页信封。
    const body = (await response.json()) as { items: { id: string }[]; nextCursor: string | null };
    expect(body.items.map((employee) => employee.id)).toEqual([ordinary.employeeId]);
    expect(body.nextCursor).toBeNull();
  });

  it('keeps pre-existing opaque token rows compatible until their own identity changes password', async () => {
    const user = await seed();
    const unrelated = await seed();
    const tokens = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
    for (const [index, target] of [user, unrelated].entries()) {
      const token = tokens[index] ?? '';
      sensitiveValues.push(token, hashSessionToken(token, secret));
      await database.query(
        "INSERT INTO sessions(identity_id,organization_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [target.identityId, target.companyId, hashSessionToken(token, secret)],
      );
      expect((await request(0, '/auth/session', token)).status).toBe(200);
    }
    expect((await change(tokens[0] ?? '')).status).toBe(204);
    expect((await request(1, '/auth/session', tokens[0])).status).toBe(401);
    expect((await request(1, '/auth/session', tokens[1])).status).toBe(200);
  });

  it('has no refresh endpoint and rejects a revoked bearer before routing any attempted refresh', async () => {
    const user = await seed();
    const token = await login(user);
    expect((await change(token)).status).toBe(204);
    expect((await request(1, '/auth/refresh', token, 'POST', {})).status).toBe(401);
    const fresh = await login(user, newPassword);
    expect((await request(1, '/auth/refresh', fresh, 'POST', {})).status).toBe(404);
  });

  it('blocks stale password authentication after reset even when login already verified the old hash', async () => {
    const user = await seed();
    const token = await login(user);
    await lockedEmployee(user, async (unlock) => {
      const reset = change(token);
      await pendingLocks(1);
      const oldLogin = request(1, '/auth/token-login', '', 'POST', {
        login: user.login,
        password: oldPassword,
      });
      await pendingLocks(2);
      unlock();
      expect((await reset).status).toBe(204);
      expect((await oldLogin).status).toBe(401);
      const failures = await database.query<{ count: string }>(
        "SELECT count(*) FROM audit_events WHERE action='auth.login' AND outcome='FAILURE' AND target_id=$1",
        [user.identityId],
      );
      expect(Number(failures.rows[0]?.count)).toBe(1);
    });
    expect((await request(1, '/auth/session', token)).status).toBe(401);
  });

  it('revokes a session committed by an in-flight login immediately before the password change', async () => {
    const user = await seed();
    const token = await login(user);
    await lockedEmployee(user, async (unlock) => {
      const oldLogin = request(1, '/auth/token-login', '', 'POST', {
        login: user.login,
        password: oldPassword,
      });
      await pendingLocks(1);
      const reset = change(token);
      await pendingLocks(2);
      unlock();
      const response = await oldLogin;
      expect(response.status).toBe(200);
      const issued = (await response.json()) as { token: string };
      sensitiveValues.push(issued.token);
      expect((await reset).status).toBe(204);
      expect((await request(1, '/auth/session', issued.token)).status).toBe(401);
    });
  });

  it('serializes simultaneous self changes so at most one password and success audit commits', async () => {
    const user = await seed();
    const token = await login(user);
    await lockedEmployee(user, async (unlock) => {
      const first = change(token);
      const second = change(token, 'test-only second password', oldPassword, 1);
      await pendingLocks(2);
      unlock();
      const responses = await Promise.all([first, second]);
      const statuses = responses.map((response) => response.status);
      expect(statuses.filter((status) => status === 204)).toHaveLength(1);
      expect(statuses.filter((status) => status === 409)).toHaveLength(1);
    });
    expect(await auditCount('auth.password_change', user.employeeId)).toBe(1);
    expect((await request(1, '/auth/session', token)).status).toBe(401);
  });

  it('blocks stale login after a concurrent admin reset and revokes admin self-reset sessions', async () => {
    const actor = await seed(true);
    const target = await seed(false, actor.companyId);
    const adminToken = await login(actor);
    await lockedEmployee(target, async (unlock) => {
      const reset = request(0, `/employees/${target.employeeId}/identity`, adminToken, 'PUT', {
        login: target.login,
        password: newPassword,
      });
      await pendingLocks(1);
      const oldLogin = request(1, '/auth/token-login', '', 'POST', {
        login: target.login,
        password: oldPassword,
      });
      await pendingLocks(2);
      unlock();
      expect((await reset).status).toBe(204);
      expect((await oldLogin).status).toBe(401);
      const failures = await database.query<{ count: string }>(
        "SELECT count(*) FROM audit_events WHERE action='auth.login' AND outcome='FAILURE' AND target_id=$1",
        [target.identityId],
      );
      expect(Number(failures.rows[0]?.count)).toBe(1);
    });
    expect(
      (
        await request(0, `/employees/${actor.employeeId}/identity`, adminToken, 'PUT', {
          login: actor.login,
          password: newPassword,
        })
      ).status,
    ).toBe(204);
    expect((await request(1, '/auth/session', adminToken)).status).toBe(401);
    await login(actor, newPassword);
  });

  it('rejects an in-flight password change if logout commits before the session lock is acquired', async () => {
    const user = await seed();
    const token = await login(user);
    let release!: () => void;
    let acquired!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const logout = database.transaction(async (tx) => {
      await tx.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE token_hash=$1', [
        hashSessionToken(token, secret),
      ]);
      acquired();
      await released;
    });
    await ready;
    try {
      const reset = change(token);
      await pendingLocks(1, 'SELECT 1 FROM sessions%');
      release();
      await logout;
      expect((await reset).status).toBe(403);
    } finally {
      release();
      await logout;
    }
    expect((await request(1, '/auth/session', token)).status).toBe(401);
    await login(user);
    expect(await auditCount('auth.password_change', user.employeeId)).toBe(0);
  });

  it('rechecks invoking session and tenant inside the mutation transaction', async () => {
    const user = await seed();
    const token = await login(user);
    await store.revokeSession(hashSessionToken(token, secret));
    await expect(
      store.replacePasswordForEmployee({
        employeeId: user.employeeId,
        companyId: user.companyId,
        expectedPasswordHash: initialHash,
        passwordHash: initialHash,
        tokenHash: hashSessionToken(token, secret),
        correlationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      store.replacePasswordForEmployee({
        employeeId: user.employeeId,
        companyId: randomUUID(),
        expectedPasswordHash: initialHash,
        passwordHash: initialHash,
        tokenHash: hashSessionToken(token, secret),
        correlationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(await auditCount('auth.password_change', user.employeeId)).toBe(0);
  });

  it('does not grant protected access when the authentication database query is unavailable', async () => {
    const user = await seed();
    const token = await login(user);
    await database.query('ALTER TABLE sessions RENAME TO auth_test_sessions_unavailable');
    try {
      expect((await request(1, '/auth/session', token)).status).toBe(500);
    } finally {
      await database.query('ALTER TABLE auth_test_sessions_unavailable RENAME TO sessions');
    }
    expect((await request(0, '/auth/session', token)).status).toBe(200);
  });

  it('rolls back session issuance if its login success audit cannot commit', async () => {
    const user = await seed();
    await fault('auth.login', user.identityId, async () => {
      expect(
        (
          await request(0, '/auth/token-login', '', 'POST', {
            login: user.login,
            password: oldPassword,
          })
        ).status,
      ).toBe(500);
      const rows = await database.query<{ count: string }>(
        'SELECT count(*) FROM sessions WHERE identity_id=$1',
        [user.identityId],
      );
      expect(Number(rows.rows[0]?.count)).toBe(0);
      expect(await auditCount('auth.login', user.identityId)).toBe(0);
    });
  });

  it('S4 Cookie HTTP login and proof cross instances; logout and password change revoke without Cookie clearing', async () => {
    const user = await seed();
    const origin = 'http://127.0.0.1:4173';
    const call = (
      server: number,
      path: string,
      method = 'GET',
      headers: Record<string, string> = {},
      body?: unknown,
    ) =>
      fetch(`${servers[server]?.origin ?? ''}/api/v1${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10000),
      });
    const browser = async (cookie = '') => {
      const context = await call(0, '/auth/login-context', 'GET', {
        ...(cookie ? { cookie } : {}),
        'x-kingturf-session-intent': 'login',
      });
      expect(context.status).toBe(200);
      expect(context.headers.get('cache-control')).toBe('no-store');
      const contextBody = (await context.json()) as { csrfToken: string };
      sensitiveValues.push(contextBody.csrfToken);
      const authCookie = cookie
        .split('; ')
        .filter((part) => part.startsWith('__Host-kingturf-session='))
        .join('; ');
      const csrfCookie = context.headers
        .getSetCookie()
        .map((line) => line.split(';')[0])
        .join('; ');
      const response = await call(
        0,
        '/auth/login',
        'POST',
        {
          origin,
          cookie: [authCookie, csrfCookie].filter(Boolean).join('; '),
          'x-kingturf-csrf': contextBody.csrfToken,
        },
        { login: user.login, password: oldPassword },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.getSetCookie().length).toBe(2);
      expect(
        response.headers
          .getSetCookie()
          .every((line) => line.includes('Secure; SameSite=Lax') && !line.includes('Domain=')),
      ).toBe(true);
      const result = (await response.json()) as {
        generation: string;
        csrfToken: string;
        token?: unknown;
      };
      expect(result.token).toBeUndefined();
      const nextCookie = response.headers
        .getSetCookie()
        .map((line) => line.split(';')[0])
        .join('; ');
      sensitiveValues.push(
        result.generation,
        result.csrfToken,
        ...response.headers
          .getSetCookie()
          .map((line) =>
            (line.split(';')[0] ?? '').slice((line.split(';')[0] ?? '').indexOf('=') + 1),
          ),
      );
      return {
        cookie: nextCookie,
        headers: {
          origin,
          cookie: nextCookie,
          'x-kingturf-csrf': result.csrfToken,
          'x-kingturf-session-generation': result.generation,
        },
      };
    };
    const a = await browser();
    const session = await call(1, '/auth/session', 'GET', { cookie: a.cookie });
    expect(session.status).toBe(200);
    expect(((await session.json()) as { employeeId: string }).employeeId === user.employeeId).toBe(
      true,
    );
    expect(session.headers.getSetCookie().length).toBe(0);
    const logout = await call(1, '/auth/logout', 'POST', a.headers);
    expect(logout.status).toBe(204);
    expect(logout.headers.getSetCookie().length).toBe(0);
    expect((await call(0, '/auth/session', 'GET', { cookie: a.cookie })).status).toBe(401);
    const b = await browser(a.cookie);
    const c = await browser(b.cookie);
    const changed = await call(1, '/auth/credential', 'PUT', b.headers, {
      currentPassword: oldPassword,
      password: newPassword,
    });
    expect(changed.status).toBe(204);
    expect(changed.headers.getSetCookie().length).toBe(0);
    for (const cookie of [b.cookie, c.cookie]) {
      const revoked = await call(0, '/auth/session', 'GET', { cookie });
      expect(revoked.status).toBe(401);
      expect(revoked.headers.getSetCookie().length).toBe(0);
    }
  });

  it('does not log passwords, password hashes, session secrets or bearer material', () => {
    const logs = serverLogs.join('');
    for (const value of sensitiveValues) expect(logs.includes(value)).toBe(false);
  });
});
