import { randomBytes } from 'node:crypto';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';

const temporaryPassword = 'A2-Temporary-Password-2026!';
const permanentPassword = 'A2-Permanent-Password-2026!';

async function login(page: Page, width: number, loginName = 'admin', password?: string) {
  const credential = password ?? process.env.KINGTURF_ADMIN_PASSWORD;
  if (!credential) throw new Error('Dedicated synthetic governance login is required');
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await page.goto('/');
  await page.getByPlaceholder('账号').fill(loginName);
  await page.getByPlaceholder('密码').fill(credential);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByPlaceholder('密码')).toHaveCount(0);
}

async function confirmCheckbox(form: Locator): Promise<void> {
  const checkbox = form.locator('[data-confirmation]');
  if (await checkbox.count()) await checkbox.check();
}

async function cloneSession(page: Page, browser: Browser, width: number) {
  const context = await browser.newContext({
    baseURL: new URL(page.url()).origin,
    storageState: await page.context().storageState(),
  });
  const stalePage = await context.newPage();
  await stalePage.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  const response = await stalePage.goto('/api/v1/auth/session');
  expect(response?.status()).toBe(200);
  return { context, page: stalePage };
}

async function expectSessionStatus(page: Page, expectedStatus: number): Promise<void> {
  const response = await page.goto('/api/v1/auth/session');
  expect(response?.status()).toBe(expectedStatus);
}

async function saveEmployeeStatus(page: Page, employeeNumber: string, active: boolean) {
  await page.goto('/#/governance/organization');
  const employees = page.getByTestId('kt-org-page');
  await employees.getByRole('searchbox', { name: '员工查询' }).fill(employeeNumber);
  await employees.getByRole('button', { name: '查询', exact: true }).click();
  const employee = employees.locator('tbody tr').filter({ hasText: employeeNumber }).first();
  await employee.getByRole('button', { name: '编辑员工' }).click();
  const form = page.getByRole('dialog').locator('form');
  await form.getByLabel('任职状态').selectOption(String(active));
  await confirmCheckbox(form);
  await form.getByRole('button', { name: '保存员工变更' }).click();
  const confirmation = page.getByRole('alertdialog');
  await expect(confirmation).toContainText(
    active ? '恢复在职后仍需重新登录' : '撤销该员工所有身份的有效会话',
  );
  const response = page.waitForResponse(
    (request) =>
      new URL(request.url()).pathname.startsWith('/api/v1/employees/') &&
      request.request().method() === 'PATCH',
  );
  await confirmation.getByRole('button', { name: /确认/ }).click();
  expect((await response).status()).toBeLessThan(300);
}

