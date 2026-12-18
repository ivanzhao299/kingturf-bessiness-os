import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  c01Prices,
  c01Turf,
  q01Prices,
  q01Project,
  q01Sale,
} from '../../apps/api/test/fixtures/field-samples';

type ApiResult = { status: number; body: Record<string, unknown> };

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

async function api(page: Page, path: string, payload?: Record<string, unknown>) {
  return page.evaluate(
    async ({ path, payload }) => {
      const init: RequestInit = {};
      if (payload !== undefined) {
        const session = await fetch('/api/v1/auth/session', {
          headers: { 'x-kingturf-session-intent': 'restore' },
        });
        const data = (await session.json()) as { csrfToken?: string; generation?: string };
        if (!session.ok || !data.csrfToken || !data.generation) throw new Error('无法恢复测试会话');
        init.method = 'POST';
        init.headers = {
          'content-type': 'application/json',
          'idempotency-key': crypto.randomUUID(),
          'x-kingturf-csrf': data.csrfToken,
          'x-kingturf-session-generation': data.generation,
        };
        init.body = JSON.stringify(payload);
      }
      const response = await fetch('/api/v1/' + path, init);
      const body = (await response.json()) as ApiResult['body'];
      return { status: response.status, body };
    },
    { path, payload },
  );
}

async function seedField(page: Page) {
  const seeded = (await api(page, 'technical-solutions')).body.items as Record<string, unknown>[];
  const legacy = seeded.find((row) => row.code === 'TS-KT-P1-DEMO');
  if (!legacy) throw new Error('缺少 P1 技术方案前置');
  const stamp = randomUUID().slice(0, 8);
  const tsCode = 'TS-Q01-' + stamp;
  const solution = await api(page, 'technical-solutions', {
    opportunityId: legacy.opportunityId,
    ctrVersionId: legacy.ctrVersionId,
    code: tsCode,
    final: true,
    specification: { fieldProject: q01Project, pileHeightMm: 50, dtex: 12000, stitchRate: 20000 },
    assumptions: ['合成验收排版'],
  });
  expect(solution.status, JSON.stringify(solution.body)).toBe(201);
  const modelCode = 'CM-Q01-' + stamp;
  const model = await api(page, 'cost-models', {
    code: modelCode,
    name: '场地验收模型',
    currency: 'CNY',
    publish: true,
    rules: [],
  });
  expect(model.status, JSON.stringify(model.body)).toBe(201);
  return {
    tsCode,
    modelCode,
    quoteNumber: 'Q-FIELD-' + stamp,
    solutionId: solution.body.id,
    modelId: model.body.id,
  };
}

const field = (form: Locator, name: string) => form.locator(`[name="${name}"]`);
async function choose(form: Locator, name: string, label: string) {
  const option = field(form, name).locator('option').filter({ hasText: label }).first();
  await expect(option).toBeAttached();
  const val = await option.getAttribute('value');
  if (!val) throw new Error('无可选标识');
  await field(form, name).selectOption(val);
}

async function enterPrices(form: Locator, prices: typeof c01Prices | typeof q01Prices.turf) {
  await field(form, 'priceSource').fill(prices.yarn.source);
  await field(form, 'priceDate').fill(prices.yarn.effectiveDate);
  await field(form, 'yarnPrice').fill(prices.yarn.amount);
  for (const factor of prices.factors) {
    await field(form, factor.key + 'Quantity').fill(factor.quantity);
    await field(form, factor.key + 'Price').fill(factor.price.amount);
  }
}

test('C01 草坪试算，余量与收缩率空白，收缩增量单列', async ({ page }) => {
  await login(page, 1440);
  await page.goto('/#/costing');
  await page.getByRole('button', { name: '草坪成本试算', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: '草坪成本试算' });
  await expect(field(drawer, 'allowanceMm')).toHaveValue('');
  await expect(field(drawer, 'shrinkPercent')).toHaveValue('');
  for (const [key, value] of Object.entries(c01Turf)) {
    if (key.endsWith('Unit')) await field(drawer, key).selectOption(value);
    else await field(drawer, key).fill(value);
  }
  await enterPrices(drawer, c01Prices);
  await drawer.getByRole('button', { name: '试算每平方米成本' }).click();
  await expect(drawer.getByTestId('kt-turf-preview-result')).toContainText('10.467748 元/㎡');
  await field(drawer, 'shrinkPercent').fill('4');
  await drawer.getByRole('button', { name: '试算每平方米成本' }).click();
  await expect(drawer.getByTestId('kt-turf-preview-result')).toContainText('收缩增量 16.8');
  await expect(drawer.getByTestId('kt-turf-preview-result')).toContainText('10.669348 元/㎡');
});

