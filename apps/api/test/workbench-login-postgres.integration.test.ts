import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_BROWSER_SESSION } from '@kingturf/config';
import { assertTestDatabaseTarget, Database, migrate } from '@kingturf/database';
import { buildApp, type ApiApplication, type ApiResponse } from '../src/app.ts';
import { PostgresCredentialChangeAttemptStore } from '../src/credential-change-attempts.ts';
import { LoginRateLimiter } from '../src/middleware/login-rate-limit.ts';
import { applyWriteFence } from '../src/middleware/write-fence.ts';
import { PostgresEmployeeRepository, PostgresSecurityStore } from '../src/repositories.js';
import { AuthenticationService, PasswordHasher } from '../src/security.js';
import { PostgresWorkbenchIdentityStore } from '../src/workbench-identity-repositories.ts';
import { WorkbenchLoginService } from '../src/workbench-login.ts';
import { WorkbenchOidcClient, workbenchReturnPath } from '../src/workbench-oidc.ts';

const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('DATABASE_URL is required; workbench login tests may not be skipped');
assertTestDatabaseTarget(connectionString, process.env.NODE_ENV);

const ROOT = '/api/v1/auth/workbench';
const ORIGIN = DEFAULT_BROWSER_SESSION.trustedOrigins[0] ?? '';
const SESSION = DEFAULT_BROWSER_SESSION.sessionCookieName;
const CSRF = DEFAULT_BROWSER_SESSION.csrfCookieName;
const password = 'test-only original password';
const clientId = 'kingturf-erp';
const clientSecret = randomBytes(24).toString('base64url');

type Claims = Record<string, unknown>;
type Authorization = { nonce: string; challenge: string; sub: string };
type Jar = Map<string, string>;

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function issueToken(key: KeyObject, kid: string, claims: Claims, alg = 'RS256'): string {
  const body = `${encode({ alg, kid, typ: 'JWT' })}.${encode(claims)}`;
  return `${body}.${sign('sha256', Buffer.from(body), key).toString('base64url')}`;
}

/** A stand-in for id.cnjinhu.com on loopback. */
class IdentityProvider {
  public readonly codes = new Map<string, Authorization>();
  public claims: Claims = {};
  public alg = 'RS256';
  public signer: KeyObject;
  public kid = 'primary';
  public origin = '';
  public tokenRequests = 0;
  private readonly keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  private server: Server | undefined;

