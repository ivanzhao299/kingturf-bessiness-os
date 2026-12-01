import { expect, test } from '@playwright/test';

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`confirms and recovers a published setting at ${String(viewport.width)}px`, async ({
    page,
  }) => {
    const password = process.env.KINGTURF_ADMIN_PASSWORD;
    if (!password) throw new Error('Synthetic test login required');
    await page.setViewportSize(viewport);
    await page.goto('/');
    await page.getByPlaceholder('账号').fill(process.env.KINGTURF_ADMIN_LOGIN ?? 'admin');
    await page.getByPlaceholder('密码').fill(password);
    await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/v1/auth/login') && r.status() === 200),
      page.getByRole('button', { name: '登录', exact: true }).click(),
    ]);
    await expect(page.getByPlaceholder('密码')).toHaveCount(0);
    await page.goto('/#/governance/settings');
    const row = page.getByTestId('kt-tenant-setting-ux.loginNoticeText');
    await row.getByRole('button', { name: '修改参数' }).click();
    const value = `验收公告 ${String(viewport.width)}`;
    await row.locator('textarea').fill(value);
    await row.getByRole('button', { name: '保存草稿' }).click();
    await expect(row).toContainText('待发布草稿');
    const publish = row.getByRole('button', { name: '发布该参数' });
    await publish.click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm).toContainText(value);
    const keys: (string | undefined)[] = [];
    const url = '**/api/v1/tenant-settings/publish';
    await page.route(url, async (route) => {
      keys.push(route.request().headers()['idempotency-key']);
      if (keys.length === 1) {
        const committed = await route.fetch();
        expect(committed.status()).toBe(200);
        await route.abort('failed');
      } else await route.continue();
    });
    await confirm.getByRole('button', { name: '确认发布' }).click();
    await expect(row.getByRole('alert')).toBeVisible();
    await publish.click();
    await confirm.getByRole('button', { name: '确认发布' }).click();
    await expect(publish).toBeDisabled();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    await expect(row).toContainText(value);
  });
}
