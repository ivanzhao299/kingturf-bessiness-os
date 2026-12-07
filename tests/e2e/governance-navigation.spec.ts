import { randomBytes } from 'node:crypto';
import { expect, test, type Page, type Locator } from '@playwright/test';
const routes = [
  'organization',
  'identity',
  'audit',
  'master-data',
  'numbering',
  'rules',
  'workflow',
  'notifications',
  'system',
];
async function enter(page: Page, width: number, role = 'admin') {
  expect(new URL(process.env.KINGTURF_BASE_URL ?? '').hostname).toBe('127.0.0.1');
  const password =
    process.env[
      role === 'admin' ? 'KINGTURF_ADMIN_PASSWORD' : 'KINGTURF_GOV_' + role.toUpperCase()
    ];
  if (!password) throw new Error('Governance test fixture required');
  await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
  await page.goto('/');
  await page.getByPlaceholder('账号').fill(role === 'admin' ? 'admin' : 'gov.' + role);
  await page.getByPlaceholder('密码').fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByPlaceholder('密码')).toHaveCount(0);
}
const openCommand = async (host: Locator, label: string) => {
  await host.getByRole('button', { name: label, exact: true }).click();
  const form = host
    .locator('form')
    .filter({ has: host.page().getByRole('heading', { name: label, exact: true }) });
  await expect(form).toBeVisible();
  return form;
};
async function save(page: Page, form: Locator, label: string, path: string, method: string) {
  const check = form.locator('[data-confirmation]');
  if (await check.count()) await check.check();
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === path && r.request().method() === method,
  );
  await form.getByRole('button', { name: label, exact: true }).click();
  const r = await response;
  expect(r.status(), label).toBeLessThan(300);
}
for (const width of [1440, 390]) {
  test('management navigation and delegated commands ' + String(width), async ({ page }) => {
    test.setTimeout(80000);
    await enter(page, width);
    page.on('dialog', async (d) => {
      await d.accept();
    });
    const reads: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'GET') reads.push(new URL(r.url()).pathname);
    });
    await page.goto('/#/governance');
    await expect(page.getByRole('heading', { name: '人员与访问' })).toBeVisible();
    for (const title of ['业务配置', '平台设置', '审计与运行'])
      await expect(page.getByRole('heading', { name: title })).toBeVisible();
    expect(reads).not.toContain('/api/v1/user-access-profiles');
    expect(reads).not.toContain('/api/v1/rules');
    await page.getByRole('link', { name: '进入组织与员工', exact: true }).click();
    await expect(page.getByTestId('kt-org-page')).toBeVisible();
    for (const name of routes) {
      await page.goto('/#/governance/' + name);
      await expect(page.locator('[data-route-view="governance/' + name + '"]')).toBeVisible();
    }
    await page.goto('/#/governance/organization');
    const org = page.getByTestId('kt-org-page');
    const code = 'GOVNAV' + String(width) + randomBytes(2).toString('hex').toUpperCase();
    const create = await openCommand(org, '新建组织');
    await create.getByLabel('组织编码').fill(code);
    await create.getByLabel('组织名称').fill(code);
    await save(page, create, '新建组织', '/api/v1/organizations', 'POST');
    await org.getByTestId('kt-org-select').filter({ hasText: code }).click();
    const rename = await openCommand(org, '更新组织');
    await rename.getByLabel('组织名称').fill(code + '更名');
    await rename.getByRole('button', { name: '更新组织' }).click();
    await expect(org.getByTestId('kt-org-select').filter({ hasText: code + '更名' })).toBeVisible();
    await page.goto('/#/governance/identity');
    const identity = page.locator('[data-route-view="governance/identity"]');
    await identity.getByRole('button', { name: '角色与权限' }).click();
    const newRole = await openCommand(identity, '新建角色');
    await newRole.getByLabel('角色编码').fill(code);
    await newRole.getByLabel('角色名称').fill(code);
    await save(page, newRole, '新建角色', '/api/v1/roles', 'POST');
    const target = identity
      .locator('tr')
      .filter({ hasText: code })
      .getByRole('button', { name: '角色权限' });
    await target.focus();
    await target.press('Enter');
    const drawer = page.getByRole('dialog');
    const grant = await openCommand(drawer, '授予角色能力');
    await grant.getByRole('searchbox', { name: '搜索能力' }).fill('查看员工');
    await grant.getByRole('checkbox', { name: '查看员工 employee:read', exact: true }).check();
    await grant.getByRole('combobox', { name: '数据范围', exact: true }).selectOption('SELF');
    await grant.getByLabel('字段限制').selectOption('limited');
    await grant.getByLabel('查看员工的字段').fill('id,employeeNumber');
    await grant.getByRole('button', { name: '核对授权' }).click();
    await save(page, drawer, '确认授予 1 项能力', '/api/v1/grants/batch', 'POST');
    await expect(drawer).toContainText('本人 · 字段限制：employeeNumber、id');
    await drawer.getByRole('button', { name: '撤销角色能力' }).click();
    await save(page, drawer, '确认撤销', '/api/v1/grants', 'DELETE');
    await expect(drawer).toContainText('此角色暂无授权');
    await page.keyboard.press('Escape');
    await expect(target).toBeFocused();
    await identity.getByRole('button', { name: '登录账号', exact: true }).click();
    const login = width === 390 ? 'GOV-002' : 'GOV-001';
    await identity.getByRole('searchbox', { name: '账号查询' }).fill(login);
    await identity.getByRole('button', { name: '查询', exact: true }).click();
    await identity
      .locator('tr')
      .filter({ hasText: login })
      .first()
      .getByRole('button', { name: '访问详情' })
      .click();
    const scope = await openCommand(drawer, '配置用户数据范围');
    await scope.locator('[name="permissionId"]').selectOption({ label: 'employee:read' });
    await scope.locator('[name="scope"]').selectOption('SELF');
    await save(page, scope, '配置用户数据范围', '/api/v1/scope-grants', 'POST');
    await expect(drawer).toContainText('employee:read · SELF');
    const remove = await openCommand(drawer, '撤销用户数据范围');
    await remove.locator('select').selectOption({ index: 1 });
    const removed = page.waitForResponse(
      (r) => r.url().includes('/scope-grants/') && r.request().method() === 'DELETE',
    );
    await remove.locator('[data-confirmation]').check();
    await remove.getByRole('button', { name: '撤销用户数据范围' }).click();
    expect((await removed).ok()).toBe(true);
    const reset = await openCommand(drawer, '重置登录凭据');
    await reset.locator('input[type=password]').fill(randomBytes(24).toString('base64url'));
    const saved = page.waitForResponse(
      (r) => r.url().endsWith('/identity') && r.request().method() === 'PUT',
    );
    await reset.getByRole('button', { name: '重置登录凭据' }).click();
    expect((await saved).ok()).toBe(true);
  });
  test('legacy task and settings deep links ' + String(width), async ({ browser }) => {
    for (const [role, old] of [
      ['tasks', 'workflow'],
      ['settings', 'system'],
      ['events', 'system'],
    ] as const) {
      const baseURL = process.env.KINGTURF_BASE_URL;
      if (!baseURL) throw new Error('KINGTURF_BASE_URL is required');
      const page = await browser.newPage({ baseURL });
      await enter(page, width, role);
      await page.goto('/#/governance/' + old);
      await expect(page).toHaveURL(new RegExp('#/governance/' + role + '$'));
      await expect(page.locator('[data-route-view="governance/' + role + '"]')).toBeVisible();
      await page.close();
    }
  });
}
