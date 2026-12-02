import { expect, test, type Page } from '@playwright/test';

const login = process.env.KINGTURF_ADMIN_LOGIN ?? 'admin';
const password = process.env.KINGTURF_ADMIN_PASSWORD;

async function signIn(page: Page): Promise<void> {
  if (!password) throw new Error('The isolated e2e-local admin password is required');
  await page.getByPlaceholder('账号').fill(login);
  await page.getByPlaceholder('密码').fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByPlaceholder('密码')).toHaveCount(0);
  await expect(page.locator('.app-shell')).toBeVisible();
}

for (const viewport of [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
] as const) {
  test('shell navigation, focus and session logout on ' + viewport.name, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto('/');
    await signIn(page);

    expect(await page.evaluate(() => window.innerWidth)).toBe(viewport.width);
    await expect(page.getByRole('link', { name: '跳转到主要内容' })).toBeVisible();
    await page.getByRole('link', { name: '跳转到主要内容' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#main-content')).toBeFocused();

    const customerSearch = page.getByRole('button', { name: '进入客户查询' });
    await expect(customerSearch).toBeVisible();
    await customerSearch.click();
    await expect(page).toHaveURL(/#\/customers$/u);
    await expect(page.locator('[data-route-context] h1')).toBeFocused();

    if (viewport.width < 640) {
      const menu = page.getByRole('button', { name: /业务导航$/u });
      await menu.click();
      await expect(menu).toHaveAttribute('aria-expanded', 'true');
      const navigation = page.getByRole('navigation', { name: '业务导航' });
      await expect(navigation).toBeVisible();

      const customerGroup = navigation.getByRole('button', { name: /客户与商机/u });
      if ((await customerGroup.getAttribute('aria-expanded')) !== 'true')
        await customerGroup.click();
      await expect(customerGroup).toHaveAttribute('aria-expanded', 'true');
      await expect(navigation.getByRole('button', { name: '销售线索' })).toBeVisible();

      await page.setViewportSize({ width: viewport.width + 1, height: viewport.height });
      await expect(navigation).toBeVisible();
      await expect(menu).toHaveAttribute('aria-expanded', 'true');
      await page.setViewportSize(viewport);
      await page.keyboard.press('Escape');
      await expect(menu).toHaveAttribute('aria-expanded', 'false');
      await expect(menu).toBeFocused();

      await menu.click();
      if ((await customerGroup.getAttribute('aria-expanded')) !== 'true')
        await customerGroup.click();
      await navigation.getByRole('button', { name: '销售商机' }).click();
      await expect(page).toHaveURL(/#\/opportunities$/u);
      await expect(page.locator('[data-route-context] h1')).toBeFocused();
      await expect(menu).toHaveAttribute('aria-expanded', 'false');
    }

    if (viewport.width < 640) {
      await page.goBack();
      await expect(page).toHaveURL(/#\/customers$/u);
      await expect(page.locator('[data-route-context] h1')).toBeFocused();
    }

    await page.locator('.profile-menu > summary').click();
    const logoutResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v1/auth/logout' &&
        response.request().method() === 'POST',
    );
    await page.getByRole('button', { name: '退出登录' }).click();
    expect((await logoutResponse).ok()).toBe(true);
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    await expect(page.locator('.app-shell')).toHaveCount(0);

    const restoredSession = await page.request.get('/api/v1/auth/session', {
      headers: { 'x-kingturf-session-intent': 'restore' },
    });
    expect(restoredSession.status()).toBe(401);

    await page.goBack();
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    await expect(page.locator('.app-shell')).toHaveCount(0);
    await signIn(page);
    await expect(page.locator('.app-shell')).toBeVisible();
  });
}