for (const width of [1440, 390]) {
  test(`Q01 项目整单成本、政策、审批与签发 · ${String(width)}px`, async ({ page, context }) => {
    test.setTimeout(65000);
    await login(page, width);
    const seeded = await seedField(page);
    if (width === 1440) {
      const perSquare = await api(page, 'cost-evaluations', {
        modelVersionId: seeded.modelId,
        technicalSolutionRevisionId: seeded.solutionId,
        currency: 'CNY',
        context: {},
        lines: [
          {
            key: 'turf',
            description: '仅单位草坪',
            quantity: '1',
            unit: 'M2',
            unitCost: '41',
            currency: 'CNY',
          },
        ],
      });
      expect(perSquare.status).toBe(400);
      expect(JSON.stringify(perSquare.body)).toContain('项目整单成本');
    }
    await page.goto('/#/costing');
    await page.getByRole('button', { name: '项目整单成本', exact: true }).click();
    const cost = page.getByRole('dialog', { name: '项目整单成本' });
    await choose(cost, 'technicalSolutionRevisionId', seeded.tsCode);
    await choose(cost, 'modelVersionId', seeded.modelCode);
    await cost.getByRole('button', { name: '核对场地用量' }).click();
    await expect(cost.getByTestId('kt-field-scope')).toContainText('375 KG');
    await expect(cost.getByTestId('kt-field-scope')).toContainText('2 EA');
    await enterPrices(cost, q01Prices.turf);
    for (const [key, price] of Object.entries(q01Prices.items)) {
      await field(cost, 'price-' + key).fill(price.amount);
      if (price.unit === 'TON' || price.unit === 'KG')
        await field(cost, 'unit-' + key).selectOption(price.unit);
    }
    await cost.getByRole('button', { name: '生成项目整单成本' }).click();
    await expect(cost.getByTestId('kt-field-cost-result')).toContainText('9706.3528');
    await cost.getByRole('button', { name: '前往场地报价' }).click();
    await page.getByTestId('kt-quote-create').click();
    const drawer = page.getByRole('dialog', { name: '新建销售报价' });
    if (!(await drawer.getByTestId('kt-field-quote-form').isVisible()))
      await drawer.getByRole('button', { name: '场地报价', exact: true }).click();
    const form = drawer.getByTestId('kt-field-quote-form');
    await expect(form.getByLabel('项目整单成本')).toHaveValue(/^[0-9a-f-]+$/u);
    await field(form, 'quoteNumber').fill(seeded.quoteNumber);
    await choose(form, 'policyVersionId', 'SP-KT-P1-DEMO');
    await field(form, 'discountPercent').fill('5');
    await field(form, 'validUntil').fill('2099-06-30');
    for (const [key, price] of Object.entries(q01Sale))
      await field(form, 'price-' + key).fill(price);
    if (width === 1440) {
      await field(form, 'price-TURF').fill('20');
      await form.getByRole('button', { name: '校验并创建场地报价' }).click();
      await expect(form.getByRole('alert')).toContainText('销售政策未通过');
      await field(form, 'price-TURF').fill(q01Sale.TURF);
    }
    const write = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/quotes'),
    );
    await form.getByRole('button', { name: '校验并创建场地报价' }).click();
    const response = await write;
    expect(response.status()).toBe(201);
    const payload = response.request().postDataJSON() as Record<string, unknown> & {
      lines: Record<string, unknown>[];
    };
    expect(payload).toMatchObject({
      fieldProject: true,
      total: '15294.05',
      costTotal: '9706.3528',
      marginBasisPoints: 3653,
    });
    if (width === 1440) {
      const first = payload.lines[0];
      const stale = await api(page, 'quotes', {
        ...payload,
        quoteNumber: seeded.quoteNumber + '-NO',
        lines: [{ ...first, quantity: '127', total: '8890' }, ...payload.lines.slice(1)],
      });
      expect(stale.status).toBe(400);
      expect(JSON.stringify(stale.body)).toContain('重新核算');
      const missingBasis = await api(page, 'quotes', {
        ...payload,
        quoteNumber: seeded.quoteNumber + '-NO2',
        fieldProject: undefined,
      });
      expect(missingBasis.status).toBe(400);
    }
    const row = page.getByRole('row').filter({ hasText: seeded.quoteNumber });
    await row.getByTestId('kt-quote-open').click();
    await page.getByTestId('kt-quote-approve').click();
    await page.getByRole('dialog').locator('[name="reason"]').fill('按合成项目核对规格和单位');
    await page.getByRole('button', { name: '确认批准', exact: true }).click();
    await expect(row).toContainText('已批准');
    await page.getByTestId('kt-quote-issue').click();
    const issue = page.waitForResponse(
      (res) => res.url().endsWith('/issue') && res.request().method() === 'POST',
    );
    await page.getByRole('alertdialog').getByRole('button', { name: '确认签发' }).click();
    const issued = await issue;
    expect(issued.ok(), await issued.text()).toBe(true);
    await expect(row).toContainText('已签发');
    if (width === 1440) {
      const created = (await response.json()) as { id: string };
      const detail = await api(page, `quotes/${created.id}`);
      expect(detail.body.fieldProject).toBe(true);
      const order = await api(page, 'sales-orders', {
        customerId: detail.body.customerId,
        opportunityId: detail.body.opportunityId,
        quoteRevisionId: created.id,
        quoteSnapshotId: detail.body.issuedSnapshotId,
        orderNumber: 'Q01-禁止混合单位转单',
        creditDecisionId: randomUUID(),
        contractRevisionId: randomUUID(),
        signatureEvidenceId: randomUUID(),
        currency: 'CNY',
        total: '15294.05',
        lines: [
          { description: '错误的汇总行', quantity: '1', unitPrice: '15294.05', total: '15294.05' },
        ],
      });
      expect(order.status).toBe(409);
      expect(JSON.stringify(order.body)).toContain('混合计量单位');
    }
    const printed = context.waitForEvent('page');
    await page.getByTestId('kt-quote-print').click();
    const output = await printed;
    await expect(output.getByRole('heading', { name: '场地报价单（人民币未税）' })).toBeVisible();
    await expect(output.getByRole('row').filter({ hasText: '橡胶颗粒' })).toContainText('375');
    await expect(output.locator('body')).toContainText('15294.05');
    await expect(output.locator('body')).not.toContainText(/预计毛利|版本证据|9706\.35/u);
    await output.close();
  });
}
