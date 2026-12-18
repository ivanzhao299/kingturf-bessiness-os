import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';

async function login(page: Page, width: number) {
  expect(new URL(process.env.KINGTURF_BASE_URL ?? '').hostname).toBe('127.0.0.1');
  const password = process.env.KINGTURF_ADMIN_PASSWORD;
  if (!password || !process.env.E2E_LOCAL_RESULTS) throw new Error('需要本地合成数据栈');
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await page.goto('/');
  await page.getByPlaceholder('账号').fill(process.env.KINGTURF_ADMIN_LOGIN ?? 'admin');
  await page.getByPlaceholder('密码').fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByPlaceholder('密码')).toHaveCount(0);
}

async function setFollowUp(drawer: Locator, summary: string, date: string) {
  const editor = drawer.getByTestId('kt-follow-up-editor');
  await editor.getByRole('button', { name: '设置待办', exact: true }).click();
  await editor.getByLabel('行动内容').fill(summary);
  await editor.getByLabel('截止日期').fill(date);
  await editor.getByRole('button', { name: '保存待办', exact: true }).click();
  await expect(editor.getByText(summary, { exact: false })).toBeVisible();
}

test('L01 无客户线索活动、逾期待办和改派交接 · 1440px', async ({ page }) => {
  const title = 'L01 脱敏线索 ' + randomUUID().slice(0, 8);
  const activity = 'L01 已记录首次联系';
  const followUp = 'L01 发送脱敏资料 ' + randomUUID().slice(0, 8);
  await login(page, 1440);
  await page.goto('/#/leads');
  await page.getByTestId('kt-lead-create').click();
  const create = page.getByRole('dialog', { name: '新建线索' });
  await create.locator('[name="title"]').fill(title);
  await create.locator('[name="source"]').selectOption('展会');
  await create.getByRole('button', { name: '创建线索', exact: true }).click();
  await page.getByRole('row').filter({ hasText: title }).getByTestId('kt-lead-open').click();
  const drawer = page.getByRole('dialog');
  await drawer.getByTestId('kt-lead-claim').click();
  await expect(drawer.getByText('已认领线索', { exact: true })).toBeVisible();
  const activities = drawer.getByTestId('kt-lead-activity');
  await activities.getByRole('button', { name: '记录线索活动' }).click();
  await activities.getByLabel('活动内容').fill(activity);
  await activities.getByRole('button', { name: '保存活动' }).click();
  await expect(activities.getByText(activity, { exact: true })).toBeVisible();
  await setFollowUp(drawer, followUp, '2001-01-01');
  await drawer.getByTestId('kt-lead-assign').click();
  await drawer.locator('[name="assigneeId"]').selectOption({ label: '本地 e2e 治理只读' });
  await drawer.locator('[name="reason"]').fill('L01 接续跟进');
  await drawer.getByRole('button', { name: '确认分配' }).click();
  await expect(drawer.getByText('已改派线索', { exact: true })).toBeVisible();
  await expect(drawer.getByTestId('kt-follow-up-editor')).toContainText('本地 e2e 治理只读');
  await drawer.getByLabel('关闭详情').click();
  await page.getByTestId('kt-lead-tab-private').click();
  const queue = page.getByTestId('kt-follow-up-queue');
  await queue.getByRole('button', { name: /^逾期/u }).click();
  await expect(queue.getByText(followUp, { exact: false })).toHaveCount(0);
  await queue.getByRole('button', { name: '授权范围内' }).click();
  await expect(queue.getByText(followUp, { exact: false })).toBeVisible();
});

test('C02 客户 360 今日待办完成后进入活动历史 · 390px', async ({ page }) => {
  const stamp = randomUUID().slice(0, 8);
  const name = 'C02 脱敏客户 ' + stamp;
  const followUp = 'C02 核对收货地址 ' + stamp;
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format();
  await login(page, 390);
  await page.goto('/#/customers');
  await page.getByTestId('kt-customer-create').click();
  const create = page.getByRole('dialog', { name: '新建客户' });
  await create.locator('[name="name"]').fill(name);
  await create.locator('[name="customerNumber"]').fill('C02-' + stamp);
  await create.getByRole('button', { name: '创建客户', exact: true }).click();
  await page.getByRole('row').filter({ hasText: name }).getByTestId('kt-customer-open').click();
  const drawer = page.getByRole('dialog');
  await drawer.getByRole('button', { name: '分配客户', exact: true }).click();
  await drawer.locator('[name="assigneeId"]').selectOption({ label: '本地 e2e 管理员' });
  await drawer.locator('[name="reason"]').fill('C02 脱敏样单负责人');
  await drawer.getByRole('button', { name: '确认分配' }).click();
  await setFollowUp(drawer, followUp, today);
  const editor = drawer.getByTestId('kt-follow-up-editor');
  await expect(editor).toContainText('今日');
  await editor.getByRole('button', { name: '完成待办', exact: true }).click();
  await expect(editor.getByText('已完成并记录活动')).toBeVisible();
  await expect(
    drawer.getByTestId('kt-customer-activity').filter({ hasText: followUp }),
  ).toHaveCount(1);
});