async function createEmployeeAndLogin(
  page: Page,
  browser: Browser,
  width: number,
): Promise<{ employeeNumber: string; loginName: string; userPage: Page }> {
  const suffix = randomBytes(4).toString('hex');
  const employeeNumber = `A2WEB${String(width)}${suffix}`;
  const loginName = employeeNumber.toLowerCase();

  await page.goto('/#/governance/organization');
  const employees = page.getByTestId('kt-org-page');
  await employees.getByTestId('kt-org-create').click();
  const employeeForm = page.getByTestId('kt-org-form-create').locator('form');
  const organization = employeeForm.getByLabel('所属组织');
  await organization.selectOption({ index: 1 });
  await employeeForm.getByLabel('员工编号').fill(employeeNumber);
  await employeeForm.getByLabel('员工姓名').fill('A2 会话验收员工');
  await employeeForm.getByLabel('登录邮箱').fill(`${loginName}@example.invalid`);
  await confirmCheckbox(employeeForm);
  const created = page.waitForResponse(
    (request) =>
      new URL(request.url()).pathname === '/api/v1/employees' &&
      request.request().method() === 'POST',
  );
  await employeeForm.getByRole('button', { name: '创建员工' }).click();
  expect((await created).status()).toBeLessThan(300);

  await page.goto('/#/governance/identity');
  const identities = page.getByTestId('kt-identity-page');
  await identities.getByLabel('账号状态').selectOption('unprovisioned');
  await identities.getByRole('searchbox', { name: '账号查询' }).fill(employeeNumber);
  await identities.getByRole('button', { name: '查询', exact: true }).click();
  const employee = identities.locator('tbody tr').filter({ hasText: employeeNumber }).first();
  await expect(employee).toBeVisible();
  await employee.getByRole('button', { name: '访问详情' }).click();
  const drawer = page.getByRole('dialog');
  await drawer.getByTestId('kt-identity-action-provision').click();
  const provision = drawer.getByTestId('kt-identity-form-provision');
  await provision.getByLabel('登录名').fill(loginName);
  await provision.getByLabel('临时密码').fill(temporaryPassword);
  await confirmCheckbox(provision);
  const provisioned = page.waitForResponse(
    (request) =>
      new URL(request.url()).pathname.endsWith('/identity') && request.request().method() === 'PUT',
  );
  await provision.getByRole('button', { name: /开通/ }).click();
  expect((await provisioned).status()).toBeLessThan(300);
  await page.getByRole('button', { name: '关闭详情' }).click();
  await identities.getByLabel('账号状态').selectOption('accounts');
  await identities.getByRole('searchbox', { name: '账号查询' }).fill(employeeNumber);
  await identities.getByRole('button', { name: '查询', exact: true }).click();
  const openedAccount = identities.locator('tbody tr').filter({ hasText: employeeNumber }).first();
  await expect(openedAccount).toBeVisible();
  await expect(openedAccount).toContainText(loginName);

  const userContext = await browser.newContext();
  const userPage = await userContext.newPage();
  await userPage.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await userPage.goto('/');
  await userPage.getByPlaceholder('账号').fill(loginName);
  await userPage.getByPlaceholder('密码').fill(temporaryPassword);
  await userPage.getByRole('button', { name: '登录', exact: true }).click();
  await expect(userPage.getByRole('heading', { name: '首次登录请修改密码' })).toBeVisible();
  await userPage.getByLabel('临时密码').fill(temporaryPassword);
  await userPage.getByLabel('新密码', { exact: true }).fill(permanentPassword);
  await userPage.getByLabel('确认新密码').fill(permanentPassword);
  await userPage.getByRole('button', { name: '更新密码' }).click();
  await expect(
    userPage.getByText('密码已更新，所有现有登录会话已撤销。请使用新密码重新登录。'),
  ).toBeVisible({ timeout: 15_000 });
  await userPage.getByRole('button', { name: '使用新密码重新登录' }).click();
  await login(userPage, width, loginName, permanentPassword);

  return { employeeNumber, loginName, userPage };
}

