import { expect, test, type Page } from '@playwright/test';

const baseUrl = process.env.KINGTURF_BASE_URL ?? 'http://127.0.0.1:4198';
const password = process.env.KINGTURF_ADMIN_PASSWORD;

async function login(page: Page): Promise<void> {
  if (!password) throw new Error('KINGTURF_ADMIN_PASSWORD is required');
  expect(new URL(baseUrl).hostname).toBe('127.0.0.1');
  await page.goto(baseUrl);
  await page.getByPlaceholder('账号').fill('admin');
  await page.getByPlaceholder('密码').fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByPlaceholder('密码')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.clientWidth)).toBe(
    page.viewportSize()?.width,
  );
}

async function route(page: Page, name: string): Promise<void> {
  await page.goto(`${baseUrl}/#/${name}`);
  await expect(page.locator('.commercial-workspace')).toBeVisible();
}

for (const viewport of ['desktop-1440', 'mobile-390']) {
  test.describe(viewport, () => {
    test.use({
      viewport: viewport.includes('390')
        ? { width: 390, height: 844 }
        : { width: 1440, height: 900 },
      isMobile: viewport.includes('390'),
      hasTouch: viewport.includes('390'),
    });

    test('shipment source errors and empty result stay actionable', async ({ page }) => {
      await login(page);
      await route(page, 'shipments');
      await page.route('**/api/v1/shipment-request-sources?**', async (r) => {
        await r.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'temporary failure' } }),
        });
      });
      await page.getByTestId('kt-shipment-create').click();
      await expect(page.getByRole('alert')).toBeVisible();
      await expect(page.getByRole('button', { name: '重试查找可履约来源' })).toBeVisible();
      await page.unrouteAll();
      await page.route('**/api/v1/shipment-request-sources?**', async (r) =>
        r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ items: [], nextCursor: null }),
        }),
      );
      await page.getByRole('button', { name: '重试查找可履约来源' }).click();
      await expect(page.getByText(/没有通过订单、质量、成本和付款门禁/)).toBeVisible();
      await expect(page.getByRole('button', { name: '继续填写放行申请' })).toBeDisabled();
    });

    test('shipment retry selects a source and pins the release form to it', async ({ page }) => {
      await login(page);
      const source = {
        salesOrderNumber: 'SO-MVP-RETRY',
        salesOrderLineId: 'aaaaaaaa-1111-4111-8111-111111111111',
        lineDescription: 'MVP retry line',
        productionRollId: 'bbbbbbbb-1111-4111-8111-111111111111',
        rollNumber: 'ROLL-MVP-RETRY',
        lotNumber: 'LOT-MVP-RETRY',
        finishedLotId: 'cccccccc-1111-4111-8111-111111111111',
        quantity: 12,
        baseUnitCode: 'ROLL',
      };
      let attempts = 0;
      await page.route('**/api/v1/shipment-request-sources?**', async (r) => {
        attempts += 1;
        if (attempts === 1) {
          await r.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'temporary failure' } }),
          });
          return;
        }
        await r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ items: [source], nextCursor: null }),
        });
      });
      await route(page, 'shipments');
      await page.getByTestId('kt-shipment-create').click();
      await expect(page.getByRole('button', { name: '重试查找可履约来源' })).toBeVisible();
      await page.getByRole('button', { name: '重试查找可履约来源' }).click();
      const picker = page.getByRole('region', { name: '发货履约来源选择' });
      const choice = `${source.salesOrderLineId}:${source.productionRollId}`;
      await picker.getByRole('combobox', { name: '可履约来源' }).selectOption(choice);
      await page.getByRole('button', { name: '继续填写放行申请', exact: true }).click();
      const form = page.getByRole('dialog', { name: '发起发货放行申请' });
      await expect(form).toContainText('SO-MVP-RETRY');
      await expect(form).toContainText('ROLL-MVP-RETRY');
      const requestNumber = form.getByLabel('放行申请号');
      await expect(requestNumber).toBeVisible();
      await requestNumber.fill('SHIP-MVP-RETRY');
      await form.getByLabel('发货事由').fill('MVP pinned source');
      let writePayload: Record<string, unknown> | undefined;
      await page.route('**/api/v1/shipment-releases', async (r) => {
        if (r.request().method() !== 'POST') {
          await r.fallback();
          return;
        }
        writePayload = r.request().postDataJSON() as Record<string, unknown>;
        await r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: 'eeeeeeee-1111-4111-8111-111111111111' }),
        });
      });
      await form.getByRole('button', { name: '执行门禁检查' }).click();
      await expect
        .poll(() => writePayload)
        .toMatchObject({
          requestNumber: 'SHIP-MVP-RETRY',
          salesOrderLineId: source.salesOrderLineId,
          productionRollId: source.productionRollId,
          reason: 'MVP pinned source',
        });
    });

    test('lead assignment keeps its draft through employee directory retry', async ({ page }) => {
      let directoryAttempts = 0;
      await page.route('**/api/v1/employees?**', async (r) => {
        directoryAttempts += 1;
        if (directoryAttempts === 1) {
          await r.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'temporary failure' } }),
          });
          return;
        }
        await r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ items: [], nextCursor: null }),
        });
      });
      await login(page);
      await route(page, 'leads');
      const leads = page.getByTestId('kt-lead-page');
      await leads.getByTestId('kt-lead-tab-pool').click();
      await leads.getByTestId('kt-lead-create').click();
      const create = page.getByRole('dialog').locator('form.form-section');
      const title = `MVP目录重试-${String(Date.now())}`;
      await create.getByLabel('线索标题').fill(title);
      await create.getByLabel('线索来源').selectOption('主动开发');
      const createResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === '/api/v1/leads',
      );
      await create.getByRole('button', { name: '创建线索', exact: true }).click();
      const created = await createResponse;
      expect(created.ok()).toBeTruthy();
      await created.json();
      const leadRow = leads.getByRole('row').filter({ hasText: title });
      await expect(leadRow).toHaveCount(1);
      await leadRow.getByTestId('kt-lead-open').click();
      await page.getByTestId('kt-lead-assign').click();
      const assign = page.getByRole('dialog').locator('form.form-section');
      await expect(page.getByTestId('kt-lead-employee-retry')).toBeVisible();
      const assignee = assign.getByLabel('负责人系统 ID（UUID）');
      await assignee.fill('dddddddd-1111-4111-8111-111111111111');
      await assign.getByLabel('分配原因').fill('保留草稿验证');
      await page.getByTestId('kt-lead-employee-retry').click();
      await expect(assignee).toHaveValue('dddddddd-1111-4111-8111-111111111111');
      await expect(assign.getByLabel('分配原因')).toHaveValue('保留草稿验证');
      await expect.poll(() => directoryAttempts).toBe(2);
    });

    test('quotation options distinguish equal costs by business context', async ({ page }) => {
      await login(page);
      await route(page, 'quotes');
      await page.route('**/api/v1/cost-evaluations', async (r) =>
        r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            items: [
              {
                id: 'aaaaaaaa-1111-4111-8111-111111111111',
                technicalSolutionRevisionId: 'bbbbbbbb-1111-4111-8111-111111111111',
                currency: 'CNY',
                total: '652050',
                evaluatedAt: '2026-12-08T04:00:00Z',
              },
              {
                id: 'aaaaaaaa-2222-4222-8222-222222222222',
                technicalSolutionRevisionId: 'bbbbbbbb-2222-4222-8222-222222222222',
                currency: 'CNY',
                total: '652050',
                evaluatedAt: '2026-12-08T04:00:00Z',
              },
            ],
          }),
        }),
      );
      await page.route('**/api/v1/technical-solutions', async (r) =>
        r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            items: [
              { id: 'bbbbbbbb-1111-4111-8111-111111111111', code: 'SOL-018', revision: 2 },
              { id: 'bbbbbbbb-2222-4222-8222-222222222222', code: 'SOL-019', revision: 1 },
            ],
          }),
        }),
      );
      await page.reload();
      await page.getByTestId('kt-quote-create').click();
      const choices = page.getByRole('dialog').locator('select[name="costDecisionId"] option');
      await expect(choices.nth(1)).toContainText('SOL-018');
      await expect(choices.nth(2)).toContainText('SOL-019');
      expect(await choices.nth(1).textContent()).not.toEqual(await choices.nth(2).textContent());
    });
  });
}
