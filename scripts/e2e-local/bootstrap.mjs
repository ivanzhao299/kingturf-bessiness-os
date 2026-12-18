// 自举合成全权限账号到专用库（在宿主机执行；与 scripts/e2e-docker/fixture.mjs 的 seedUser(null)
// 同一建模）。登录名沿用 scripts/seed_p1_demo.mjs 与 tests/e2e/p1-demo.spec.ts 的默认值。
// 口令随机生成，只写入 E2E_LOCAL_CREDS_FILE（0600，缺省在仓库之外），绝不回显。
// 用法：DATABASE_URL=<专用库> node --experimental-transform-types scripts/e2e-local/bootstrap.mjs
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { expectedJourneyDatabase } from './mvp-seeds/suite-id.mjs';
import { dirname } from 'node:path';
import { assertDedicatedUrl, dedicatedUrl } from './db-target.mjs';

// apps/api/src/security.ts 含需要转换的 TypeScript 语法，故本脚本须以
// --experimental-transform-types 启动（与 apps/api/src/server.ts 相同）。
const { Database } = await import(new URL('../../packages/database/src/index.ts', import.meta.url));
const { PasswordHasher } = await import(new URL('../../apps/api/src/security.ts', import.meta.url));

export const DEFAULT_CREDS_FILE = '/tmp/kingturf-e2e-local/creds.json';
export const SYNTHETIC_ACCOUNTS = Object.freeze([
  {
    key: 'admin',
    roleKey: 'KT_TEST_ADMIN',
    roleCode: 'SYSTEM_ADMIN',
    login: 'admin',
    displayName: '本地 e2e 管理员',
  },
  {
    key: 'approver',
    roleKey: 'KT_EMPLOYEE_READER',
    login: 'credit.approver',
    displayName: '本地 e2e 治理只读',
    permissions: ['employee:read'],
  },
  {
    key: 'creditApprover',
    roleKey: 'KT_CREDIT_APPROVER',
    roleTemplateCode: 'KT_CREDIT_APPROVER',
    login: 'mvp.demo.credit.approver',
    displayName: '本地 e2e 演示信用审批',
  },
  {
    key: 'manufacturingCostApprover',
    roleKey: 'KT_MANUFACTURING_COST_APPROVER',
    roleTemplateCode: 'KT_MANUFACTURING_COST_APPROVER',
    login: 'mvp.demo.manufacturing.cost.approver',
    displayName: '本地 e2e 演示成本审批',
  },
]);

