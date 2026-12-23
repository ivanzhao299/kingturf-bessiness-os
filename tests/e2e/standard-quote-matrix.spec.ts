import { expect, test, type Locator } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { pilotApi as api } from './fixtures/quote-pilot';
for (const width of [1440, 390])
  test(
    '矩阵税外成本展开、模型计费、报价签发与客户快照 · ' + String(width) + 'px',
    async ({ page }) => {
      test.setTimeout(65000);
      expect(new URL(process.env.KINGTURF_BASE_URL ?? '').hostname).toBe('127.0.0.1');
      if (!process.env.E2E_LOCAL_RESULTS || !process.env.KINGTURF_ADMIN_PASSWORD)
        throw new Error('需要隔离测试栈和合成账号');
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/');
      await page.getByPlaceholder('账号').fill(process.env.KINGTURF_ADMIN_LOGIN ?? 'admin');
      await page.getByPlaceholder('密码').fill(process.env.KINGTURF_ADMIN_PASSWORD);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.getByPlaceholder('密码')).toHaveCount(0);
      const code = 'QA' + randomUUID().slice(0, 7);
      const data = await api(page, 'cost-matrices', {
        code,
        name: code,
        productSpecification: { costBasis: 'M2' },
        currency: 'CNY',
        defaultTaxRate: '0.13',
      });
      expect(data.status, JSON.stringify(data.body.error)).toBe(201);
      const id = data.body.id;
      if (typeof id !== 'string') throw new Error('缺少规格模型编号');
      const factor = await api(page, 'cost-matrices/' + id + '/factors', {
        factorCode: 'SYNTHETIC',
        factorName: 'Synthetic turf',
        category: 'DIRECT_MATERIAL',
        sourceType: 'MARKET_REFERENCE',
        quantity: '1',
        unitCode: 'M2',
        manualUnitPriceTaxInclusive: '45.2',
        taxRate: '0.13',
        priceSourceName: 'Synthetic benchmark',
        priceEffectiveAt: '2026-10-01',
        adjustable: true,
        sortOrder: 1,
      });
      expect(factor.status, JSON.stringify(factor.body.error)).toBe(201);
      const calc = await api(page, 'cost-matrices/' + id + '/calculate', {
        pricingMode: 'TAX_EXCLUSIVE',
      });
      expect(calc.status, JSON.stringify(calc.body.error)).toBe(201);
      expect(Number(calc.body.totalCost)).toBe(40);
      await page.goto('/#/costing');
      await page.getByTestId('kt-matrix-search').fill(code);
      await page.getByTestId('kt-matrix-refresh').click();
      await page.getByRole('row').filter({ hasText: code }).getByTestId('kt-matrix-open').click();
      const select = async (locator: Locator, label: string) => {
        const key = await locator
          .locator('option')
          .filter({ hasText: label })
          .first()
          .getAttribute('value', { timeout: 5000 });
        if (!key) throw new Error('缺少选项 ' + label);
        await locator.selectOption(key);
      };
      await select(page.getByTestId('kt-matrix-cost-model-version'), 'CM-KT-P1-DEMO');
      await select(page.getByTestId('kt-matrix-technical-solution'), 'TS-KT-P1-DEMO');
      await page.getByTestId('kt-matrix-cost-basis').check();
      await page.getByTestId('kt-matrix-turf-area').fill('1000');
      const decision = page.waitForResponse((r) => r.url().endsWith('/quote-cost-decision'), {
        timeout: 15000,
      });
      await page.getByTestId('kt-matrix-quote-decision').click();
      const response = await decision;
      expect(response.status()).toBe(201);
      const receipt = (await response.json()) as { total: string; costDecisionId: string };
      // 45.2 / 1.13 × 1000 × 1.03，项目管理费来自演示成本模型。
      expect(Number(receipt.total)).toBe(41200);
      await expect(page).toHaveURL(/#\/quotes$/);
      await page.getByTestId('kt-quote-create').click();
      const drawer = page.getByRole('dialog', { name: '新建销售报价' });
      const field = (name: string) => drawer.locator('[name="' + name + '"]');
      await expect(field('costDecisionId')).toHaveValue(receipt.costDecisionId);
      await expect(field('turfQuantity')).toHaveValue('1000');
      await expect(field('installationQuantity')).toHaveCount(0);
      await field('turfPrice').fill('70');
      await field('quoteNumber').fill(code);
      await field('validUntil').fill('2099-12-31');
      await select(field('policyVersionId'), 'SP-KT-P1-DEMO');
      const created = page.waitForResponse(
        (r) => r.url().endsWith('/quotes') && r.request().method() === 'POST',
        { timeout: 15000 },
      );
      await drawer.getByRole('button', { name: '校验并创建报价' }).click();
      const saved = await created;
      const revision = (await saved.json()) as {
        id: string;
        total: string;
        costTotal: string;
        margin: string;
        marginBasisPoints: number;
        error?: unknown;
      };
      expect(saved.status(), JSON.stringify(revision.error)).toBe(201);
      expect([
        +revision.total,
        +revision.costTotal,
        +revision.margin,
        revision.marginBasisPoints,
      ]).toEqual([70000, 41200, 28800, 4114]);
      const row = page.getByRole('row').filter({ hasText: code });
      await row.getByTestId('kt-quote-open').click({ timeout: 5000 });
      await page.getByTestId('kt-quote-issue').click({ timeout: 5000 });
      await page.getByRole('alertdialog').getByRole('button', { name: '确认签发' }).click();
      await expect(row).toContainText('已签发');
      const output = await api(page, 'quotes/' + revision.id + '/customer-print');
      expect(output.status).toBe(200);
      expect(output.body.total).toBe('70000');
      expect(JSON.stringify(output.body)).not.toMatch(/41200|28800|cost|margin|policy/i);
    },
  );
