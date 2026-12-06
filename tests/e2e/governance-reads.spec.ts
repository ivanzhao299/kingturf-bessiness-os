import { openNavigation } from './mobile-navigation';
import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

async function login(page: Page, width: number, role: string) {
  expect(new URL(process.env.KINGTURF_BASE_URL ?? '').hostname).toBe('127.0.0.1');
  const variable =
    role === 'admin' ? 'KINGTURF_ADMIN_PASSWORD' : 'KINGTURF_GOV_' + role.toUpperCase();
  const password = process.env[variable];
  if (!password) throw new Error('Enable E2E_LOCAL_GOVERNANCE and seed the governance fixture');
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await page.goto('/');
  await page
    .getByPlaceholder('账号')
    .fill(role === 'admin' ? 'admin' : 'gov.' + role.toLowerCase());
  await page.getByPlaceholder('密码').fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByPlaceholder('密码')).toHaveCount(0);
}

for (const width of [1440, 390]) {
  test('governance dashboard scoped empty state ' + String(width), async ({ page }) => {
    await login(page, width, 'tasks');
    await page.route('**/api/v1/workflow-tasks*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [], nextCursor: null }),
      }),
    );
    await page.goto('/#/governance');
    await expect(page.getByTestId('kt-gov-alerts')).toContainText(
      '概览未发现已读取的待办或未读通知提醒',
    );
    const pendingMetric = page.getByTestId('kt-gov-kpi').filter({ hasText: '待审批任务' });
    await expect(pendingMetric.locator('strong')).toHaveText('0');
  });

  test(
    'governance dashboard task lower bound and read retry ' + String(width),
    async ({ page }) => {
      await login(page, width, 'tasks');
      let attempts = 0;
      await page.route('**/api/v1/workflow-tasks*', async (route) => {
        attempts += 1;
        if (attempts < 3) {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ message: 'temporarily unavailable' }),
          });
          return;
        }
        await route.continue();
      });
      await page.goto('/#/governance');
      await expect(page.getByTestId('kt-gov-alerts')).toContainText('待办数量暂不可用');
      await page.getByTestId('kt-gov-pending-retry').click();
      await expect(page.getByRole('alert')).toContainText('待办读取仍失败');
      await page.getByTestId('kt-gov-pending-retry').click();
      await expect(page.getByTestId('kt-gov-alerts')).toContainText('至少 50 个待审批任务');
      const pendingMetric = page.getByTestId('kt-gov-kpi').filter({ hasText: '待审批任务' });
      await expect(pendingMetric.locator('strong')).toHaveText('至少 50');
      await expect(pendingMetric).toHaveAttribute('href', '#/governance/tasks');
    },
  );

  for (const [role, canDecide, canReadDefinitions] of [
    ['tasks', true, false],
    ['workflow', false, true],
    ['admin', true, true],
    ['field', false, false],
  ] as const) {
    test('governance overview least privilege ' + role + ' ' + String(width), async ({ page }) => {
      await login(page, width, role);
      await page.goto('/#/governance');
      const pending = page.getByTestId('kt-gov-kpi').filter({ hasText: '待审批任务' });
      await expect(pending).toHaveCount(canDecide ? 1 : 0);
      if (canDecide) {
        await expect(pending).toHaveAttribute('href', '#/governance/tasks');
        await expect(pending.locator('strong')).toHaveText(role === 'tasks' ? '至少 50' : '0');
      }
      await expect(page.locator('button[data-app-route="governance/workflow"]')).toHaveCount(
        canReadDefinitions ? 1 : 0,
      );
      if (role === 'tasks') {
        await page.goto('/#/governance/workflow');
        await expect
          .poll(() => page.evaluate(() => globalThis.location.hash))
          .toBe('#/governance/tasks');
        await expect(page.locator('[data-route-view="governance/tasks"]')).toContainText(
          '处理工作流待办',
        );
      }
      if (role === 'workflow') {
        await page.goto('/#/governance/workflow');
        await expect(page.locator('[data-route-view="governance/workflow"]')).toContainText(
          '工作流',
        );
      }
    });
  }

  test('audit export and server search ' + String(width), async ({ page }) => {
    await login(page, width, 'admin');
    await page.goto('/#/governance/audit');
    const query = page.getByTestId('kt-audit-query');
    await query.fill('gov.export.');
    await page.getByTestId('kt-audit-apply').click();
    await expect(page.getByTestId('kt-audit-event')).toHaveCount(50);
    await expect(page.getByTestId('kt-audit-event').first()).toContainText('gov.export.');
    await query.fill('unapplied search');
    const download = page.waitForEvent('download');
    await page.getByTestId('kt-audit-export').click();
    const file = await (await download).path();
    if (!file) throw new Error('CSV download unavailable');
    const csv = await readFile(file, 'utf8');
    expect(new Set(csv.match(/gov\.export\.\d{3}/gu)).size).toBe(113);
    expect(csv.trim().split('\n')).toHaveLength(114);
    await page
      .getByTestId('kt-audit-event')
      .first()
      .getByRole('button', { name: '事件详情' })
      .click();
    await expect(page.getByRole('dialog')).toContainText('治理验收');
    await page.getByRole('button', { name: '关闭详情' }).click();
    await page.goto('/#/governance/rules');
    const rules = page.getByTestId('kt-cfg-rules');
    await expect(rules.locator('tbody tr')).toHaveCount(50);
    await rules.getByRole('button', { name: '继续加载' }).click();
    await expect(rules.locator('tbody tr')).toHaveCount(51);
    await rules.getByRole('searchbox').fill('RULE-051');
    await rules.getByRole('button', { name: '查询', exact: true }).click();
    await expect(rules.locator('tbody tr')).toHaveCount(1);
    await expect(rules.locator('tbody tr')).toContainText('v2');
    await rules.getByTestId('kt-cfg-action-evaluate').click();
    await expect(rules.locator('select option').filter({ hasText: 'GOV-RULE-051' })).toHaveCount(1);
  });

  for (const [role, route, label] of [
    ['settings', 'settings', '系统参数'],
    ['events', 'events', '事件投递状态'],
    ['tasks', 'tasks', '待办'],
    ['notices', 'notifications', '通知偏好'],
    ['field', 'identity', '身份'],
  ] as const) {
    test(role + ' least privilege ' + String(width), async ({ page }) => {
      await login(page, width, role === 'tasks' ? 'taskAction' : role);
      const link = page.locator('button[data-app-route="governance/' + route + '"]').first();
      await expect(link).toHaveCount(1);
      await openNavigation(page);
      const parent = page.locator('.nav-parent[data-nav-routes~="governance/' + route + '"]');
      if (!(await link.isVisible())) await parent.click();
      await link.click();
      const workspace = page.locator('[data-route-view="governance/' + route + '"]');
      await expect(workspace).toContainText(label);
      if (role === 'settings') {
        await expect(workspace.getByTestId('kt-tenant-setting-ux.loginNoticeText')).toBeVisible();
        await expect(workspace.getByText('修改参数')).toHaveCount(0);
      }
      if (role === 'notices') {
        await workspace.getByTestId('kt-cfg-action-preference').click();
        const form = workspace.getByTestId('kt-cfg-form-preference');
        await form.locator('select').nth(0).selectOption('EMAIL');
        await form
          .locator('select')
          .nth(1)
          .selectOption(width === 390 ? 'false' : 'true');
        await form.getByRole('button', { name: '保存通知偏好' }).click();
        await expect(workspace.locator('tbody tr').filter({ hasText: 'EMAIL' })).toContainText(
          width === 390 ? '关闭' : '开启',
        );
      }
      if (role === 'tasks') {
        await expect(workspace.locator('tbody tr').first()).toContainText('验收审批');
        await workspace.getByTestId('kt-cfg-action-decide').click();
        const form = workspace.getByTestId('kt-cfg-form-decide');
        const targetTitle = width === 390 ? '验收审批2' : '验收审批1';
        const target = form
          .locator('select')
          .first()
          .locator('option')
          .filter({ hasText: targetTitle });
        await form
          .locator('select')
          .first()
          .selectOption((await target.getAttribute('value')) ?? '');
        await form.locator('select').nth(1).selectOption('approve');
        await form.getByRole('button', { name: '提交审批决定' }).click();
        const saved = page.waitForResponse((r) => r.url().endsWith('/decisions'));
        await page.getByRole('alertdialog').getByRole('button', { name: '提交审批决定' }).click();
        expect((await saved).ok()).toBe(true);
        await expect(workspace.locator('tbody tr').filter({ hasText: targetTitle })).toHaveCount(0);
      }
      if (role === 'field')
        await expect(workspace.getByText('gov.settings', { exact: true })).toHaveCount(0);
    });
  }
}

