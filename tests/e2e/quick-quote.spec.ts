import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { createApprovalPilotPolicy } from './fixtures/quote-pilot';

const customer = '金特夫 P1 全链路演示客户';
const opportunity = 'KingTurf P1 全链路演示项目';
const contact = '快速起草验收人';

async function fromCustomer(page: Page) {
  await page.goto('/#/customers');
  await page.getByRole('row').filter({ hasText: customer }).getByTestId('kt-customer-open').click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByTestId('kt-customer-quote')).toBeVisible();
  if (!(await drawer.getByText(contact, { exact: true }).count())) {
    await drawer.getByTestId('kt-customer-add-contact').click();
    await drawer.locator('[name="name"]').fill(contact);
    await drawer.locator('[name="email"]').fill('quick-quote@example.test');
    await drawer.locator('[name="primary"]').selectOption('true');
    await drawer.getByRole('button', { name: '保存联系人' }).click();
    await expect(drawer.getByText(contact, { exact: true }).first()).toBeVisible();
  }
  await drawer.getByTestId('kt-customer-quote').click();
}

async function fromOpportunity(page: Page) {
  await page.goto('/#/opportunities');
  await page.getByTestId('kt-opportunity-view-list').click();
  await page
    .getByRole('row')
    .filter({ hasText: opportunity })
    .getByTestId('kt-opportunity-open')
    .click();
  await page.getByTestId('kt-opportunity-quote').click();
}

async function verifyDraft(page: Page) {
  const drawer = page.getByRole('dialog', { name: '起草销售报价' });
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('[name="customerId"] option:checked')).toHaveText(customer);
  await expect(drawer.locator('[name="opportunityId"] option:checked')).toHaveText(opportunity);
  await expect(drawer.locator('[name="draftContact"] option:checked')).toHaveText(contact);
  await expect(drawer.locator('[name="turfPrice"]')).toHaveValue('');
  await expect(drawer.locator('[name="costDecisionId"]')).toHaveValue('');
  const option = drawer
    .locator('[name="costDecisionId"] option')
    .filter({ hasText: 'CNY 721000' })
    .first();
  await expect(option).toHaveText(/方案 TS-KT-P1-DEMO · 第 1 版｜CNY 721000.*｜核算于 .*\d/u);
  expect(await drawer.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  return drawer;
}

for (const width of [1440, 390]) {
  test(`客户 360 和商机预填，标准报价只写所选成本 · ${String(width)}px`, async ({ page }) => {
    test.setTimeout(65000);
    expect(new URL(process.env.KINGTURF_BASE_URL ?? '').hostname).toBe('127.0.0.1');
    const password = process.env.KINGTURF_ADMIN_PASSWORD;
    if (!password || !process.env.E2E_LOCAL_RESULTS) throw new Error('仅在本地合成数据栈中执行');
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto('/');
    await page.getByPlaceholder('账号').fill(process.env.KINGTURF_ADMIN_LOGIN ?? 'admin');
    await page.getByPlaceholder('密码').fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByPlaceholder('密码')).toHaveCount(0);
    const policy =
      width === 1440
        ? await createApprovalPilotPolicy(page, 'AP-FAST-' + randomUUID().slice(0, 8))
        : 'SP-KT-P1-DEMO';
    const writes: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (
        request.method() === 'POST' &&
        ['/api/v1/quotes/policy-evaluation', '/api/v1/quotes'].includes(path)
      )
        writes.push(path);
    });
    await fromCustomer(page);
    const initial = await verifyDraft(page);
    if (width === 390) {
      await initial.locator('[name="quoteNumber"]').fill('DISCARD');
      await initial.getByLabel('关闭详情').click();
      await fromOpportunity(page);
    }
    const drawer = await verifyDraft(page);
    expect(writes).toEqual([]);
    const number = 'Q-FAST-' + randomUUID().slice(0, 8);
    const field = (name: string) => drawer.locator(`[name="${name}"]`);
    await expect(field('quoteNumber')).toHaveValue('');
    await field('quoteNumber').fill(number);
    const select = async (name: string, text: string) => {
      const option = field(name).locator('option').filter({ hasText: text }).first();
      const id = await option.getAttribute('value');
      if (!id) throw new Error('缺少选项标识');
      await field(name).selectOption(id);
      return id;
    };
    const costDecisionId = await select('costDecisionId', 'CNY 721000');
    const detail = drawer.locator('.field-hint').filter({ hasText: '核算于' });
    await expect(detail).toBeVisible();
    await expect(detail).toHaveText(
      await field('costDecisionId').locator('option:checked').innerText(),
    );
    expect(await detail.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    const policyVersionId = await select('policyVersionId', policy);
    const opportunityId = await field('opportunityId').inputValue();
    await field('turfQuantity').fill('8000');
    await field('turfPrice').fill('125');
    await field('validUntil').fill('2099-06-30');
    const response = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/quotes'),
    );
    await drawer.getByRole('button', { name: '校验并创建报价' }).click();
    const created = await response;
    expect(created.ok()).toBe(true);
    const payload: unknown = created.request().postDataJSON();
    expect(payload).toMatchObject({
      opportunityId,
      costDecisionId,
      policyVersionId,
      quoteNumber: number,
      total: '1000000',
      lines: [{ quantity: '8000', unitPrice: '125' }],
    });
    expect(payload).not.toHaveProperty('draftContact');
    expect(payload).not.toHaveProperty('customerId');
    expect(writes).toEqual(['/api/v1/quotes/policy-evaluation', '/api/v1/quotes']);
    const row = page.getByRole('row').filter({ hasText: number });
    await expect(row).toContainText('草稿');
    await row.getByTestId('kt-quote-open').click();
    if (width === 1440) {
      await expect(page.getByTestId('kt-quote-issue')).toHaveCount(0);
      await page.getByTestId('kt-quote-approve').click();
      await page.getByRole('dialog').locator('[name="reason"]').fill('核对标准报价与来源成本');
      await page.getByRole('button', { name: '确认批准', exact: true }).click();
      await expect(row).toContainText('已批准');
    } else {
      await expect(page.getByTestId('kt-quote-approve')).toHaveCount(0);
    }
    await page.getByTestId('kt-quote-issue').click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认签发' }).click();
    await expect(row).toContainText('已签发');
    const printed = page.context().waitForEvent('page');
    const customerRead = page.waitForResponse((res) => res.url().endsWith('/customer-print'));
    await page.getByTestId('kt-quote-print').click();
    const popup = await printed;
    const read = await customerRead;
    expect(read.status()).toBe(200);
    const projection = (await read.json()) as Record<string, unknown>;
    expect(projection).toMatchObject({ quoteNumber: number, revision: 1, fieldProject: false });
    expect(Object.keys(projection).sort()).toEqual(
      [
        'quoteNumber',
        'revision',
        'status',
        'issuedAt',
        'validUntil',
        'currency',
        'subtotal',
        'discount',
        'total',
        'lines',
        'fieldProject',
      ].sort(),
    );
    await expect(popup.getByRole('heading', { name: '正式报价单', exact: true })).toBeVisible();
    await expect(popup.locator('body')).toContainText('1000000');
    await expect(popup.locator('body')).not.toContainText(/毛利|成本|版本证据|721000|279000/u);
    await popup.close();
    await page.getByRole('dialog').getByLabel('关闭详情').click();
    if (width === 1440) {
      await fromOpportunity(page);
      await verifyDraft(page);
    }
  });
}
