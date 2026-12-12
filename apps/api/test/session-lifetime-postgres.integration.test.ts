import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseEnvironment } from '@kingturf/config';
import { assertTestDatabaseTarget, Database, migrate } from '@kingturf/database';
import { PostgresCredentialChangeAttemptStore } from '../src/credential-change-attempts.ts';
import { PostgresSecurityStore } from '../src/repositories.js';
import { AuthenticationService, PasswordHasher } from '../src/security.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('DATABASE_URL is required; session lifetime tests may not be skipped');
assertTestDatabaseTarget(connectionString, process.env.NODE_ENV);

const THIRTY_DAYS = 2_592_000;
const password = 'test-only original password';
const replacement = 'R8!uC5#k🪴晨海丘冰木风';
const compose = readFileSync(
  new URL('../../../infra/docker/compose.production.yaml', import.meta.url),
  'utf8',
);

/** The value the API container receives when .env.production does not override it. */
function productionDefault(name: string): string | undefined {
  return new RegExp(`^ {6}${name}: \\$\\{${name}:-([^}]*)\\}$`, 'mu').exec(compose)?.[1];
}

const secret = randomBytes(32).toString('hex');
const production = parseEnvironment({
  NODE_ENV: 'test',
  DATABASE_URL: connectionString,
  API_HOST: '127.0.0.1',
  API_PORT: '3000',
  SESSION_SECRET: secret,
  SESSION_TTL_SECONDS: productionDefault('SESSION_TTL_SECONDS'),
  SESSION_IDLE_WINDOW_SECONDS: productionDefault('SESSION_IDLE_WINDOW_SECONDS'),
  PASSWORD_SALT_BYTES: '16',
  PASSWORD_KEY_LENGTH: '32',
  PASSWORD_SCRYPT_COST: '16384',
  PASSWORD_SCRYPT_BLOCK_SIZE: '8',
  PASSWORD_SCRYPT_PARALLELIZATION: '1',
  ATTACHMENT_STORAGE_ADAPTER: 'local',
  ATTACHMENT_LOCAL_DIRECTORY: '/tmp/kingturf-session-lifetime',
});

describe('production session lifetime', () => {
  it('keeps absolute, idle and cookie lifetimes at 30 days', () => {
    expect(production.session.ttlSeconds).toBe(THIRTY_DAYS);
    expect(production.session.idleSeconds).toBe(THIRTY_DAYS);
    expect(production.browserSession.maxAgeSeconds).toBe(THIRTY_DAYS);
  });
});

describe('30-day sessions against PostgreSQL', () => {
  const schema = `session_lifetime_${randomUUID().replaceAll('-', '')}`;
  const hasher = new PasswordHasher(production.password);
  const companyId = randomUUID();
  const teamId = randomUUID();
  let admin: Database;
  let database: Database;
  let auth: AuthenticationService;
  let passwordHash: string;
  let employeeId: string;
  let identityId: string;
  let login: string;
  let token: string;

  async function signIn(secretValue = password): Promise<string> {
    const session = await auth.login(login, secretValue, randomUUID());
    if (!session) throw new Error('Expected login to succeed');
    return session.token;
  }
  const alive = async (value = token): Promise<boolean> =>
    (await auth.authenticate(value)) !== null;

  beforeAll(async () => {
    admin = new Database(connectionString);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const scoped = new URL(connectionString);
    scoped.searchParams.set('options', `-csearch_path=${schema}`);
    database = new Database(scoped.toString());
    await migrate(database);
    await database.query(
      "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'LIFETIME','Company','COMPANY')",
      [companyId],
    );
    await database.query(
      "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES($1,$2,$2,'LIFETIME-TEAM','Team','TEAM')",
      [teamId, companyId],
    );
    passwordHash = await hasher.hash(password);
    const store = new PostgresSecurityStore(database);
    auth = new AuthenticationService(
      store,
      hasher,
      production.session,
      store,
      undefined,
      new PostgresCredentialChangeAttemptStore(database),
    );
  }, 60_000);

  beforeEach(async () => {
    employeeId = randomUUID();
    identityId = randomUUID();
    login = `lifetime-${employeeId}`;
    await database.query(
      'INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,$4,$4,$5)',
      [employeeId, companyId, teamId, employeeId, `${employeeId}@example.test`],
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
      [companyId, employeeId],
    );
    token = await signIn();
  });

  afterAll(async () => {
    await database.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.close();
  });

  it('issues a session expiring 30 days after login', async () => {
    const rows = await database.query<{ seconds: string }>(
      'SELECT extract(epoch FROM expires_at-created_at) seconds FROM sessions WHERE identity_id=$1',
      [identityId],
    );
    expect(Math.abs(Number(rows.rows[0]?.seconds) - THIRTY_DAYS)).toBeLessThan(60);
  });

  it('survives 29 idle days and ends after the 30th', async () => {
    await database.query(
      "UPDATE sessions SET last_seen_at=now()-interval '29 days' WHERE identity_id=$1",
      [identityId],
    );
    expect(await alive()).toBe(true);
    await database.query(
      "UPDATE sessions SET last_seen_at=now()-interval '30 days 1 minute' WHERE identity_id=$1",
      [identityId],
    );
    expect(await alive()).toBe(false);
  });

  it('ends at the absolute deadline even when recently used', async () => {
    await database.query(
      "UPDATE sessions SET expires_at=now()-interval '1 second' WHERE identity_id=$1",
      [identityId],
    );
    expect(await alive()).toBe(false);
  });

  it.each([
    ['employee', 'UPDATE employees SET active=false WHERE id=$1', () => employeeId],
    ['login identity', 'UPDATE identities SET active=false WHERE id=$1', () => identityId],
    [
      'membership',
      'UPDATE organization_memberships SET active=false WHERE employee_id=$1',
      () => employeeId,
    ],
  ])('rejects a live session as soon as the %s is disabled', async (_name, sql, target) => {
    expect(await alive()).toBe(true);
    await database.query(sql, [target()]);
    expect(await alive()).toBe(false);
  });

  it('ends every device as soon as the password changes', async () => {
    const otherDevice = await signIn();
    const context = await auth.authenticate(token);
    if (!context) throw new Error('Expected a live session');
    await auth.changePassword(context, password, replacement, token, randomUUID());
    expect(await alive()).toBe(false);
    expect(await alive(otherDevice)).toBe(false);
    expect(await alive(await signIn(replacement))).toBe(true);
  });
});