test('config read failures, stale responses and empty results', async ({ page }) => {
  await login(page, 1440, 'admin');
  const endpoint = '**/api/v1/rules*';
  let failFirst = true;
  let failNext = true;
  let resume: (() => void) | undefined;
  const hold = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route(endpoint, async (route) => {
    const search = new URL(route.request().url()).searchParams;
    if (failFirst || (search.has('cursor') && failNext)) {
      if (search.has('cursor')) failNext = false;
      failFirst = false;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ message: '暂时无法读取规则' }),
      });
      return;
    }
    if (search.get('q') === 'RULE-001') await hold;
    await route.continue();
  });
  await page.goto('/#/governance/rules');
  const rules = page.getByTestId('kt-cfg-rules');
  await rules.getByRole('button', { name: '重试读取' }).click();
  await expect(rules.locator('tbody tr')).toHaveCount(50);
  await rules.getByRole('button', { name: '继续加载' }).click();
  await rules.getByRole('button', { name: '重试读取' }).click();
  await expect(rules.locator('tbody tr')).toHaveCount(51);
  const input = rules.getByRole('searchbox');
  const submit = rules.getByRole('button', { name: '查询', exact: true });
  await input.fill('RULE-001');
  const waiting = page.waitForRequest((r) => new URL(r.url()).searchParams.get('q') === 'RULE-001');
  await submit.click();
  await waiting;
  await input.fill('RULE-051');
  await submit.click();
  await expect(rules.locator('tbody tr')).toHaveCount(1);
  const delayed = page.waitForResponse(
    (r) => new URL(r.url()).searchParams.get('q') === 'RULE-001',
  );
  resume?.();
  await delayed;
  await expect(rules.locator('tbody tr')).toContainText('GOV-RULE-051');
  await input.fill('unmatched-code');
  await submit.click();
  await expect(rules.getByText('无匹配记录')).toBeVisible();
});
