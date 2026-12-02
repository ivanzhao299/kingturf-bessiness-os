import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { signInAsRole } from './journey-driver';

const optionsPath = '/api/v1/production-cost-policy-material-options';
const policyPath = '/api/v1/production-cost-policies';

async function createPolicyFromPicker(page: Page): Promise<void> {
  await signInAsRole(page, 'KT_MANUFACTURING_COST_ACCOUNTANT');
  await page.goto('/#/production-orders');
  await expect(page.getByTestId('manufacturing-cost-workbench')).toBeVisible();

  const optionsResponsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === optionsPath,
  );
  await page.getByTestId('kt-cost-policy-create').click();
  const optionsResponse = await optionsResponsePromise;
  expect(optionsResponse.status()).toBe(200);
  const optionsPage = (await optionsResponse.json()) as {
    items: { id: string; sku: string; name: string; version: number; baseUnitCode: string }[];
    hasMore: boolean;
    nextCursor: string | null;
  };
  expect(optionsPage.items.length).toBeGreaterThan(0);
  if (optionsPage.hasMore) expect(optionsPage.nextCursor).toBeTruthy();
  const option = optionsPage.items[0];
  if (!option) throw new Error('成本政策物料列表应返回可选项');

  const searchResponsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === optionsPath &&
      new URL(response.url()).searchParams.get('query') === option.sku,
  );
  await page.getByTestId('kt-cost-policy-material-search').fill(option.sku);
  await page.getByTestId('kt-cost-policy-material-search-submit').click();
  const searchResponse = await searchResponsePromise;
  expect(searchResponse.status()).toBe(200);
  const addButton = page.getByTestId(`kt-cost-policy-material-add-${option.id}`);
  await addButton.click();
  await expect(addButton).toBeDisabled();
  await page.getByRole('button', { name: `移除 ${option.sku}`, exact: true }).click();
  await expect(addButton).toBeEnabled();
  await addButton.click();
  await page.getByTestId('kt-cost-policy-material-continue').click();

  await page.getByLabel('人工小时费率').fill('42.125');
  await page.getByLabel('机器小时费率').fill('31.75');
  await page.getByLabel('制造费用/机器小时').fill('7.625');
  await page.getByLabel('生效日期').fill(new Date().toISOString().slice(0, 10));
  await page
    .getByLabel('政策来源编号')
    .fill(`E2E-COST-PICK-${randomUUID().slice(0, 8).toUpperCase()}`);
  await page.getByLabel(new RegExp(`${option.sku}.*材料单位成本`, 'u')).fill('12.345678');

  const policyReadbackPromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === policyPath,
  );
  const createResponsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === policyPath,
  );
  await page.getByRole('button', { name: '发布成本政策', exact: true }).click();
  const createResponse = await createResponsePromise;
  expect(createResponse.status(), 'selected material policy must be created').toBe(201);
  const savedPolicy = (await createResponse.json()) as { id?: unknown; version?: unknown };
  expect(savedPolicy.id).toBeTruthy();
  const readbackResponse = await policyReadbackPromise;
  expect(readbackResponse.status()).toBe(200);
  const readback: unknown = await readbackResponse.json();
  if (
    typeof readback !== 'object' ||
    readback === null ||
    !('items' in readback) ||
    !Array.isArray(readback.items)
  )
    throw new Error('成本政策刷新响应应包含政策列表');
  expect(JSON.stringify(readback.items)).toContain(String(savedPolicy.id));
  await expect(
    page.getByText(`${String(readback.items.length)} 个版本`, { exact: false }),
  ).toBeVisible();
}

test.describe('成本政策物料入口：桌面', () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  test('会计可搜索已授权物料、创建政策并在同页读回', async ({ page }) => {
    await createPolicyFromPicker(page);
  });
});

test.describe('成本政策物料入口：移动端', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('会计可搜索已授权物料、创建政策并在同页读回', async ({ page }) => {
    await createPolicyFromPicker(page);
  });
});
