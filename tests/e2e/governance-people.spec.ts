import { expect, test } from '@playwright/test';

for (const width of [1440, 390]) {
  test(`employee and account directories at ${String(width)}px`, async ({ page }) => {
    expect(new URL(process.env.KINGTURF_BASE_URL ?? '').hostname).toBe('127.0.0.1');
    const password = process.env.KINGTURF_ADMIN_PASSWORD;
    if (!password) throw new Error('Synthetic login required');
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto('/');
    await page.getByPlaceholder('账号').fill(process.env.KINGTURF_ADMIN_LOGIN ?? 'admin');
    await page.getByPlaceholder('密码').fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByPlaceholder('密码')).toHaveCount(0);
    await page.goto('/#/governance/organization');
    const org = page.getByTestId('kt-org-page');
    const table = org.locator('tbody tr');
    await expect(table).toHaveCount(25);
    await org.getByRole('searchbox', { name: '员工查询' }).fill('OTHER-TENANT-051');
    await org.getByRole('button', { name: '查询', exact: true }).click();
    await expect(org.getByText('该组织暂无员工')).toBeVisible();
    await org.getByRole('searchbox', { name: '员工查询' }).fill('GOV-');
    await org.getByRole('button', { name: '查询', exact: true }).click();
    await org.getByLabel('排序').selectOption('number');
    await expect(table.first()).toContainText('GOV-001');
    const numbers: string[] = [];
    for (let n = 0; n < 3; n++) {
      await expect(table.first()).toContainText('GOV-' + String(n * 25 + 1).padStart(3, '0'));
      numbers.push(...(await table.locator('td:first-child').allTextContents()));
      if (n < 2) await org.getByRole('button', { name: '下一页' }).click();
    }
    expect(new Set(numbers).size).toBe(75);
    await table.first().getByRole('button', { name: '编辑员工' }).click();
    let edit = page.getByRole('dialog');
    await edit.getByLabel('显示名称').fill('甲的未保存草稿');
    page.once('dialog', async (dialog) => {
      await dialog.accept();
    });
    await edit.getByRole('button', { name: '关闭详情' }).click();
    await table.nth(1).getByRole('button', { name: '编辑员工' }).click();
    edit = page.getByRole('dialog');
    await expect(edit.getByLabel('显示名称')).not.toHaveValue('甲的未保存草稿');
    const changed = '员工乙-' + String(width);
    await edit.getByLabel('显示名称').fill(changed);
    await edit.getByRole('button', { name: '保存员工变更' }).click();
    await expect(edit).toHaveCount(0);
    await expect(table.nth(1)).toContainText(changed);
    await table.first().getByRole('button', { name: '员工详情' }).click();
    await expect(page.getByRole('dialog')).toContainText('GOV-051');
    await expect(page.getByRole('dialog')).not.toContainText(changed);
    await page.getByRole('button', { name: '关闭详情' }).click();
    await page.goto('/#/governance/identity');
    const access = page.getByTestId('kt-identity-page');
    await expect(access.locator('tbody tr')).toHaveCount(25);
    await access.getByRole('searchbox', { name: '账号查询' }).fill('other-tenant-051');
    await access.getByRole('button', { name: '查询', exact: true }).click();
    await expect(access.getByText('暂无用户档案')).toBeVisible();
    await access.getByRole('searchbox', { name: '账号查询' }).fill('GOV-');
    await access.getByRole('button', { name: '查询', exact: true }).click();
    await access.getByLabel('排序').selectOption('number');
    const accounts = access.locator('table').first().locator('tbody tr');
    await expect(accounts.first()).toContainText('GOV-001');
    await access.getByRole('button', { name: '下一页' }).click();
    await expect(accounts.first()).toContainText('GOV-026');
    await accounts.first().getByRole('button', { name: '访问详情' }).click();
    await expect(access.getByTestId('kt-matrix-role').locator('tbody tr')).toHaveCount(1);
    await page.getByRole('button', { name: '关闭详情' }).click();
    await access.getByLabel('账号状态').selectOption('unprovisioned');
    await expect(accounts.first()).toContainText('GOV-106');
    await accounts.first().getByRole('button', { name: '访问详情' }).click();
    await expect(access.getByTestId('kt-identity-action-provision')).toBeVisible();
    await expect(access.getByTestId('kt-identity-action-state')).toHaveCount(0);
  });
  test(`second tenant directory reader at ${String(width)}px`, async ({ page }) => {
    expect(new URL(process.env.KINGTURF_BASE_URL ?? '').hostname).toBe('127.0.0.1');
    const password = process.env.KINGTURF_GOV_OTHER;
    if (!password) throw new Error('Synthetic second tenant required');
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto('/');
    await page.getByPlaceholder('账号').fill('gov.other');
    await page.getByPlaceholder('密码').fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByPlaceholder('密码')).toHaveCount(0);
    for (const [route, id, name, own, empty] of [
      ['organization', 'kt-org-page', '员工查询', 'OTHER-TENANT-051', '该组织暂无员工'],
      ['identity', 'kt-identity-page', '账号查询', 'other-tenant-051', '暂无用户档案'],
    ] as const) {
      await page.goto('/#/governance/' + route);
      const host = page.getByTestId(id);
      const input = host.getByRole('searchbox', { name });
      await input.fill(own);
      await host.getByRole('button', { name: '查询', exact: true }).click();
      const record = host.locator('tbody tr').first();
      await expect(record).toContainText('异租户验收员工');
      await record
        .getByRole('button', { name: route === 'organization' ? '员工详情' : '访问详情' })
        .click();
      await expect(page.getByRole('dialog')).toContainText('异租户验收员工');
      await page.getByRole('button', { name: '关闭详情' }).click();
      await input.fill('GOV-051');
      await host.getByRole('button', { name: '查询', exact: true }).click();
      await expect(host.getByText(empty)).toBeVisible();
    }
  });
  test(`employee reader at ${String(width)}px`, async ({ page }) => {
    expect(new URL(process.env.KINGTURF_BASE_URL ?? '').hostname).toBe('127.0.0.1');
    const password = process.env.KINGTURF_APPROVER_PASSWORD;
    if (!password) throw new Error('Synthetic read-only account required');
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto('/');
    await page
      .getByPlaceholder('账号')
      .fill(process.env.KINGTURF_APPROVER_LOGIN ?? 'credit.approver');
    await page.getByPlaceholder('密码').fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByPlaceholder('密码')).toHaveCount(0);
    await page.goto('/#/governance/organization');
    const org = page.getByTestId('kt-org-page');
    await expect(org.locator('tbody tr')).toHaveCount(25);
    await org.locator('tbody tr').first().getByRole('button', { name: '员工详情' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(org.getByRole('button', { name: '编辑员工' })).toHaveCount(0);
    await expect(org.getByRole('button', { name: '新建员工' })).toHaveCount(0);
  });
}
