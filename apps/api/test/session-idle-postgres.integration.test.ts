import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate } from '@kingturf/database';
import { PasswordHasher } from '../src/security.js';
import { PostgresSecurityStore } from '../src/repositories.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('DATABASE_URL is required; PostgreSQL integration tests may not be skipped');

// A2-F5（空闲超时）：last_seen_at 窗口校验 + 每次成功活动刷新——真实 PostgreSQL 全流。
describe('PostgreSQL session idle timeout behavior', () => {
  const schema = `api_idle_${randomUUID().replaceAll('-', '')}`;
  let admin: Database;
  let database: Database;
  let security: PostgresSecurityStore;
  const hasher = new PasswordHasher({
    saltBytes: 16,
    keyLength: 32,
    cost: 16_384,
    blockSize: 8,
    parallelization: 1,
  });
  const company = randomUUID();
  const departmentId = randomUUID();
  const employeeId = randomUUID();
  const identityLogin = 'idle-target';
  let passwordHash = '';
  let identityId = '';

  beforeAll(async () => {
    admin = new Database(connectionString);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const scoped = new URL(connectionString);
    scoped.searchParams.set('options', `-csearch_path=${schema}`);
    database = new Database(scoped.toString());
    await migrate(database);
    security = new PostgresSecurityStore(database);
    await database.query(
      "INSERT INTO organizations(id,owner_organization_id,code,name,organization_type) VALUES($1,$1,'ROOT','Root','COMPANY')",
      [company],
    );
    await database.query(
      "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES($1,$2,$2,'DEPT','Department','DEPARTMENT')",
      [departmentId, company],
    );
    await database.query(
      "INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,'E-9','Idle Target','idle-target@example.test')",
      [employeeId, company, departmentId],
    );
    await database.query(
      'INSERT INTO organization_memberships(organization_id,employee_id) VALUES($1,$2)',
      [company, employeeId],
    );
    passwordHash = await hasher.hash('correct horse battery staple');
    // This suite tests session resolution in a tenant with no reserved admin.
    // Seed the synthetic identity directly instead of exercising the protected
    // identity-provisioning API, which correctly refuses ordinary bootstrapping.
    const identity = await database.query<{ id: string }>(
      'INSERT INTO identities(employee_id,login_name) VALUES($1,$2) RETURNING id',
      [employeeId, identityLogin],
    );
    identityId = identity.rows[0]?.id ?? '';
    if (!identityId) throw new Error('idle-test identity seed failed');
    await database.query(
      "INSERT INTO password_credentials(identity_id,algorithm,password_hash,must_change_password) VALUES($1,'scrypt',$2,false)",
      [identityId, passwordHash],
    );
  }, 60_000);

  afterAll(async () => {
    await database.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.close();
  });

  const createSession = async (tokenHash: string): Promise<void> => {
    expect(
      await security.createSession({
        identityId,
        employeeId,
        expectedPasswordHash: passwordHash,
        correlationId: randomUUID(),
        organizationId: company,
        tokenHash,
        expiresAt: new Date(Date.now() + 86_400_000),
      }),
    ).toBe(true);
  };

  const lastSeen = async (tokenHash: string): Promise<Date> => {
    const rows = await database.query<{ last_seen_at: Date }>(
      'SELECT last_seen_at FROM sessions WHERE token_hash=$1',
      [tokenHash],
    );
    const row = rows.rows[0];
    if (!row) throw new Error('session row missing');
    return row.last_seen_at;
  };

  it('stops resolving a session after 61 seconds without activity under a 60-second idle window', async () => {
    const tokenHash = 'b'.repeat(64);
    await createSession(tokenHash);
    const now = new Date();
    const fresh = new Date(now.getTime() - 60_000);
    await expect(security.resolveSession(tokenHash, now, fresh)).resolves.toBeTruthy();
    // Push the session beyond the idle window: the same cutoff style now misses.
    await database.query(
      "UPDATE sessions SET last_seen_at=now()-interval '61 seconds' WHERE token_hash=$1",
      [tokenHash],
    );
    await expect(security.resolveSession(tokenHash, now, fresh)).resolves.toBeNull();
  });

  it('refreshes activity at second 59 and stays valid after crossing the previous idle cutoff', async () => {
    const tokenHash = 'c'.repeat(64);
    await createSession(tokenHash);
    await database.query(
      "UPDATE sessions SET last_seen_at=clock_timestamp()-interval '59 seconds' WHERE token_hash=$1",
      [tokenHash],
    );
    const beforeActivity = await lastSeen(tokenHash);
    const now = new Date();
    const fresh = new Date(now.getTime() - 60_000);
    await expect(security.resolveSession(tokenHash, now, fresh)).resolves.toBeTruthy();
    const refreshed = await lastSeen(tokenHash);
    expect(refreshed.getTime()).toBeGreaterThan(beforeActivity.getTime());

    // Cross the original last_seen_at + 60s deadline. The recent successful
    // activity must have moved the actual idle window forward.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const nextNow = new Date();
    await expect(
      security.resolveSession(tokenHash, nextNow, new Date(nextNow.getTime() - 60_000)),
    ).resolves.toBeTruthy();
    expect((await lastSeen(tokenHash)).getTime()).toBeGreaterThanOrEqual(refreshed.getTime());
  });
});
