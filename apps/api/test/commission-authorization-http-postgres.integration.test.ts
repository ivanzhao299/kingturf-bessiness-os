import { randomBytes, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertTestDatabaseTarget, Database, migrate } from '@kingturf/database';
import type { DataScope, PermissionKey } from '@kingturf/types';
import { hashSessionToken } from '../src/security.js';
import { releasedOrderFixture } from './fixtures/released-order-http.js';

const connection = process.env.DATABASE_URL;
if (!connection)
  throw new Error('DATABASE_URL required; real HTTP authorization tests may not be skipped');
assertTestDatabaseTarget(connection, process.env.NODE_ENV);
type User = { employeeId: string; roleId: string; token: string };
type Grant = { scopes: readonly DataScope[]; fields: readonly string[] | null };
const companyGrant: Grant = { scopes: ['COMPANY'], fields: null };

describe('commission field authorization over real HTTP and PostgreSQL', () => {
  const schema = `commission_authz_${randomUUID().replaceAll('-', '')}`;
  const company = randomUUID();
  const teamA = randomUUID();
  const teamB = randomUUID();
  const secret = randomBytes(32).toString('hex');
  let admin: Database, db: Database, origin: string;
  let child: ChildProcess | undefined;
  let owner: User, builder: User, reviewer: User;
  let graph: Awaited<ReturnType<typeof releasedOrderFixture>>;
  const cleanup: (() => Promise<unknown>)[] = [];

  async function user(tenant: string, team: string): Promise<User> {
    const employeeId = randomUUID(),
      identityId = randomUUID(),
      roleId = randomUUID();
    await db.query(
      'INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,$1::uuid::text,$1::uuid::text,$4)',
      [employeeId, tenant, team, `${employeeId}@example.test`],
    );
    await db.query(
      'INSERT INTO identities(id,employee_id,login_name) VALUES($1,$2,$2::uuid::text)',
      [identityId, employeeId],
    );
    await db.query(
      'INSERT INTO organization_memberships(employee_id,organization_id) VALUES($1,$2)',
      [employeeId, tenant],
    );
    await db.query(
      "INSERT INTO roles(id,organization_id,code,name) VALUES($1,$2,$1::uuid::text,'Synthetic authorization role')",
      [roleId, tenant],
    );
    await db.query('INSERT INTO employee_role_assignments(employee_id,role_id) VALUES($1,$2)', [
      employeeId,
      roleId,
    ]);
    const token = randomBytes(32).toString('base64url');
    await db.query(
      "INSERT INTO sessions(identity_id,organization_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [identityId, tenant, hashSessionToken(token, secret)],
    );
    return { employeeId, roleId, token };
  }
  async function grants(actor: User, items: Partial<Record<PermissionKey, Grant>>): Promise<void> {
    await db.query('DELETE FROM data_scope_grants WHERE employee_id=$1', [actor.employeeId]);
    await db.query('DELETE FROM role_permission_grants WHERE role_id=$1', [actor.roleId]);
    for (const [capability, grant] of Object.entries(items)) {
      if (!grant) continue;
      const inserted = await db.query(
        'INSERT INTO role_permission_grants(role_id,permission_id,data_scopes,field_allowlist) SELECT $1,id,$3::data_scope[],$4 FROM permissions WHERE capability=$2',
        [actor.roleId, capability, grant.scopes, grant.fields],
      );
      expect(inserted.rowCount).toBe(1);
    }
  }
  async function full(actor: User): Promise<void> {
    await db.query(
      "INSERT INTO role_permission_grants(role_id,permission_id,data_scopes) SELECT $1,id,ARRAY['COMPANY']::data_scope[] FROM permissions",
      [actor.roleId],
    );
  }
  async function response(
    path: string,
    token: string,
    body?: Record<string, unknown>,
  ): Promise<Response> {
    return fetch(`${origin}/api/v1${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-correlation-id': randomUUID(),
        ...(body ? { 'idempotency-key': randomUUID() } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
  }
  async function setupRequest(
    path: string,
    token: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const result = await response(path, token, body);
    const payload = (await result.json()) as Record<string, unknown>;
    if (!result.ok)
      throw new Error(
        `Synthetic fixture ${path}: ${String(result.status)} ${JSON.stringify(payload.error)}`,
      );
    return payload;
  }
  const entry = { 'order-360:read': companyGrant, 'sales-order:read': companyGrant };

  beforeAll(async () => {
    admin = new Database(connection);
    cleanup.push(() => admin.close());
    await admin.query(`CREATE SCHEMA ${schema}`);
    cleanup.push(() => admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`));
    const target = new URL(connection);
    target.searchParams.set('options', `-csearch_path=${schema}`);
    db = new Database(target.toString());
    cleanup.push(() => db.close());
    await migrate(db);
    // Migrate into the owned schema first; expose only the existing pgcrypto extension afterward.
    target.searchParams.set('options', `-csearch_path=${schema},public`);
    await db.query(
      "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'AUTH-A','A','COMPANY')",
      [company],
    );
    await db.query(
      "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES($1,$3,$3,'TEAM-A','A','TEAM'),($2,$3,$3,'TEAM-B','B','TEAM')",
      [teamA, teamB, company],
    );
    owner = await user(company, teamA);
    builder = await user(company, teamB);
    reviewer = await user(company, teamB);
    await full(builder);
    await full(reviewer);
    const socket = createServer();
    await new Promise<void>((resolve) => {
      socket.listen(0, '127.0.0.1', resolve);
    });
    const address = socket.address();
    if (!address || typeof address === 'string') throw new Error('Local API port unavailable');
    await new Promise<void>((resolve, reject) => {
      socket.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    origin = `http://127.0.0.1:${String(address.port)}`;
    const processChild = spawn(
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
          API_PORT: String(address.port),
          PASSWORD_SALT_BYTES: '16',
          PASSWORD_KEY_LENGTH: '32',
          PASSWORD_SCRYPT_COST: '16384',
          PASSWORD_SCRYPT_BLOCK_SIZE: '8',
          PASSWORD_SCRYPT_PARALLELIZATION: '1',
          ATTACHMENT_STORAGE_ADAPTER: 'local',
          ATTACHMENT_LOCAL_DIRECTORY: `/tmp/${schema}`,
          WEBSITE_LEAD_INGEST_SECRET: '',
        },
        stdio: 'ignore',
      },
    );
    child = processChild;
    let ready = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error('Isolated authz API exited');
      try {
        ready = (await fetch(`${origin}/ready`, { signal: AbortSignal.timeout(500) })).ok;
      } catch {
        /* startup */
      }
      if (ready) break;
      await delay(20);
    }
    if (!ready) throw new Error('Isolated authz API not ready');
    graph = await releasedOrderFixture(setupRequest, builder.token, reviewer.token);
    await db.query('UPDATE customers SET owner_id=$2,owner_organization_id=$3 WHERE id=$1', [
      graph.customerId,
      owner.employeeId,
      teamA,
    ]);
  }, 30_000);
  afterAll(async () => {
    const stoppedChild = child;
    if (stoppedChild?.exitCode === null && stoppedChild.signalCode === null)
      await new Promise<void>((resolve, reject) => {
        const force = setTimeout(() => {
          stoppedChild.kill('SIGKILL');
        }, 3000);
        const deadline = setTimeout(() => {
          reject(new Error('Authz test process cleanup deadline'));
        }, 6000);
        stoppedChild.once('exit', () => {
          clearTimeout(force);
          clearTimeout(deadline);
          resolve();
        });
        stoppedChild.kill('SIGTERM');
      });
    for (const work of cleanup.reverse()) await work();
  });

  it('redacts commission projections and supplements by field grants', async () => {
    await grants(owner, {
      ...entry,
      'commission:read': { scopes: ['COMPANY'], fields: ['id'] },
    });
    const commissionResponse = await response('/commissions', owner.token);
    expect(commissionResponse.status).toBe(200);
    const commissionItems = (await commissionResponse.json()) as {
      items: Record<string, unknown>[];
    };
    expect(commissionItems.items.length).toBeGreaterThan(0);
    for (const item of commissionItems.items) expect(Object.keys(item)).toEqual(['id']);

    await grants(owner, {
      ...entry,
      'commission:read': { scopes: ['COMPANY'], fields: ['period'] },
    });
    const periodsResponse = await response('/commission-periods', owner.token);
    expect(periodsResponse.status).toBe(200);
    const periodItems = (await periodsResponse.json()) as { items: Record<string, unknown>[] };
    expect(periodItems.items.length).toBeGreaterThan(0);
    for (const item of periodItems.items) expect(Object.keys(item)).toEqual(['period']);

    await grants(owner, {
      ...entry,
      'commission:read': { scopes: ['COMPANY'], fields: ['id'] },
      'commission:accrue': companyGrant,
      'commission:period-manage': companyGrant,
      'commission-policy:read': companyGrant,
      'commission-policy:manage': companyGrant,
    });
    await setupRequest('/commission-periods/2026-07/open', owner.token, {});
    await setupRequest('/commission-periods/2026-07/close', owner.token, {});
    const supplementPolicy = await setupRequest('/commission-policies', owner.token, {
      code: 'AUTH-SUPPLEMENT',
      name: 'Synthetic supplement policy',
      applicability: { currency: 'CNY', channel: 'DIRECT' },
      baseRateBasisPoints: 300,
      minimumMarginBasisPoints: -10000,
      releaseCollectionBasisPoints: 0,
      effectiveAt: '2026-01-01T00:00:00Z',
      rules: [],
      publish: true,
    });
    const supplementPolicyId = supplementPolicy.id;
    if (typeof supplementPolicyId !== 'string')
      throw new Error('Commission supplement policy fixture missing');
    const beneficiary = await db.query<{ beneficiary_employee_id: string }>(
      `SELECT beneficiary_employee_id FROM commission_cases WHERE tenant_id=$1 AND sales_order_id=$2 LIMIT 1`,
      [company, graph.orderId],
    );
    expect(beneficiary.rows).toHaveLength(1);
    const beneficiaryEmployeeId = beneficiary.rows[0]?.beneficiary_employee_id;
    if (!beneficiaryEmployeeId) throw new Error('Commission beneficiary fixture missing');
    await setupRequest('/commission-supplements', owner.token, {
      salesOrderId: graph.orderId,
      beneficiaryEmployeeId,
      policyVersionId: supplementPolicyId,
      attributionPeriod: '2026-07',
      postingPeriod: '2026-08',
      reason: 'Synthetic restricted commission supplement read',
    });
    const supplementsResponse = await response('/commission-supplements', owner.token);
    expect(supplementsResponse.status).toBe(200);
    const supplementItems = (await supplementsResponse.json()) as {
      items: Record<string, unknown>[];
    };
    expect(supplementItems.items).toHaveLength(1);
    const supplementItem = supplementItems.items[0];
    if (!supplementItem) throw new Error('Commission supplement fixture missing');
    expect(Object.keys(supplementItem)).toEqual(['id']);
  });
});