for (const width of [1440, 390]) {
  test(`last SYSTEM_ADMIN cannot disable its own identity at ${String(width)}px`, async ({
    page,
    browser,
  }) => {
    test.setTimeout(60_000);
    expect(new URL(process.env.KINGTURF_BASE_URL ?? '').hostname).toBe('127.0.0.1');
    const adminPassword = process.env.KINGTURF_ADMIN_PASSWORD;
    if (!adminPassword) throw new Error('Dedicated synthetic governance login is required');
    await login(page, width, 'admin', adminPassword);

    await page.goto('/#/governance/identity');
    const identities = page.getByTestId('kt-identity-page');
    await identities.getByLabel('账号状态').selectOption('accounts');
    await identities.getByRole('searchbox', { name: '账号查询' }).fill('admin');
    await identities.getByRole('button', { name: '查询', exact: true }).click();
    const admin = identities.locator('tbody tr').filter({ hasText: 'admin' }).first();
    await expect(admin).toBeVisible();
    await admin.getByRole('button', { name: '访问详情' }).click();

    const drawer = page.getByRole('dialog');
    await drawer.getByTestId('kt-identity-action-state').click();
    const stateForm = drawer.getByTestId('kt-identity-form-state');
    await stateForm.getByLabel('账号状态').selectOption('false');
    await confirmCheckbox(stateForm);
    await stateForm.getByRole('button', { name: '停用或启用账号' }).click();
    const confirmation = page.getByRole('alertdialog');
    await expect(confirmation).toContainText('停用账号');

    const rejected = page.waitForResponse(
      (request) =>
        new URL(request.url()).pathname.endsWith('/state') &&
        request.request().method() === 'PATCH',
    );
    await confirmation.getByRole('button', { name: /确认/ }).click();
    const response = await rejected;
    expect(response.status()).toBe(409);
    await expect(stateForm).toContainText(
      '至少保留一名可接管的系统管理员；请先完成管理员交接，或使用已批准的应急恢复流程。',
    );

    const sessionResponse = await page.goto('/api/v1/auth/session');
    expect(sessionResponse?.status()).toBe(200);
    await page.goto('/#/governance/identity');
    await expect(page.getByTestId('kt-identity-page')).toBeVisible();

    const reauthenticatedContext = await browser.newContext();
    const reauthenticatedPage = await reauthenticatedContext.newPage();
    await login(reauthenticatedPage, width, 'admin', adminPassword);
    const reauthenticatedSession = await reauthenticatedPage.goto('/api/v1/auth/session');
    expect(reauthenticatedSession?.status()).toBe(200);
    await reauthenticatedContext.close();
  });

  test(`employee and identity status revoke old sessions on disable and reactivation at ${String(width)}px`, async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);
    expect(new URL(process.env.KINGTURF_BASE_URL ?? '').hostname).toBe('127.0.0.1');
    await login(page, width);
    const account = await createEmployeeAndLogin(page, browser, width);

    const employeeSession = await cloneSession(account.userPage, browser, width);
    await saveEmployeeStatus(page, account.employeeNumber, false);
    await expectSessionStatus(employeeSession.page, 401);
    await saveEmployeeStatus(page, account.employeeNumber, true);
    await expectSessionStatus(employeeSession.page, 401);
    await employeeSession.context.close();
    await account.userPage.context().close();
    const freshEmployeeContext = await browser.newContext();
    account.userPage = await freshEmployeeContext.newPage();
    await login(account.userPage, width, account.loginName, permanentPassword);

    await page.goto('/#/governance/identity');
    const identities = page.getByTestId('kt-identity-page');
    await identities.getByRole('searchbox', { name: '账号查询' }).fill(account.employeeNumber);
    await identities.getByRole('button', { name: '查询', exact: true }).click();
    const employee = identities
      .locator('tbody tr')
      .filter({ hasText: account.employeeNumber })
      .first();
    await employee.getByRole('button', { name: '访问详情' }).click();
    const drawer = page.getByRole('dialog');
    await drawer.getByTestId('kt-identity-action-state').click();
    const stateForm = drawer.getByTestId('kt-identity-form-state');
    await expect(stateForm).toContainText('停用或启用都会撤销该身份的全部未撤销会话');
    await expect(stateForm.locator('[name="revokeSessions"]')).toHaveCount(0);
    await stateForm.getByLabel('账号状态').selectOption('false');
    await confirmCheckbox(stateForm);
    const identitySession = await cloneSession(account.userPage, browser, width);
    const disabled = page.waitForResponse(
      (request) =>
        new URL(request.url()).pathname.endsWith('/state') &&
        request.request().method() === 'PATCH',
    );
    await stateForm.getByRole('button', { name: '停用或启用账号' }).click();
    const disableConfirmation = page.getByRole('alertdialog');
    await expect(disableConfirmation).toContainText('用户将立即下线');
    await disableConfirmation.getByRole('button', { name: /确认/ }).click();
    expect((await disabled).status()).toBeLessThan(300);
    await expectSessionStatus(identitySession.page, 401);

    await drawer.getByTestId('kt-identity-action-state').click();
    const enableForm = drawer.getByTestId('kt-identity-form-state');
    await enableForm.getByLabel('账号状态').selectOption('true');
    await confirmCheckbox(enableForm);
    const enabled = page.waitForResponse(
      (request) =>
        new URL(request.url()).pathname.endsWith('/state') &&
        request.request().method() === 'PATCH',
    );
    await enableForm.getByRole('button', { name: '停用或启用账号' }).click();
    const enableConfirmation = page.getByRole('alertdialog');
    await expect(enableConfirmation).toContainText('用户需重新登录，先前会话不会恢复');
    await enableConfirmation.getByRole('button', { name: /确认/ }).click();
    expect((await enabled).status()).toBeLessThan(300);
    await expectSessionStatus(identitySession.page, 401);
    await identitySession.context.close();
    await account.userPage.context().close();
    const reactivatedContext = await browser.newContext();
    account.userPage = await reactivatedContext.newPage();
    await login(account.userPage, width, account.loginName, permanentPassword);

    await account.userPage.context().close();
  });
}
