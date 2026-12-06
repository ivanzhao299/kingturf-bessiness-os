import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

type TestSqlClient = Readonly<{
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<Readonly<{ rows: Record<string, unknown>[]; rowCount: number | null }>>;
}>;
type TestDatabase = TestSqlClient &
  Readonly<{
    transaction<T>(work: (tx: TestSqlClient) => Promise<T>): Promise<T>;
    close(): Promise<void>;
  }>;
type RecoveryApproval = Readonly<{
  approvalReference: string;
  approverId: string;
  operatorId: string;
  environment: string;
  tenantId: string;
  employeeId: string;
  identityId: string;
  login: string;
  identityVersion: number;
  releaseSha: string;
  approvedAt: string;
  expiresAt: string;
}>;

test.use({ trace: 'off', screenshot: 'off', video: 'off' });

const viewportFor = (
  value: string | undefined,
): Readonly<{ id: string; width: number; height: number }> | null => {
  if (value === 'desktop') return { id: 'desktop', width: 1440, height: 900 };
  if (value === 'mobile') return { id: 'mobile', width: 390, height: 844 };
  return null;
};

const accountArtifacts =
  (
    ids: Readonly<{
      companyId: string;
      teamId: string;
      employeeId: string;
      identityId: string;
      roleId: string;
    }>,
  ) =>
  async (database: TestDatabase): Promise<void> => {
    await database.transaction(async (tx) => {
      await tx.query(
        'DELETE FROM audit_events WHERE target_id=ANY($1::uuid[]) OR actor_id=$2 OR organization_id=$3',
        [[ids.identityId, ids.employeeId, ids.companyId], ids.employeeId, ids.companyId],
      );
      await tx.query('DELETE FROM sessions WHERE identity_id=$1', [ids.identityId]);
      await tx.query('DELETE FROM password_credentials WHERE identity_id=$1', [ids.identityId]);
      await tx.query('DELETE FROM identities WHERE id=$1', [ids.identityId]);
      await tx.query('DELETE FROM employee_role_assignments WHERE employee_id=$1', [
        ids.employeeId,
      ]);
      await tx.query('DELETE FROM role_permission_grants WHERE role_id=$1', [ids.roleId]);
      await tx.query('DELETE FROM roles WHERE id=$1', [ids.roleId]);
      await tx.query('DELETE FROM organization_memberships WHERE employee_id=$1', [ids.employeeId]);
      await tx.query('DELETE FROM employees WHERE id=$1', [ids.employeeId]);
      await tx.query('DELETE FROM organizations WHERE id=ANY($1::uuid[])', [
        [ids.teamId, ids.companyId],
      ]);
    });
  };

async function login(page: Page, loginName: string, password: string): Promise<void> {
  await page.getByPlaceholder('账号').fill(loginName);
  await page.getByPlaceholder('密码').fill(password);
  const response = page.waitForResponse(
    (candidate) =>
      new URL(candidate.url()).pathname === '/api/v1/auth/login' &&
      candidate.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '登录', exact: true }).click();
  expect((await response).ok()).toBeTruthy();
}