export async function bootstrapAccounts(connectionString) {
  // 与自举目标保持同一硬闸：DATABASE_URL 必须就是本工具的专用库，拒绝任何其它目标。
  const target = new URL(assertDedicatedUrl(connectionString));
  target.search = '';
  target.hash = '';
  assert.equal(
    target.href,
    dedicatedUrl(),
    'DATABASE_URL must be the dedicated database derived from E2E_LOCAL_ADMIN_DATABASE_URL',
  );
  const database = new Database(connectionString);
  try {
    const existing = await database.query('SELECT count(*)::int AS n FROM identities');
    assert.equal(
      existing.rows[0].n,
      0,
      'dedicated database already has identities; refusing to seed into it (use a fresh database)',
    );
    const hasher = new PasswordHasher({
      saltBytes: 16,
      keyLength: 32,
      cost: 16384,
      blockSize: 8,
      parallelization: 1,
    });
    const companyId = randomUUID();
    await database.query(
      "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,$2,'金特夫草坪（本地 e2e）','COMPANY')",
      [companyId, process.env.E2E_LOCAL_MVP_JOURNEYS === '1' ? 'KINGTURF-PROD' : randomUUID()],
    );
    const accounts = {};
    for (const account of SYNTHETIC_ACCOUNTS) {
      accounts[account.key] = await seedUser(database, hasher, companyId, account);
    }
    if (process.env.E2E_LOCAL_FIELD_QUOTE_PILOT === '1') {
      for (const [key, roleTemplateCode] of Object.entries({
        engineer: 'KT_SOLUTION_ENGINEER',
        cost: 'KT_COST_ANALYST',
        policy: 'KT_SALES_POLICY_ADMIN',
        editor: 'KT_QUOTE_EDITOR',
        outside: 'KT_QUOTE_EDITOR',
        approval: 'KT_QUOTE_APPROVER',
        issuer: 'KT_QUOTE_ISSUER',
        credit: 'KT_CREDIT_ANALYST',
        contract: 'KT_CONTRACT_SPECIALIST',
        order: 'KT_ORDER_OPERATOR',
      })) {
        accounts['field_' + key] = await seedUser(database, hasher, companyId, {
          roleKey: 'FIELD_' + key,
          roleTemplateCode,
          login: 'field.pilot.' + key,
          displayName: '场地试点验收 ' + key,
        });
      }
    }
    const governanceWorkflowAcceptance =
      process.env.E2E_LOCAL_MVP_ACCEPTANCE === '1' && process.env.E2E_LOCAL_MVP_JOURNEYS !== '1';
    if (process.env.E2E_LOCAL_GOVERNANCE === '1') {
      if (governanceWorkflowAcceptance)
        accounts.workflowClerk = await seedUser(database, hasher, companyId, {
          roleKey: 'KT_WORKFLOW_CLERK',
          login: 'workflow.clerk',
          displayName: '本地 e2e 工作流经办',
          permissions: ['workflow:start'],
        });
      for (const [key, permissions] of Object.entries({
        tasks: ['workflow:decide'],
        taskAction: ['workflow:decide'],
        workflow: ['workflow:read'],
        events: ['event:operate'],
        settings: ['tenant-setting:read'],
        notices: ['notification:read', 'notification:manage'],
        field: ['authorization:read'],
      })) {
        accounts[key] = await seedUser(database, hasher, companyId, {
          roleKey: `KT_GOV_${key.toUpperCase()}`,
          login: 'gov.' + key.toLowerCase(),
          displayName: '治理验收 ' + key,
          permissions,
        });
        if (key === 'field')
          await database.query(
            "UPDATE role_permission_grants SET field_allowlist=ARRAY['id','employeeNumber'] WHERE role_id IN (SELECT a.role_id FROM employee_role_assignments a JOIN identities i ON i.employee_id=a.employee_id WHERE i.login_name=$1)",
            [accounts[key].login],
          );
      }
      const secondCompany = randomUUID();
      await database.query(
        "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'GOV-OTHER-COMPANY','合成第二租户','COMPANY')",
        [secondCompany],
      );
      accounts.other = await seedUser(database, hasher, secondCompany, {
        roleKey: 'KT_OTHER_TENANT_READER',
        login: 'gov.other',
        displayName: '第二租户目录只读',
        permissions: ['employee:read', 'identity:read'],
      });
    }
    const suiteId = process.env.MVP_JOURNEY_SUITE_ID ?? 'mvp-full';
    const viewport = process.env.MVP_JOURNEY_VIEWPORT;
    if (process.env.E2E_LOCAL_MVP_JOURNEYS === '1') {
      assert.equal(
        process.env.E2E_LOCAL_MVP_ACCEPTANCE,
        '1',
        'journey fixture creation requires explicit MVP acceptance mode',
      );
      assert.equal(
        process.env.E2E_LOCAL_GOVERNANCE,
        '1',
        'journey fixture creation requires the isolated governance account set',
      );
      const manifest = JSON.parse(
        await readFile(new URL('../../scripts/mvp-journey/manifest.json', import.meta.url), 'utf8'),
      );
      const databaseName = target.pathname.slice(1);
      const expectedDatabase = expectedJourneyDatabase(
        suiteId,
        viewport,
        process.env.E2E_LOCAL_DATABASE,
      );
      assert.ok(
        databaseName === expectedDatabase,
        `journey fixture creation requires an exclusive disposable database for ${suiteId}`,
      );
      const requiredRoles = manifest.suites?.[suiteId]?.roles;
      assert.ok(
        Array.isArray(requiredRoles) && requiredRoles.length > 0,
        `MVP role roster for ${suiteId} is empty`,
      );
      if (suiteId === 'account-self-service') {
        const availableRoles = new Set(Object.values(accounts).map((account) => account.roleKey));
        const preseededRoles = requiredRoles.filter(
          (roleKey) => !['KT_ACCOUNT_RESET_TARGET', 'KT_ACCOUNT_CHANGE_TARGET'].includes(roleKey),
        );
        assert.deepEqual(
          preseededRoles.filter((roleKey) => !availableRoles.has(roleKey)),
          [],
          'account self-service suite must have its administrator and limited reader preprovisioned',
        );
      } else {
        const templates = await database.query(
          'SELECT code FROM atomic_role_templates ORDER BY code',
        );
        const availableRoles = new Set(templates.rows.map((row) => row.code));
        const missingRoles = requiredRoles.filter((roleKey) => !availableRoles.has(roleKey));
        assert.deepEqual(
          missingRoles,
          [],
          'MVP role catalog is missing required least-privilege templates',
        );
        for (const roleKey of requiredRoles) {
          const existing = Object.values(accounts).find((account) => account.roleKey === roleKey);
          accounts[roleKey] =
            existing ??
            (await seedUser(database, hasher, companyId, {
              roleKey,
              roleTemplateCode: roleKey,
              login: `mvp.${roleKey.toLowerCase()}`,
              displayName: `MVP合成岗位 ${roleKey}`,
            }));
        }
      }
    }
    if (process.env.E2E_LOCAL_MVP_ACCEPTANCE === '1') {
      assert.equal(
        process.env.E2E_LOCAL_GOVERNANCE,
        '1',
        'MVP acceptance requires governance accounts',
      );
      assert.ok(
        target.pathname.slice(1) === process.env.E2E_LOCAL_DATABASE ||
          /^kingturf_test_m0_[a-f0-9]{8}$/u.test(target.pathname.slice(1)),
        'MVP acceptance requires an isolated disposable database',
      );
      const fixtures =
        suiteId === 'account-self-service' ? [] : ['governance-people.sql', 'governance-reads.sql'];
      if (governanceWorkflowAcceptance) fixtures.push('governance-workflow.sql');
      for (const fixture of fixtures) {
        const sql = await readFile(
          new URL(`../../tests/e2e/fixtures/${fixture}`, import.meta.url),
          'utf8',
        );
        await database.query(sql);
      }
    }
    return { companyId, accounts, fixtures: {} };
  } finally {
    await database.close();
  }
}