  public constructor() {
    this.signer = this.keys.privateKey;
  }
  public reset(): void {
    this.claims = {};
    this.alg = 'RS256';
    this.signer = this.keys.privateKey;
    this.kid = 'primary';
    this.tokenRequests = 0;
  }
  public async start(): Promise<void> {
    this.server = createServer((request, response) => {
      const reply = (status: number, value: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      if (request.url === '/.well-known/jwks') {
        const jwk = this.keys.publicKey.export({ format: 'jwk' });
        reply(200, { keys: [{ ...jwk, kid: 'primary', use: 'sig', alg: 'RS256' }] });
        return;
      }
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString()));
      request.on('end', () => {
        this.tokenRequests++;
        const form = new URLSearchParams(body);
        const code = form.get('code') ?? '';
        const granted = this.codes.get(code);
        this.codes.delete(code);
        const challenge = createHash('sha256')
          .update(form.get('code_verifier') ?? '')
          .digest('base64url');
        if (
          request.url !== '/api/login/oauth/access_token' ||
          form.get('client_secret') !== clientSecret ||
          granted?.challenge !== challenge
        ) {
          reply(400, { error: 'invalid_grant' });
          return;
        }
        const now = Math.floor(Date.now() / 1000);
        const claims = {
          iss: this.origin,
          aud: [clientId],
          sub: granted.sub,
          nonce: granted.nonce,
          iat: now,
          exp: now + 300,
          ...this.claims,
        };
        reply(200, { id_token: issueToken(this.signer, this.kid, claims, this.alg) });
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
  }
  public async stop(): Promise<void> {
    await new Promise((resolve) => this.server?.close(resolve));
  }
  /** The employee signs in at the provider; returns the callback query. */
  public approve(location: string, sub: string): { code: string; state: string } {
    const url = new URL(location);
    expect(url.origin + url.pathname).toBe(`${this.origin}/login/oauth/authorize`);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(location).not.toContain(clientSecret);
    const code = randomUUID();
    this.codes.set(code, {
      nonce: url.searchParams.get('nonce') ?? '',
      challenge: url.searchParams.get('code_challenge') ?? '',
      sub,
    });
    return { code, state: url.searchParams.get('state') ?? '' };
  }
}

describe('workbench sign-in against PostgreSQL', () => {
  const schema = `workbench_login_${randomUUID().replaceAll('-', '')}`;
  const provider = new IdentityProvider();
  const hasher = new PasswordHasher({
    saltBytes: 16,
    keyLength: 32,
    cost: 16384,
    blockSize: 8,
    parallelization: 1,
  });
  const session = { secret: randomBytes(32).toString('hex'), ttlSeconds: 3600, idleSeconds: 3600 };
  const companies = [randomUUID(), randomUUID()] as const;
  let admin: Database;
  let database: Database;
  let app: ApiApplication;
  let plain: ApiApplication;
  let passwordHash: string;
  let user: { employeeId: string; identityId: string; login: string };
  let sub: string;

  function apply(jar: Jar, response: ApiResponse): ApiResponse {
    const cookies = response.headers?.['set-cookie'] ?? [];
    for (const cookie of typeof cookies === 'string' ? [cookies] : cookies) {
      expect(cookie).toContain('Secure; SameSite=Lax');
      const [pair = ''] = cookie.split(';');
      const at = pair.indexOf('=');
      if (cookie.includes('Max-Age=0;')) jar.delete(pair.slice(0, at));
      else jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  }
  async function send(
    jar: Jar,
    method: string,
    pathname: string,
    options: {
      query?: Record<string, string>;
      body?: unknown;
      headers?: Record<string, string>;
      target?: ApiApplication;
      peer?: string;
    } = {},
  ): Promise<ApiResponse> {
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    return apply(
      jar,
      await (options.target ?? app).dispatch({
        method,
        pathname,
        peerAddress: options.peer ?? '127.0.0.1',
        query: options.query ?? {},
        hasQuery: options.query !== undefined,
        body: options.body,
        headers: { ...(cookie ? { cookie } : {}), ...options.headers },
      }),
    );
  }
  const location = (response: ApiResponse): string => {
    expect(response.statusCode).toBe(302);
    return response.headers?.location as string;
  };
  async function seed(company: string = companies[0]) {
    const employeeId = randomUUID();
    const identityId = randomUUID();
    const login = `wb-${employeeId}`;
    await database.query(
      'INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,(SELECT id FROM organizations WHERE parent_id=$2),$3,$3,$4)',
      [employeeId, company, employeeId, `${employeeId}@example.test`],
    );
    await database.query('INSERT INTO identities(id,employee_id,login_name) VALUES($1,$2,$3)', [
      identityId,
      employeeId,
      login,
    ]);
    await database.query(
      "INSERT INTO password_credentials(identity_id,algorithm,password_hash) VALUES($1,'scrypt',$2)",
      [identityId, passwordHash],
    );
    await database.query(
      'INSERT INTO organization_memberships(organization_id,employee_id) VALUES($1,$2)',
      [company, employeeId],
    );
    return { employeeId, identityId, login };
  }
  async function passwordLogin(login = user.login): Promise<Jar> {
    const jar: Jar = new Map();
    const proof = await send(jar, 'GET', '/api/v1/auth/login-context', {
      headers: { 'x-kingturf-session-intent': 'login' },
    });
    const response = await send(jar, 'POST', '/api/v1/auth/login', {
      body: { login, password },
      headers: {
        origin: ORIGIN,
        'x-kingturf-csrf': (proof.body as { csrfToken: string }).csrfToken,
      },
    });
    expect(response.statusCode).toBe(200);
    return jar;
  }
  const generation = async (jar: Jar) =>
    ((await send(jar, 'GET', '/api/v1/auth/session')).body as { generation: string }).generation;
  async function write(jar: Jar, method: string, pathname: string, body?: unknown) {
    return send(jar, method, pathname, {
      body,
      headers: {
        origin: ORIGIN,
        'x-kingturf-csrf': jar.get(CSRF) ?? '',
        'x-kingturf-session-generation': await generation(jar),
      },
    });
  }
  async function link(jar: Jar, subject = sub): Promise<string> {
    const begun = await write(jar, 'POST', `${ROOT}/link`, { currentPassword: password });
    expect(begun.statusCode).toBe(200);
    const url = (begun.body as { authorizationUrl: string }).authorizationUrl;
    const query = provider.approve(url, subject);
    return location(await send(jar, 'GET', `${ROOT}/callback`, { query }));
  }
  async function start(jar: Jar, returnTo?: string): Promise<{ code: string; state: string }> {
    const response = await send(jar, 'GET', `${ROOT}/start`, {
      query: returnTo === undefined ? {} : { returnTo },
    });
    return provider.approve(location(response), sub);
  }
  async function workbenchLogin(jar: Jar = new Map(), returnTo?: string): Promise<string> {
    const query = await start(jar, returnTo);
    return location(await send(jar, 'GET', `${ROOT}/callback`, { query }));
  }
  const sessionStatus = async (jar: Jar) =>
    (await send(jar, 'GET', '/api/v1/auth/session')).statusCode;
  const audits = async (action: string) =>
    (
      await database.query<{ metadata: unknown }>(
        'SELECT metadata FROM audit_events WHERE action=$1 AND target_id=$2',
        [action, user.identityId],
      )
    ).rows.map((row) => row.metadata);

  beforeAll(async () => {
    await provider.start();
    admin = new Database(connectionString);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const scoped = new URL(connectionString);
    scoped.searchParams.set('options', `-csearch_path=${schema}`);
    database = new Database(scoped.toString());
    await migrate(database);
    for (const [index, company] of companies.entries()) {
      await database.query(
        "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,$2,$2,'COMPANY')",
        [company, `WB-${String(index)}`],
      );
      await database.query(
        "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES(gen_random_uuid(),$1,$1,$2,$2,'TEAM')",
        [company, `WB-TEAM-${String(index)}`],
      );
    }
    passwordHash = await hasher.hash(password);
  }, 60_000);

  beforeEach(async () => {
    provider.reset();
    user = await seed();
    sub = `subject-${randomUUID()}`;
    const store = new PostgresSecurityStore(database);
    const attempts = new PostgresCredentialChangeAttemptStore(database);
    const dependencies = {
      auth: new AuthenticationService(store, hasher, session, store, undefined, attempts),
      organizations: {} as never,
      employees: new PostgresEmployeeRepository(database),
    };
    plain = buildApp(dependencies);
    app = buildApp({
      ...dependencies,
      workbenchLogin: new WorkbenchLoginService(
        new WorkbenchOidcClient({
          issuer: provider.origin,
          clientId,
          clientSecret,
          redirectUri: `http://127.0.0.1${ROOT}/callback`,
        }),
        new PostgresWorkbenchIdentityStore(database),
        store,
        hasher,
        session,
        attempts,
        new LoginRateLimiter(undefined, undefined, () => Promise.resolve()),
      ),
    });
  });

  afterAll(async () => {
    await database.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.close();
    await provider.stop();
  });

  it('is absent until configured', async () => {
    const jar: Jar = new Map();
    expect((await send(jar, 'GET', ROOT, { target: plain })).body).toEqual({ enabled: false });
    for (const path of ['start', 'callback'])
      expect((await send(jar, 'GET', `${ROOT}/${path}`, { target: plain })).statusCode).toBe(404);
    expect((await send(jar, 'GET', ROOT)).body).toEqual({ enabled: true });
    expect(await sessionStatus(jar)).toBe(401);
  });

  it('links an account, then signs in to a normal ERP session', async () => {
    const owner = await passwordLogin();
    expect(await link(owner)).toBe('/?workbench=linked');
    expect(await sessionStatus(owner)).toBe(200);
    expect(await audits('auth.workbench_link')).toEqual([{ issuer: provider.origin }]);

    const jar: Jar = new Map();
    expect(await workbenchLogin(jar, '/#/orders')).toBe('/#/orders');
    const response = await send(jar, 'GET', '/api/v1/auth/session');
    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({ employeeId: user.employeeId });
    expect(await audits('auth.login')).toContainEqual({ method: 'workbench' });
    // The new session satisfies the ordinary CSRF rules for writes.
    expect((await write(jar, 'POST', '/api/v1/auth/logout')).statusCode).toBe(204);
    expect(await sessionStatus(jar)).toBe(401);
    expect(await sessionStatus(owner)).toBe(200);
  });

  it('never creates an account or signs in an unlinked subject', async () => {
    const jar: Jar = new Map();
    expect(await workbenchLogin(jar)).toBe('/?workbench=unlinked');
    expect(jar.has(SESSION)).toBe(false);
  });

  it('requires the current password before linking', async () => {
    const jar = await passwordLogin();
    const response = await write(jar, 'POST', `${ROOT}/link`, { currentPassword: 'wrong one' });
    expect(response.statusCode).toBe(403);
    for (let attempt = 0; attempt < 4; attempt++)
      await write(jar, 'POST', `${ROOT}/link`, { currentPassword: 'wrong one' });
    const limited = await write(jar, 'POST', `${ROOT}/link`, { currentPassword: password });
    expect(limited.statusCode).toBe(429);
    const anonymous = await send(new Map(), 'POST', `${ROOT}/link`, {
      body: { currentPassword: password },
    });
    expect(anonymous.statusCode).toBe(401);
  });

  it('refuses to finish a link in any other session', async () => {
    const owner = await passwordLogin();
    const begun = await write(owner, 'POST', `${ROOT}/link`, { currentPassword: password });
    const query = provider.approve(
      (begun.body as { authorizationUrl: string }).authorizationUrl,
      sub,
    );
    const other = await passwordLogin((await seed()).login);
    other.set('__Host-kingturf-workbench', owner.get('__Host-kingturf-workbench') ?? '');
    expect(location(await send(other, 'GET', `${ROOT}/callback`, { query }))).toBe(
      '/?workbench=expired',
    );
    expect(await workbenchLogin()).toBe('/?workbench=unlinked');
  });

  it('keeps subjects and accounts one-to-one', async () => {
    const owner = await passwordLogin();
    expect(await link(owner)).toBe('/?workbench=linked');
    expect(await link(owner, `second-${sub}`)).toBe('/?workbench=taken');
    expect(await link(await passwordLogin((await seed(companies[1])).login))).toBe(
      '/?workbench=taken',
    );
  });

  it('stops signing in once unlinked', async () => {
    const owner = await passwordLogin();
    await link(owner);
    expect((await send(owner, 'GET', `${ROOT}/link`)).body).toMatchObject({
      enabled: true,
      linkedAt: expect.any(String) as string,
    });
    expect((await write(owner, 'DELETE', `${ROOT}/link`)).statusCode).toBe(204);
    expect(await audits('auth.workbench_unlink')).toHaveLength(1);
    expect(await workbenchLogin()).toBe('/?workbench=unlinked');
  });

  it('lets only an administrator of the same company remove a link', async () => {
    await link(await passwordLogin());
    const path = `/api/v1/identities/${user.identityId}/workbench-link`;
    const grant = async (company: string): Promise<Jar> => {
      const manager = await seed(company);
      const roleId = randomUUID();
      await database.query('INSERT INTO roles(id,organization_id,code,name) VALUES($1,$2,$3,$3)', [
        roleId,
        company,
        randomUUID(),
      ]);
      await database.query(
        "INSERT INTO role_permission_grants(role_id,permission_id,data_scopes) SELECT $1,id,ARRAY['COMPANY']::data_scope[] FROM permissions WHERE capability='identity:manage'",
        [roleId],
      );
      await database.query(
        'INSERT INTO employee_role_assignments(employee_id,role_id) VALUES($1,$2)',
        [manager.employeeId, roleId],
      );
      return passwordLogin(manager.login);
    };
    expect(
      (await write(await passwordLogin((await seed()).login), 'DELETE', path)).statusCode,
    ).toBe(403);
    expect((await write(await grant(companies[1]), 'DELETE', path)).statusCode).toBe(404);
    expect((await write(await grant(companies[0]), 'DELETE', path)).statusCode).toBe(204);
    expect(await workbenchLogin()).toBe('/?workbench=unlinked');
  });

  it.each([
    ['employee', 'UPDATE employees SET active=false WHERE id=$1', () => user.employeeId],
    ['identity', 'UPDATE identities SET active=false WHERE id=$1', () => user.identityId],
    [
      'membership',
      'UPDATE organization_memberships SET active=false WHERE employee_id=$1',
      () => user.employeeId,
    ],
  ])('refuses a linked but disabled %s', async (_name, sql, target) => {
    await link(await passwordLogin());
    await database.query(sql, [target()]);
    expect(await workbenchLogin()).toBe('/?workbench=unlinked');
  });

  it('ends a workbench session as soon as the account is disabled', async () => {
    await link(await passwordLogin());
    const jar: Jar = new Map();
    await workbenchLogin(jar);
    expect(await sessionStatus(jar)).toBe(200);
    await database.query('UPDATE identities SET active=false WHERE id=$1', [user.identityId]);
    expect(await sessionStatus(jar)).toBe(401);
  });

  it('refuses a locked account exactly as password login does, without clearing the lock', async () => {
    await link(await passwordLogin());
    const lock = async (seconds: number) =>
      database.query(
        'UPDATE identities SET failed_attempts=5,locked_until=now()+make_interval(secs=>$2) WHERE id=$1',
        [user.identityId, seconds],
      );
    await lock(900);
    const jar: Jar = new Map();
    expect(await workbenchLogin(jar)).toBe('/?workbench=limited');
    expect(jar.has(SESSION)).toBe(false);
    await expect(passwordLogin()).rejects.toThrow('401');
    expect(await audits('auth.rate_limited')).toContainEqual({
      reason: 'persistent_lockout',
      method: 'workbench',
    });
    const state = await database.query<{ failed_attempts: number; locked: boolean }>(
      'SELECT failed_attempts,locked_until>now() locked FROM identities WHERE id=$1',
      [user.identityId],
    );
    expect(state.rows[0]).toEqual({ failed_attempts: 5, locked: true });
    await lock(-1);
    expect(await workbenchLogin(jar)).toBe('/');
    expect(await sessionStatus(jar)).toBe(200);
  });

  it('keeps the forced password change in force', async () => {
    await link(await passwordLogin());
    await database.query(
      'UPDATE password_credentials SET must_change_password=true WHERE identity_id=$1',
      [user.identityId],
    );
    const jar: Jar = new Map();
    await workbenchLogin(jar);
    expect((await send(jar, 'GET', '/api/v1/auth/session')).body).toMatchObject({
      credentialState: 'MUST_CHANGE',
    });
    for (const path of [`${ROOT}/link`, '/api/v1/employees', '/api/v1/customers'])
      expect(await send(jar, 'GET', path)).toMatchObject({
        statusCode: 403,
        body: { error: { code: 'credential_must_change' } },
      });
    expect((await write(jar, 'DELETE', `${ROOT}/link`)).statusCode).toBe(403);
  });

  it.each<[string, Claims]>([
    ['issuer', { iss: 'https://evil.example' }],
    ['audience', { aud: ['someone-else'] }],
    ['authorized party', { aud: [clientId, 'other'], azp: 'other' }],
    ['expiry', { exp: Math.floor(Date.now() / 1000) - 600 }],
    ['missing expiry', { exp: undefined }],
    ['future issue time', { iat: Math.floor(Date.now() / 1000) + 600 }],
    ['nonce', { nonce: 'not-the-one' }],
    ['missing nonce', { nonce: undefined }],
    ['empty subject', { sub: '' }],
  ])('rejects an id_token with a bad %s', async (_name, claims) => {
    await link(await passwordLogin());
    provider.claims = claims;
    const jar: Jar = new Map();
    expect(await workbenchLogin(jar)).toBe('/?workbench=failed');
    expect(jar.has(SESSION)).toBe(false);
  });

  it('rejects a forged signature, an unknown key and another algorithm', async () => {
    await link(await passwordLogin());
    provider.signer = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    expect(await workbenchLogin()).toBe('/?workbench=failed');
    provider.reset();
    provider.kid = 'unknown';
    expect(await workbenchLogin()).toBe('/?workbench=failed');
    provider.reset();
    for (const alg of ['none', 'HS256']) {
      provider.alg = alg;
      expect(await workbenchLogin()).toBe('/?workbench=failed');
    }
  });

  it('requires the matching browser transaction and redeems it once', async () => {
    await link(await passwordLogin());
    provider.tokenRequests = 0;
    const query = await start(new Map());
    const callback = async (jar: Jar, values: Record<string, string>) =>
      location(await send(jar, 'GET', `${ROOT}/callback`, { query: values }));
    expect(await callback(new Map(), query)).toBe('/?workbench=expired');
    const jar: Jar = new Map();
    const mine = await start(jar);
    expect(await callback(new Map(jar), { ...mine, state: query.state })).toBe(
      '/?workbench=expired',
    );
    const tampered: Jar = new Map(
      [...jar].map(([name, value]) => [name, `${value.slice(0, -2)}AA`]),
    );
    expect(await callback(tampered, mine)).toBe('/?workbench=expired');
    expect(provider.tokenRequests).toBe(0);
    const replay: Jar = new Map(jar);
    expect(await callback(jar, mine)).toBe('/');
    expect(await callback(replay, mine)).toBe('/?workbench=failed');
    const declined: Jar = new Map();
    const { state } = await start(declined);
    expect(await callback(declined, { state, error: 'access_denied' })).toBe(
      '/?workbench=cancelled',
    );
  });

  it('limits repeated failures without blocking password login', async () => {
    await link(await passwordLogin());
    provider.claims = { nonce: 'bad' };
    for (let attempt = 0; attempt < 10; attempt++)
      expect(await workbenchLogin()).toBe('/?workbench=failed');
    expect(await workbenchLogin()).toBe('/?workbench=limited');
    expect(await sessionStatus(await passwordLogin())).toBe(200);
  });

  it("keeps one client's failures from limiting another client", async () => {
    await link(await passwordLogin());
    const attempt = async (peer: string): Promise<string> => {
      const jar: Jar = new Map();
      const response = await send(jar, 'GET', `${ROOT}/start`, { peer });
      const query = provider.approve(location(response), sub);
      return location(await send(jar, 'GET', `${ROOT}/callback`, { query, peer }));
    };
    provider.claims = { nonce: 'bad' };
    for (let count = 0; count < 10; count++)
      expect(await attempt('192.0.2.10')).toBe('/?workbench=failed');
    expect(await attempt('192.0.2.10')).toBe('/?workbench=limited');
    provider.claims = {};
    expect(await attempt('192.0.2.20')).toBe('/');
  });

  it('refuses the callback while the write fence is up', async () => {
    const fenced = applyWriteFence(app, true);
    const response = await send(new Map(), 'GET', `${ROOT}/callback`, { target: fenced });
    expect(response.statusCode).toBe(503);
  });

  it.each([
    ['/#/orders?x=1', '/#/orders?x=1'],
    ['/orders', '/orders'],
    ['', '/'],
    ['orders', '/'],
    ['//evil.example', '/'],
    ['/\\evil.example', '/'],
    ['/.//evil.example', '/'],
    ['/\t/evil.example', '/'],
    ['https://evil.example', '/'],
    ['/api/v1/auth/workbench/start', '/'],
  ])('keeps the return path on this site (%s)', (value, expected) => {
    expect(workbenchReturnPath(value)).toBe(expected);
  });
});
