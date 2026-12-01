import { expect, test } from '@playwright/test';

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`edits a reserved setting and verifies live command receipts at ${String(viewport.width)}px`, async ({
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
    await expect(row.getByText('预留参数 · 暂无业务消费方')).toBeVisible();
    await expect(row.getByRole('button', { name: '发布该参数' })).toHaveCount(0);
    await row.locator('summary').click();
    await expect(row.locator('pre')).toContainText(value);
    await page.goto('/#/governance/numbering');
    const numbers = page.getByTestId('kt-cfg-numbering');
    const allocations: string[] = [];
    const url = '**/api/v1/number-definitions/*/allocate';
    await page.route(url, async (route) => {
      allocations.push(route.request().headers()['idempotency-key'] ?? '');
      if (allocations.length === 1) {
        const receipt = await route.fetch();
        expect(receipt.status()).toBe(201);
        await route.abort('failed');
      } else await route.continue();
    });
    await numbers.getByTestId('kt-cfg-open').click();
    await expect(page.getByTestId('kt-number-preview')).toContainText('GOV-0001');
    await page.getByRole('button', { name: '关闭详情' }).click();
    expect(allocations).toHaveLength(0);
    await numbers.getByTestId('kt-cfg-action-allocate').click();
    const form = numbers.getByTestId('kt-cfg-form-allocate');
    await form.locator('select').selectOption({ label: 'GOV-ISSUE · v1' });
    for (let attempt = 0; attempt < 2; attempt++) {
      await form.getByRole('button', { name: '确认签号' }).click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText('GOV-ISSUE · v1');
      await dialog.getByRole('button', { name: '确认签号' }).click();
      if (attempt === 0) await expect(form.getByRole('alert')).toBeVisible();
    }
    await expect(numbers.getByTestId('console-notice')).toContainText(/已签发 GOV-\d{4}/u);
    expect(allocations).toHaveLength(2);
    expect(allocations[0]).toBeTruthy();
    expect(allocations[1]).toBe(allocations[0]);
    await page.goto('/#/governance/rules');
    const rules = page.getByTestId('kt-cfg-rules');
    for (const input of [true, false]) {
      await rules.getByTestId('kt-cfg-action-evaluate').click();
      const trial = rules.getByTestId('kt-cfg-form-evaluate');
      await trial.locator('select').selectOption({ label: 'GOV-RULE-001 · v1' });
      await trial.locator('textarea').fill(JSON.stringify({ flag: input }));
      await trial.getByRole('button', { name: '试算业务规则' }).click();
      const result = rules.getByTestId('console-notice');
      await expect(result).toContainText(input ? '判定通过' : '判定不通过');
      await expect(result).toContainText('计算轨迹');
      await expect(result).toContainText('GOV-RULE-001 · v1');
    }
  });
}