async function seedUser(database, hasher, companyId, account) {
  const teamId = randomUUID();
  await database.query(
    "INSERT INTO organizations(id,owner_organization_id,parent_id,code,name,organization_type) VALUES($1,$2,$2,$3,'本地 e2e 组','TEAM')",
    [teamId, companyId, randomUUID()],
  );
  const employeeId = randomUUID();
  const roleId = randomUUID();
  const identityId = randomUUID();
  const password = randomBytes(24).toString('base64url');
  const hash = await hasher.hash(password);
  await database.query(
    'INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,$4,$5,$6)',
    [
      employeeId,
      companyId,
      teamId,
      `E2E-${randomUUID().slice(0, 8)}`,
      account.displayName,
      `${employeeId}@example.test`,
    ],
  );
  await database.query('INSERT INTO identities(id,employee_id,login_name) VALUES($1,$2,$3)', [
    identityId,
    employeeId,
    account.login,
  ]);
  await database.query(
    "INSERT INTO password_credentials(identity_id,algorithm,password_hash,must_change_password) VALUES($1,'scrypt',$2,false)",
    [identityId, hash],
  );
  await database.query(
    'INSERT INTO organization_memberships(organization_id,employee_id) VALUES($1,$2)',
    [companyId, employeeId],
  );
  await database.query(
    "INSERT INTO roles(id,organization_id,code,name) VALUES($1,$2,$3,'本地 e2e 全权限')",
    [roleId, companyId, account.roleCode ?? `E2E-LOCAL-${randomUUID().slice(0, 8)}`],
  );
  await database.query('INSERT INTO employee_role_assignments(employee_id,role_id) VALUES($1,$2)', [
    employeeId,
    roleId,
  ]);
  const granted = account.roleTemplateCode
    ? await database.query(
        "INSERT INTO role_permission_grants(role_id,permission_id,data_scopes) SELECT $1,permission_id,ARRAY['COMPANY']::data_scope[] FROM atomic_role_template_permissions WHERE role_code=$2 RETURNING 1",
        [roleId, account.roleTemplateCode],
      )
    : await database.query(
        "INSERT INTO role_permission_grants(role_id,permission_id,data_scopes) SELECT $1,id,ARRAY['COMPANY']::data_scope[] FROM permissions WHERE ($2::text[] IS NULL OR capability=ANY($2)) RETURNING 1",
        [roleId, account.permissions ?? null],
      );
  if (account.roleTemplateCode) {
    const expected = await database.query(
      'SELECT count(*)::int AS count FROM atomic_role_template_permissions WHERE role_code=$1',
      [account.roleTemplateCode],
    );
    assert.ok(
      expected.rows[0].count > 0,
      `${account.roleTemplateCode} has no least-privilege grants`,
    );
    assert.equal(
      granted.rowCount,
      expected.rows[0].count,
      `${account.roleTemplateCode} did not receive its exact catalog permissions`,
    );
  }
  return {
    ...(account.roleKey ? { roleKey: account.roleKey } : {}),
    login: account.login,
    password,
    employeeId,
    companyId,
    teamId,
    permissions: granted.rowCount,
  };
}

export function writeCredentials(file, accounts) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // 先写同目录临时文件再改名，保证已有同名文件时最终权限仍是 0600。
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(accounts), { mode: 0o600, flag: 'wx' });
  chmodSync(temporary, 0o600);
  renameSync(temporary, file);
}

async function main() {
  const file = process.env.E2E_LOCAL_CREDS_FILE ?? DEFAULT_CREDS_FILE;
  const { accounts, fixtures } = await bootstrapAccounts(process.env.DATABASE_URL ?? '');
  const credentials = Object.fromEntries(
    Object.entries(accounts).map(([key, account]) => [
      key,
      Object.fromEntries(
        Object.entries(account).filter(
          ([field]) => !['employeeId', 'companyId', 'teamId'].includes(field),
        ),
      ),
    ]),
  );
  credentials.__journeyActorEmployees = Object.fromEntries(
    Object.values(accounts)
      .filter((account) => account.roleKey && account.employeeId)
      .map((account) => [account.roleKey, account.employeeId]),
  );
  credentials.__journeyFixtures = fixtures;
  writeCredentials(file, credentials);
  console.log(
    JSON.stringify({
      event: 'accounts-bootstrapped',
      file,
      logins: SYNTHETIC_ACCOUNTS.map((account) => account.login),
      permissions: accounts.admin.permissions,
    }),
  );
}

if (process.argv[1] === new URL(import.meta.url).pathname)
  main().catch((error) => {
    console.error(`bootstrap: ${error.message}`);
    process.exitCode = 1;
  });