test('isolated sole-admin recovery in the desktop or mobile browser', async ({
  browser,
}, testInfo) => {
  test.skip(
    process.env.A1_OPERATOR_RECOVERY_TEST !== '1',
    'A1 recovery proof is explicitly opt-in',
  );
  const viewport = viewportFor(process.env.A1_OPERATOR_RECOVERY_VIEWPORT);
  test.skip(!viewport, 'Select one fresh isolated A1 viewport per run');
  if (!viewport) return;

  testInfo.setTimeout(90_000);
  const modulePath = (relativePath: string): string =>
    pathToFileURL(resolve(process.cwd(), relativePath)).href;
  const databasePackagePath = modulePath('packages/database/dist/index.js');
  const securityPath = modulePath('apps/api/src/security.ts');
  const repositoryPath = modulePath('apps/api/src/repositories.ts');
  const recoveryPath = modulePath('apps/api/src/operator-recovery.ts');
  const databaseModule = (await import(databasePackagePath)) as unknown as {
    assertTestDatabaseTarget(connection: string, nodeEnvironment?: string): void;
    Database: new (connection: string) => TestDatabase;
  };
  const securityModule = (await import(securityPath)) as unknown as {
    PasswordHasher: new (
      options: Readonly<{
        saltBytes: number;
        keyLength: number;
        cost: number;
        blockSize: number;
        parallelization: number;
      }>,
    ) => {
      hash(value: string): Promise<string>;
    };
  };
  const repositoryModule = (await import(repositoryPath)) as unknown as {
    PostgresSecurityStore: new (database: TestDatabase) => unknown;
  };
  const recoveryModule = (await import(recoveryPath)) as unknown as {
    SoleAdministratorRecoveryService: new (
      store: unknown,
      hasher: unknown,
      runtime: Readonly<{ environment: string; releaseSha: string }>,
    ) => {
      recover(
        approval: RecoveryApproval,
        password: string,
      ): Promise<Readonly<{ identityId: string; correlationId: string }>>;
    };
  };
  const { Database } = databaseModule;
  const { PasswordHasher } = securityModule;
  const { PostgresSecurityStore } = repositoryModule;
  const { SoleAdministratorRecoveryService } = recoveryModule;
  const connection = process.env.E2E_LOCAL_DATABASE_URL;
  const databaseName = process.env.A1_OPERATOR_RECOVERY_DATABASE;
  const releaseSha = process.env.A1_OPERATOR_RECOVERY_RELEASE_SHA;
  const baseUrl = process.env.KINGTURF_BASE_URL;
  if (!connection || !databaseName || !releaseSha || !baseUrl)
    throw new Error('A1 isolated runtime bindings are required');
  databaseModule.assertTestDatabaseTarget(connection, process.env.NODE_ENV);
  expect(databaseName).toMatch(/^kingturf_test_m0_[a-f0-9]{8}$/u);
  expect(new URL(connection).pathname.slice(1)).toBe(databaseName);
  expect(releaseSha).toMatch(/^[a-f0-9]{40}$/u);
  const origin = new URL(baseUrl);
  expect(origin.protocol).toBe('http:');
  expect(['127.0.0.1', 'localhost']).toContain(origin.hostname);
  const versionResponse = await fetch(new URL('/version', baseUrl));
  expect(versionResponse.ok).toBeTruthy();
  expect(await versionResponse.json()).toMatchObject({ sha: releaseSha, environment: 'test' });

  const database = new Database(connection);
  const ids = {
    companyId: randomUUID(),
    teamId: randomUUID(),
    employeeId: randomUUID(),
    identityId: randomUUID(),
    roleId: randomUUID(),
  };
  const loginName = `a1.${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const oldPassword = randomBytes(32).toString('base64url');
  const temporaryPassword = randomBytes(32).toString('base64url');
  const formalPassword = randomBytes(32).toString('base64url');
  const passwordOptions = {
    saltBytes: 16,
    keyLength: 32,
    cost: 16384,
    blockSize: 8,
    parallelization: 1,
  } as const;
  const hasher = new PasswordHasher(passwordOptions);
  const browserContext = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
  });

  try {
    const readOnly = await database.query(
      "SELECT current_setting('transaction_read_only') AS value",
    );
    expect(readOnly.rows[0]?.value).toBe('off');
    await database.query(
      "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,$2,'A1 synthetic recovery company','COMPANY')",
      [ids.companyId, `A1-${ids.companyId}`],
    );
    await database.query(
      "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES($1,$2,$2,$3,'A1 synthetic recovery team','TEAM')",
      [ids.teamId, ids.companyId, `A1-${ids.teamId}`],
    );
    await database.query(
      'INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,$4,$5,$6)',
      [
        ids.employeeId,
        ids.companyId,
        ids.teamId,
        `A1-${ids.employeeId}`,
        'A1 synthetic sole admin',
        `${ids.employeeId}@example.test`,
      ],
    );
    await database.query(
      'INSERT INTO organization_memberships(organization_id,employee_id) VALUES($1,$2)',
      [ids.companyId, ids.employeeId],
    );
    await database.query('INSERT INTO identities(id,employee_id,login_name) VALUES($1,$2,$3)', [
      ids.identityId,
      ids.employeeId,
      loginName,
    ]);
    await database.query(
      "INSERT INTO password_credentials(identity_id,algorithm,password_hash) VALUES($1,'scrypt',$2)",
      [ids.identityId, await hasher.hash(oldPassword)],
    );
    await database.query(
      "INSERT INTO roles(id,organization_id,code,name) VALUES($1,$2,'SYSTEM_ADMIN','A1 synthetic system admin')",
      [ids.roleId, ids.companyId],
    );
    await database.query(
      'INSERT INTO employee_role_assignments(employee_id,role_id) VALUES($1,$2)',
      [ids.employeeId, ids.roleId],
    );
    await database.query(
      "INSERT INTO role_permission_grants(role_id,permission_id,data_scopes) SELECT $1,id,ARRAY['COMPANY']::data_scope[] FROM permissions WHERE capability='authorization:manage'",
      [ids.roleId],
    );
    const initial = await database.query('SELECT version FROM identities WHERE id=$1', [
      ids.identityId,
    ]);
    const identityVersion = initial.rows[0]?.version;
    if (typeof identityVersion !== 'number') throw new Error('Synthetic identity setup failed');

    let page = await browserContext.newPage();
    await page.goto('/');
    await login(page, loginName, oldPassword);
    await expect(page.getByTestId('kt-profile-menu')).toBeVisible();
    expect(new URL(page.url()).origin).toBe(origin.origin);
    const oldCookies = await browserContext.cookies();
    expect(oldCookies.length).toBeGreaterThan(0);
    await browserContext.close();

    const now = new Date();
    const approval = {
      approvalReference: `synthetic-a1-${randomUUID()}`,
      approverId: randomUUID(),
      operatorId: randomUUID(),
      environment: 'test',
      tenantId: ids.companyId,
      employeeId: ids.employeeId,
      identityId: ids.identityId,
      login: loginName,
      identityVersion,
      releaseSha,
      approvedAt: new Date(now.getTime() - 60_000).toISOString(),
      expiresAt: new Date(now.getTime() + 10 * 60_000).toISOString(),
    } as const;
    const service = new SoleAdministratorRecoveryService(
      new PostgresSecurityStore(database),
      hasher,
      { environment: 'test', releaseSha },
    );
    const receipt = await service.recover(approval, temporaryPassword);
    expect(receipt.identityId).toBe(ids.identityId);

    const oldSessionProbe = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
    });
    try {
      await oldSessionProbe.addCookies(oldCookies);
      const probePage = await oldSessionProbe.newPage();
      await probePage.goto('/');
      await expect(probePage.getByPlaceholder('账号')).toBeVisible();
    } finally {
      await oldSessionProbe.close();
    }

    const freshContext = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
    });
    try {
      page = await freshContext.newPage();
      await page.goto('/');
      await login(page, loginName, temporaryPassword);
      await expect(page.getByRole('heading', { name: '首次登录请修改密码' })).toBeVisible();
      await page.getByLabel('临时密码', { exact: true }).fill(temporaryPassword);
      await page.getByLabel('新密码', { exact: true }).fill(formalPassword);
      await page.getByLabel('确认新密码', { exact: true }).fill(formalPassword);
      await page.getByRole('button', { name: '更新密码', exact: true }).click();
      await expect(page.getByRole('status')).toContainText('密码已更新');
      await page.getByRole('button', { name: '使用新密码重新登录', exact: true }).click();
      await expect(page.getByPlaceholder('账号')).toBeVisible();
      await login(page, loginName, formalPassword);
      await expect(page.getByTestId('kt-profile-menu')).toBeVisible();
    } finally {
      await freshContext.close();
    }
  } finally {
    if (browserContext.pages().length) await browserContext.close();
    await accountArtifacts(ids)(database).catch(() => undefined);
    await database.close();
  }
});
