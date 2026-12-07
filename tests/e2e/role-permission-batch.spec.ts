import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
for (const width of [1440, 390]) {
  test.describe(String(width) + ' 像素角色授权', () => {
    test.use({
      isMobile: width === 390,
      hasTouch: width === 390,
      deviceScaleFactor: width === 390 ? 3 : 1,
    });
    test('按中文查找并一次配置三个角色能力 ' + String(width), async ({ page }) => {
      test.setTimeout(90000);
      expect(new URL(process.env.KINGTURF_BASE_URL ?? '').hostname).toBe('127.0.0.1');
      const password = process.env.KINGTURF_ADMIN_PASSWORD;
      if (!password) throw new Error('需要本地合成管理员');
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.goto('/');
      await page.getByPlaceholder('账号').fill('admin');
      await page.getByPlaceholder('密码').fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.getByPlaceholder('密码')).toHaveCount(0);
      await page.goto('/#/governance/identity');
      await page.getByRole('button', { name: '角色与权限', exact: true }).click();
      const roleCode = 'UXB' + String(width) + randomUUID().slice(0, 8).toUpperCase();
      const roleName = '授权验收 ' + roleCode;
      await page.getByRole('button', { name: '新建角色', exact: true }).click();
      await page.getByLabel('角色编码').fill(roleCode);
      await page.getByLabel('角色名称').fill(roleName);
      await page
        .locator('form')
        .filter({ has: page.getByRole('heading', { name: '新建角色', exact: true }) })
        .getByRole('button', { name: '新建角色' })
        .click();
      const entry = page
        .getByRole('row')
        .filter({ hasText: roleCode })
        .getByRole('button', { name: '角色权限' });
      const directoryPages: string[] = [];
      page.on('request', (req) => {
        const url = new URL(req.url());
        if (req.method() === 'GET' && url.pathname === '/api/v1/permissions')
          directoryPages.push(url.searchParams.get('cursor') ?? '');
      });
      await entry.press('Enter');
      const drawer = page.getByRole('dialog');
      const open = drawer.getByRole('button', { name: '授予角色能力', exact: true });
      const search = drawer.getByRole('searchbox', { name: '搜索能力' });
      const writes: string[] = [];
      page.on('request', (r) => {
        if (r.method() === 'POST' && new URL(r.url()).pathname.startsWith('/api/v1/grants'))
          writes.push(new URL(r.url()).pathname);
      });
      await open.click();
      expect(directoryPages.some((cursor) => cursor.length > 0)).toBe(true);
      await search.fill('员工');
      await drawer
        .getByRole('checkbox', { name: '查看员工 employee:read', exact: true })
        .press('Space');
      await drawer.getByRole('combobox', { name: '数据范围', exact: true }).selectOption('SELF');
      await drawer.getByLabel('字段限制', { exact: true }).selectOption('limited');
      await drawer.getByLabel('查看员工的字段').fill('employeeNumber,id');
      await drawer.getByRole('button', { name: '核对授权', exact: true }).click();
      await drawer.getByRole('button', { name: '确认授予 1 项能力' }).click();
      const prior = drawer.locator('article').filter({ hasText: 'employee:read' });
      await expect(prior).toContainText('本人 · 字段限制：employeeNumber、id');
      await open.click();
      await search.fill('应收');
      const ar = drawer.getByRole('checkbox', { name: '查看应收账款 ar:read', exact: true });
      await expect(ar).toHaveAccessibleDescription('查看授权范围内的应收账款记录');
      await ar.check();
      await expect(drawer).toContainText('查看授权范围内的应收账款记录');
      await search.fill('stock-no-match');
      await expect(drawer).toContainText('没有匹配的能力');
      await search.fill('audit:read');
      await drawer.getByRole('checkbox', { name: '查看审计日志 audit:read' }).check();
      await search.fill('查看物料清单');
      await drawer.getByRole('checkbox', { name: '查看物料清单 bom:read' }).check();
      await drawer.getByRole('button', { name: '查看已选' }).click();
      await expect(drawer).toContainText('已选 3 项');
      await ar.press('Space');
      await expect(drawer).toContainText('已选 2 项');
      await drawer.getByRole('button', { name: '查看全部' }).click();
      await search.fill('ar:read');
      await ar.check();
      await drawer.getByRole('combobox', { name: '数据范围', exact: true }).selectOption('TEAM');
      await drawer.getByLabel('字段限制', { exact: true }).selectOption('all');
      await drawer.getByRole('button', { name: '核对授权', exact: true }).click();
      await expect(
        drawer.getByRole('heading', { name: '核对新增能力 · ' + roleName }),
      ).toBeFocused();
      expect(writes).toHaveLength(1);
      await drawer.getByRole('button', { name: '返回修改' }).click();
      await expect(drawer.getByRole('heading', { name: '授予角色能力' })).toBeFocused();
      await expect(drawer).toContainText('已选 3 项');
      await drawer.getByRole('button', { name: '核对授权', exact: true }).click();
      const saved = page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === '/api/v1/grants/batch' && r.request().method() === 'POST',
      );
      const confirm = drawer.getByRole('button', { name: '确认授予 3 项能力' });
      await confirm.evaluate((button: HTMLButtonElement) => {
        button.click();
        button.click();
      });
      const response = await saved;
      expect(response.status()).toBe(201);
      const receipt = (await response.json()) as { added: number; correlationId: string };
      expect(receipt.added).toBe(3);
      expect(writes).toEqual(['/api/v1/grants/batch', '/api/v1/grants/batch']);
      await expect(drawer).toContainText('新增 3 项能力');
      await expect(drawer).toContainText(receipt.correlationId);
      await expect(drawer.locator('article')).toHaveCount(4);
      for (const code of ['ar:read', 'audit:read', 'bom:read'])
        await expect(drawer.locator('article').filter({ hasText: code })).toContainText(
          '团队 · 字段限制：全部字段',
        );
      await expect(prior).toContainText('本人 · 字段限制：employeeNumber、id');
      await open.click();
      await search.fill('employee:read');
      await expect(drawer.getByRole('checkbox', { name: '查看员工 employee:read' })).toBeDisabled();
      if (width === 390) await page.setViewportSize({ width: 320, height: 844 });
      expect(await page.evaluate(() => document.documentElement.clientWidth)).toBe(
        width === 390 ? 320 : width,
      );
      expect(
        await drawer.evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth + 1 &&
            document.documentElement.scrollWidth <= innerWidth + 1,
        ),
      ).toBe(true);
      if (width === 390) await page.setViewportSize({ width, height: 844 });
      page.once('dialog', async (d) => {
        await d.accept();
      });
      await drawer.getByRole('button', { name: '取消操作' }).click();
      await prior.getByRole('button', { name: '编辑范围/字段' }).click();
      await expect(drawer.getByRole('checkbox', { name: '本人', exact: true })).toBeChecked();
      await expect(drawer.getByLabel('指定字段', { exact: true })).toHaveValue(
        'employeeNumber, id',
      );
      await drawer.getByRole('checkbox', { name: '团队', exact: true }).check();
      await drawer.getByRole('button', { name: '核对修改' }).click();
      await drawer.getByRole('button', { name: '确认修改' }).click();
      await expect(prior).toContainText('本人、团队 · 字段限制：employeeNumber、id');
      await prior.getByRole('button', { name: '撤销角色能力' }).click();
      // A second edit commits after the operator opens the review. Both requests reach the real API.
      await page.route(
        '**/api/v1/grants',
        async (route) => {
          const payload = route.request().postDataJSON() as {
            roleId: string;
            permissionId: string;
            expected: { scopes: string[]; fields: string[] };
          };
          expect(payload.expected).toEqual({
            scopes: ['SELF', 'TEAM'],
            fields: ['employeeNumber', 'id'],
          });
          const updated = await route.fetch({
            url: new URL('/api/v1/grants/edit', route.request().url()).href,
            method: 'POST',
            postData: {
              roleId: payload.roleId,
              item: { permissionId: payload.permissionId, scopes: ['TEAM'], fields: ['id'] },
              expected: payload.expected,
            },
          });
          expect(updated.status()).toBe(204);
          await route.continue();
        },
        { times: 1 },
      );
      const stale = page.waitForResponse(
        (r) => r.request().method() === 'DELETE' && new URL(r.url()).pathname === '/api/v1/grants',
      );
      await drawer.getByRole('button', { name: '确认撤销' }).click();
      expect((await stale).status()).toBe(409);
      await expect(prior).toContainText('团队 · 字段限制：id');
      await expect(drawer.getByRole('alert')).toContainText('重新核对后再撤销');
      await open.click();
      await search.fill('ar:post');
      await drawer.getByRole('checkbox', { name: /ar:post$/ }).check();
      await drawer.getByRole('combobox', { name: '数据范围', exact: true }).selectOption('SELF');
      await drawer.getByLabel('字段限制', { exact: true }).selectOption('all');
      await drawer.getByRole('button', { name: '核对授权' }).click();
      const countBeforeLoss = writes.length;
      let committed = 0;
      await page.route(
        '**/api/v1/grants/batch',
        async (route) => {
          committed = (await route.fetch()).status();
          await page.route('**/api/v1/grants?*', (r) => r.abort('failed'), { times: 1 });
          await route.abort('failed');
        },
        { times: 1 },
      );
      await drawer.getByRole('button', { name: '确认授予 1 项能力' }).click();
      await drawer.getByRole('button', { name: '重新读取' }).click();
      await expect(drawer).toContainText('与预览一致 1 项，设置不同 0 项，尚未授权 0 项');
      expect(committed).toBe(201);
      expect(writes).toHaveLength(countBeforeLoss + 1);
      await expect(drawer.locator('article').filter({ hasText: 'ar:post' })).toContainText(
        '本人 · 字段限制：全部字段',
      );
      page.once('dialog', (d) => d.accept());
      await drawer.getByRole('button', { name: '取消操作' }).click();
      await expect(drawer.getByRole('alert')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(entry).toBeFocused();
    });
  });
}
