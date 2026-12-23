import { expect, test } from '@playwright/test';
import { installSyntheticLogin } from './fixtures/browser-session';

const matrices = Array.from({ length: 36 }, (_, index) => ({
  id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
  code: `PRESET-${String(index + 1).padStart(2, '0')}`,
  name: index === 0 ? '企业成本模型 1' : `系统预置成本模型 ${String(index + 1)}`,
  currency: 'CNY',
  defaultTaxRate: '0.13',
  isSystemPreset: index !== 0,
  productFamily: index < 18 ? '运动草' : '景观草',
  factors: Array.from({ length: 13 }, (_, factorIndex) => ({
    id: `10000000-0000-4000-8000-${String(index * 20 + factorIndex + 1).padStart(12, '0')}`,
    factorCode: `FACTOR-${String(factorIndex + 1).padStart(2, '0')}`,
    factorName: `成本因子 ${String(factorIndex + 1)}`,
    category: factorIndex < 8 ? 'DIRECT_MATERIAL' : 'OTHER',
    quantity: '1',
    unitCode: 'KG',
    sourceType: factorIndex === 1 ? 'SUPPLIER_QUOTE' : 'MANUAL',
    manualUnitPriceTaxInclusive: factorIndex === 1 ? '0' : '8.60',
    priceSourceName: '测试价格基准',
    priceEffectiveAt: '2026-08-28',
    adjustable: true,
  })),
}));

test('presents a paginated matrix ledger and an on-demand model workspace', async ({
  page,
}, testInfo) => {
  let calculated = false;
  let addedFactor = false;
  let updatedFactor = false;
  let calculationRequests = 0;
  let calculationPayload: Record<string, unknown> | null = null;
  let releaseCalculation: (() => void) | undefined;
  const calculationGate = new Promise<void>((resolve) => {
    releaseCalculation = resolve;
  });
  let addedFactorPayload: Record<string, unknown> | null = null;
  let updatedFactorPayload: Record<string, unknown> | null = null;
  const currentMatrix = (index: number) => ({
    ...matrices[index],
    factors:
      addedFactor && index === 0
        ? [
            ...(matrices[index]?.factors ?? []),
            {
              id: '20000000-0000-4000-8000-000000000001',
              factorCode: 'TEST-FACTOR',
              factorName: '新增测试因子',
              category: 'OTHER',
              quantity: '1',
              unitCode: 'EA',
              sourceType: 'INTERNAL_BENCHMARK',
              manualUnitPriceTaxInclusive: updatedFactor ? '3.50' : '2.50',
              priceSourceName: updatedFactor ? '更新后企业基准' : '测试企业基准',
              priceEffectiveAt: '2026-08-29',
              adjustable: true,
            },
          ]
        : (matrices[index]?.factors ?? []),
    calculations:
      calculated && index === 0
        ? [
            {
              id: 'calculation-1',
              pricingMode: 'TAX_INCLUSIVE',
              directProductionCost: '18.5',
              reservedExpenseCost: '1.5',
              total: '20',
              totalCost: '20',
              calculatedAt: '2026-08-29T09:00:00.000Z',
            },
          ]
        : [],
    ...(calculated && index === 0
      ? {
          latestCalculation: {
            id: 'calculation-1',
            pricingMode: 'TAX_INCLUSIVE',
            directProductionCost: '18.5',
            reservedExpenseCost: '1.5',
            total: '20',
            totalCost: '20',
            calculatedAt: '2026-08-29T09:00:00.000Z',
          },
        }
      : {}),
    auditTrail: [],
  });
  await installSyntheticLogin(page, {
    employeeId: 'employee-cost-analyst',
    companyId: 'company-1',
    displayName: '成本分析员',
    employeeNumber: 'KT-COST-01',
    permissions: ['cost-matrix:read', 'cost-matrix:manage', 'cost-matrix:calculate'],
  });
  await page.route('**/api/v1/cost-matrix-summaries**', async (route) => {
    const url = new URL(route.request().url());
    const query = (url.searchParams.get('q') ?? '').toLocaleLowerCase('zh-CN');
    const productFamily = url.searchParams.get('productFamily') ?? '';
    const pageNumber = Number(url.searchParams.get('page') ?? 1);
    const pageSize = Number(url.searchParams.get('pageSize') ?? 20);
    const filtered = matrices
      .map((matrix, index) => ({
        id: matrix.id,
        code: matrix.code,
        name: matrix.name,
        currency: matrix.currency,
        defaultTaxRate: matrix.defaultTaxRate,
        isSystemPreset: matrix.isSystemPreset,
        productFamily: matrix.productFamily,
        factorCount: currentMatrix(index).factors.length,
        missingPriceCount: 0,
        missingSourceCount: 0,
        needsRecalculation: !calculated && index === 0,
        latestCalculation: currentMatrix(index).latestCalculation,
        updatedAt: '2026-08-29T09:00:00.000Z',
      }))
      .filter((matrix) =>
        `${matrix.code} ${matrix.name}`.toLocaleLowerCase('zh-CN').includes(query),
      )
      .filter((matrix) => !productFamily || matrix.productFamily === productFamily);
    const items = filtered.slice((pageNumber - 1) * pageSize, pageNumber * pageSize);
    await route.fulfill({
      status: 200,
      json: { items, total: filtered.length, page: pageNumber, pageSize },
    });
  });
  await page.route('**/api/v1/cost-matrices**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'POST' && request.url().endsWith('/calculate')) {
      calculationRequests += 1;
      calculationPayload = request.postDataJSON() as Record<string, unknown>;
      await calculationGate;
      calculated = true;
      await route.fulfill({
        status: 201,
        json: {
          pricingMode: 'TAX_INCLUSIVE',
          directProductionCost: '18.5',
          reservedExpenseCost: '1.5',
          totalCost: '20',
          calculatedAt: '2026-08-29T09:00:00.000Z',
        },
      });
      return;
    }
    if (request.method() === 'POST' && request.url().endsWith('/factors')) {
      addedFactor = true;
      addedFactorPayload = request.postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 201,
        json: { id: '20000000-0000-4000-8000-000000000001', factorCode: 'TEST-FACTOR' },
      });
      return;
    }
    if (request.method() === 'PUT' && request.url().includes('/factors/')) {
      updatedFactor = true;
      updatedFactorPayload = request.postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 200,
        json: {
          id: '20000000-0000-4000-8000-000000000001',
          factorCode: 'TEST-FACTOR',
        },
      });
      return;
    }
    if (request.method() === 'GET') {
      const matrixIndex = matrices.findIndex((matrix) => url.pathname.endsWith(`/${matrix.id}`));
      if (matrixIndex >= 0) {
        await route.fulfill({ status: 200, json: currentMatrix(matrixIndex) });
        return;
      }
    }
    await route.fulfill({
      status: 200,
      json: { items: matrices.map((_, index) => currentMatrix(index)) },
    });
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  await page.getByPlaceholder('账号').fill('KT-COST-01');
  await page.getByPlaceholder('密码').fill('not-a-real-secret');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.locator('.app-shell')).toBeVisible();

  const routeLink = page.locator('[data-app-route="costing"]');
  const domainToggle = routeLink.locator('xpath=../../button[contains(@class, "nav-parent")]');
  if (
    (await domainToggle.isVisible()) &&
    (await domainToggle.getAttribute('aria-expanded')) !== 'true'
  )
    await domainToggle.click();
  await routeLink.click();
  await page.getByTestId('kt-matrix-refresh').click();

  const matrixRows = page.getByRole('row');
  await expect(matrixRows).toHaveCount(21);
  await expect(page.getByTestId('kt-matrix-search')).toBeVisible();
  await expect(page.locator('.data-table-footer').last()).toContainText('第 1 / 2 页');
  await page.getByTestId('kt-matrix-next').click();
  await expect(matrixRows).toHaveCount(17);
  await expect(page.locator('.data-table-footer').last()).toContainText('第 2 / 2 页');
  await page.getByTestId('kt-matrix-prev').click();
  await expect(matrixRows).toHaveCount(21);

  await page.getByTestId('kt-matrix-search').fill('PRESET-32');
  await expect(matrixRows).toHaveCount(2);
  await expect(page.getByTestId('kt-matrix-search')).toBeFocused();
  await page.getByTestId('kt-matrix-search').clear();
  await expect(matrixRows).toHaveCount(21);
  await page.getByTestId('kt-matrix-family').fill('景观草');
  await expect(page.locator('.data-table-footer').last()).toContainText('第 1 / 1 页');
  await expect(matrixRows).toHaveCount(19);
  await page.getByTestId('kt-matrix-family').clear();
  await expect(page.locator('.data-table-footer').last()).toContainText('第 1 / 2 页');

  await page.getByTestId('kt-matrix-open').nth(1).click();
  await expect(page.getByRole('heading', { name: '规格成本模型 · PRESET-02' })).toBeVisible();
  await expect(page.getByTestId('kt-matrix-factors').locator('p')).toHaveCount(13);
  await expect(page.getByTestId('kt-matrix-factors').locator('p').nth(1)).toContainText(
    '成本因子 2',
  );
  await expect(page.getByTestId('kt-matrix-factors').locator('p').nth(1)).toContainText('KG');
  await expect(page.getByTestId('kt-matrix-detail')).toBeVisible();
  await expect(page.getByTestId('kt-matrix-calculations')).toContainText('尚未核算');
  await expect(page.getByTestId('kt-matrix-add-factor')).toHaveCount(0);
  await expect(page.getByTestId('kt-matrix-edit-factor')).toHaveCount(0);

  await page.getByRole('dialog').getByRole('button', { name: '关闭详情' }).click();
  await page.getByTestId('kt-matrix-open').first().click();
  await expect(page.getByRole('heading', { name: '规格成本模型 · PRESET-01' })).toBeVisible();
  await page.getByTestId('kt-matrix-add-factor').click();
  const factorDialog = page.getByRole('dialog', { name: '规格成本模型 · PRESET-01' });
  await expect(factorDialog).toBeVisible();
  await factorDialog.locator('[name="factorCode"]').fill('TEST-FACTOR');
  await factorDialog.locator('[name="factorName"]').fill('新增测试因子');
  await factorDialog.locator('[name="category"]').selectOption('OTHER');
  await factorDialog.locator('[name="sourceType"]').selectOption('INTERNAL_BENCHMARK');
  await factorDialog.locator('[name="quantity"]').fill('1');
  await factorDialog.locator('[name="unitCode"]').selectOption('EA');
  await factorDialog.locator('[name="manualUnitPriceTaxInclusive"]').fill('2.50');
  await factorDialog.locator('[name="priceSourceName"]').fill('测试企业基准');
  await factorDialog.locator('[name="priceEffectiveAt"]').fill('2026-08-29');
  await factorDialog.getByRole('button', { name: '添加因子' }).click();
  await expect(page.getByText('已添加因子 新增测试因子')).toBeVisible();
  expect(addedFactorPayload).toMatchObject({
    factorCode: 'TEST-FACTOR',
    factorName: '新增测试因子',
    manualUnitPriceTaxInclusive: '2.50',
    priceSourceName: '测试企业基准',
  });
  await expect(page.getByTestId('kt-matrix-edit-factor')).toHaveCount(14);

  await factorDialog
    .getByTestId('kt-matrix-edit-factor')
    .filter({ hasText: '新增测试因子' })
    .click();
  const editDialog = page.getByRole('dialog', { name: '规格成本模型 · PRESET-01' });
  await editDialog.locator('[name="manualUnitPriceTaxInclusive"]').fill('3.50');
  await editDialog.locator('[name="priceSourceName"]').fill('更新后企业基准');
  await editDialog.getByRole('button', { name: '保存因子' }).click();
  await expect(page.getByText('已更新因子 新增测试因子')).toBeVisible();
  expect(updatedFactorPayload).toMatchObject({
    factorName: '新增测试因子',
    manualUnitPriceTaxInclusive: '3.50',
    priceSourceName: '更新后企业基准',
  });
  await page.getByTestId('kt-matrix-edit-factor').filter({ hasText: '新增测试因子' }).click();
  await expect(editDialog.locator('[name="manualUnitPriceTaxInclusive"]')).toHaveValue('3.50');
  await expect(editDialog.locator('[name="priceSourceName"]')).toHaveValue('更新后企业基准');
  await editDialog.getByRole('button', { name: '关闭详情' }).click();
  await page.getByTestId('kt-matrix-open').first().click();

  const calculate = page.getByTestId('kt-matrix-calculate');
  const calculateExclusive = page.getByTestId('kt-matrix-calculate-exclusive');
  await calculate.click();
  await expect(calculate).toBeDisabled();
  await expect(calculateExclusive).toBeDisabled();
  releaseCalculation?.();
  await expect(page.getByText('已重新核算（含税成本）')).toBeVisible();
  await expect(page.getByTestId('kt-matrix-calculations')).toContainText('含税成本 · 20 ·');
  expect(calculationRequests).toBe(1);
  expect(calculationPayload).toMatchObject({ pricingMode: 'TAX_INCLUSIVE' });
  await expect(calculate).toBeEnabled();
  await expect(calculateExclusive).toBeEnabled();

  await page.setViewportSize({ width: 800, height: 900 });
  await expect(page.locator('.app-shell')).toHaveClass(/tablet/);
  await expect(page.locator('.commercial-workspace')).toHaveClass(/tablet/);
  await expect(page.getByTestId('kt-matrix-detail')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.app-shell')).toHaveClass(/mobile/);
  await expect(page.locator('.commercial-workspace')).toHaveClass(/mobile/);
  await page.getByTestId('kt-matrix-add-factor').click();
  const mobileDialog = page.getByRole('dialog', { name: '规格成本模型 · PRESET-01' });
  await expect(mobileDialog).toBeVisible();
  const mobileDialogBox = await mobileDialog.boundingBox();
  expect(mobileDialogBox?.width).toBeGreaterThanOrEqual(340);
  expect(mobileDialogBox?.width).toBeLessThanOrEqual(390);
  await mobileDialog.getByRole('button', { name: '关闭详情' }).click();
  await page.getByTestId('kt-matrix-open').first().click();

  const edit = page.getByTestId('kt-matrix-edit-factor').filter({ hasText: '成本因子 1' }).first();
  await expect(edit).toBeVisible();
  const editBox = await edit.boundingBox();
  expect(editBox?.x).toBeGreaterThanOrEqual(0);
  await expect
    .poll(async () => {
      const box = await edit.boundingBox();
      return (box?.x ?? Number.POSITIVE_INFINITY) + (box?.width ?? 0);
    })
    .toBeLessThanOrEqual(390);
  await edit.click();
  await expect(page.getByRole('dialog', { name: '规格成本模型 · PRESET-01' })).toBeVisible();
  await page
    .getByRole('dialog', { name: '规格成本模型 · PRESET-01' })
    .getByRole('button', { name: '关闭详情' })
    .click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);

  await testInfo.attach('cost-matrix-ledger-detail', {
    body: await page.screenshot(),
    contentType: 'image/png',
  });
});

test('preserves opportunity and solution scope from matrix decision into quote draft', async ({
  page,
}) => {
  const matrixId = '00000000-0000-4000-8000-000000000001';
  const calculationId = '00000000-0000-4000-8000-000000000002';
  const decisionId = '00000000-0000-4000-8000-000000000003';
  const solutionId = '00000000-0000-4000-8000-000000000004';
  const modelVersionId = '00000000-0000-4000-8000-000000000005';
  const policyVersionId = '00000000-0000-4000-8000-000000000006';
  let linkedToQuote = false;
  let costDecisionPayload: Record<string, unknown> | null = null;
  let createdQuote: Record<string, unknown> | null = null;
  const standardQuote = {
    basis: 'ORDER_TOTAL',
    lines: [
      { description: '人造草坪系统', quantity: '100', unitCode: 'M2' },
      { description: '铺装施工服务', quantity: '100', unitCode: 'M2' },
      { description: '项目技术服务', quantity: '1', unitCode: 'EA' },
    ],
  };

  await installSyntheticLogin(page, {
    employeeId: 'employee-commercial-admin',
    companyId: 'company-1',
    displayName: '商务管理员',
    employeeNumber: 'KT-COMMERCIAL-01',
    permissions: [
      'cost-matrix:read',
      'cost-matrix:calculate',
      'cost-model:read',
      'cost:read',
      'cost:evaluate',
      'technical-solution:read',
      'ctr:read',
      'sales-policy:read',
      'quote:read',
      'quote:create',
    ],
  });
  await page.route('**/api/v1/cost-matrix-calculations/*/quote-cost-decision', async (route) => {
    linkedToQuote = true;
    costDecisionPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 201,
      json: {
        id: decisionId,
        costDecisionId: decisionId,
        technicalSolutionRevisionId: solutionId,
        opportunityId: 'opportunity-1',
        currency: 'CNY',
        total: '2300',
        costBasis: 'ORDER_TOTAL',
        standardQuote,
      },
    });
  });
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/quote-preparation-ctrs')) {
      await route.fulfill({
        status: 200,
        json: {
          items: [{ id: 'ctr-version-1', status: 'APPROVED', opportunityId: 'opportunity-1' }],
        },
      });
      return;
    }
    if (
      route.request().method() === 'POST' &&
      url.pathname === '/api/v1/quotes/policy-evaluation'
    ) {
      await route.fulfill({ status: 201, json: { id: 'policy-evaluation-1', passed: true } });
      return;
    }
    if (route.request().method() === 'POST' && url.pathname === '/api/v1/quotes') {
      createdQuote = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 201,
        json: {
          ...createdQuote,
          id: 'quote-1',
          quoteId: 'quote-1',
          status: 'DRAFT',
          revision: 1,
          approvalRequired: false,
        },
      });
      return;
    }
    if (url.pathname.startsWith('/api/v1/auth/') || url.pathname.includes('/quote-cost-decision')) {
      await route.fallback();
      return;
    }
    const matrixDetail = {
      id: matrixId,
      code: 'PRESET-01',
      name: '景观草报价模型',
      currency: 'CNY',
      defaultTaxRate: '0.13',
      factors: [],
      calculations: [
        {
          id: calculationId,
          pricingMode: 'TAX_INCLUSIVE',
          directProductionCost: '18',
          reservedExpenseCost: '2',
          totalCost: '20',
          ...(linkedToQuote ? { costDecisionId: decisionId } : {}),
        },
      ],
      latestCalculation: {
        id: calculationId,
        pricingMode: 'TAX_INCLUSIVE',
        directProductionCost: '18',
        reservedExpenseCost: '2',
        totalCost: '20',
        ...(linkedToQuote ? { costDecisionId: decisionId } : {}),
      },
      auditTrail: [],
    };
    if (url.pathname === '/api/v1/cost-matrix-summaries') {
      await route.fulfill({
        status: 200,
        json: {
          items: [
            {
              ...matrixDetail,
              factors: undefined,
              calculations: undefined,
              auditTrail: undefined,
              factorCount: 0,
              missingPriceCount: 0,
              missingSourceCount: 0,
              needsRecalculation: false,
            },
          ],
          total: 1,
          page: 1,
          pageSize: 20,
        },
      });
      return;
    }
    if (url.pathname === `/api/v1/cost-matrices/${matrixId}`) {
      await route.fulfill({ status: 200, json: matrixDetail });
      return;
    }
    const itemsByPath: Record<string, unknown[]> = {
      '/api/v1/cost-matrices': [
        {
          id: matrixId,
          code: 'PRESET-01',
          name: '景观草报价模型',
          currency: 'CNY',
          defaultTaxRate: '0.13',
          factors: [],
          latestCalculation: {
            id: calculationId,
            pricingMode: 'TAX_INCLUSIVE',
            directProductionCost: '18',
            reservedExpenseCost: '2',
            totalCost: '20',
            ...(linkedToQuote ? { costDecisionId: decisionId } : {}),
          },
        },
      ],
      '/api/v1/cost-models': [
        {
          id: modelVersionId,
          code: 'COST-RULE',
          name: '企业成本规则',
          version: 1,
          status: 'PUBLISHED',
          currency: 'CNY',
        },
      ],
      '/api/v1/cost-evaluations': linkedToQuote
        ? [
            {
              id: decisionId,
              technicalSolutionRevisionId: solutionId,
              opportunityId: 'opportunity-1',
              currency: 'CNY',
              subtotal: '2300',
              total: '2300',
              costBasis: 'ORDER_TOTAL',
              standardQuote,
            },
          ]
        : [],
      '/api/v1/technical-solutions': [
        {
          id: solutionId,
          code: 'SOLUTION-01',
          revision: 1,
          status: 'FINAL',
          ctrVersionId: 'ctr-version-1',
          opportunityId: 'opportunity-1',
        },
      ],
      '/api/v1/ctrs': [{ id: 'ctr-version-1', status: 'APPROVED', opportunityId: 'opportunity-1' }],
      '/api/v1/sales-policies': [
        {
          id: policyVersionId,
          code: 'POLICY-01',
          version: 1,
          status: 'PUBLISHED',
        },
      ],
      '/api/v1/quotes': [],
    };
    await route.fulfill({ status: 200, json: { items: itemsByPath[url.pathname] ?? [] } });
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  await page.getByPlaceholder('账号').fill('KT-COMMERCIAL-01');
  await page.getByPlaceholder('密码').fill('not-a-real-secret');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.evaluate(() => (globalThis.location.hash = '#/costing'));
  await expect(page).toHaveURL(/#\/costing$/u);

  await page.getByTestId('kt-matrix-open').click();
  await expect(page.getByRole('heading', { name: '规格成本模型 · PRESET-01' })).toBeVisible();
  await page.getByTestId('kt-matrix-cost-model-version').selectOption(modelVersionId);
  await page.getByTestId('kt-matrix-technical-solution').selectOption(solutionId);
  await page.getByTestId('kt-matrix-cost-basis').check();
  await page.getByTestId('kt-matrix-turf-area').fill('100');
  await page.getByLabel('铺装数量（㎡）').fill('100');
  await page.getByLabel('铺装单位成本').fill('2');
  await page.getByLabel('项目技术服务数量').fill('1');
  await page.getByLabel('项目技术服务单位成本').fill('100');
  await page.getByTestId('kt-matrix-quote-decision').click();

  await expect(page).toHaveURL(/#\/quotes$/u);
  await page.getByTestId('kt-quote-create').click();
  const quoteDialog = page.getByRole('dialog', { name: '新建销售报价' });
  await expect(quoteDialog.getByRole('heading', { name: '新建销售报价', level: 3 })).toBeVisible();
  await expect(quoteDialog.locator('[name="costDecisionId"]')).toHaveValue(decisionId);
  await expect(quoteDialog.locator('[name="turfQuantity"]')).toHaveValue('100');
  await expect(quoteDialog.locator('[name="installationQuantity"]')).toHaveValue('100');
  await expect(quoteDialog.locator('[name="serviceQuantity"]')).toHaveValue('1');
  expect(costDecisionPayload).toMatchObject({
    costBasis: 'PER_M2',
    turfArea: '100',
    installationQuantity: '100',
    installationUnitCost: '2',
    serviceQuantity: '1',
    serviceUnitCost: '100',
  });
  await quoteDialog.locator('[name="turfPrice"]').fill('70');
  await quoteDialog.locator('[name="installationPrice"]').fill('4');
  await quoteDialog.locator('[name="servicePrice"]').fill('100');
  await quoteDialog.locator('[name="policyVersionId"]').selectOption(policyVersionId);
  await quoteDialog.locator('[name="quoteNumber"]').fill('Q-SCOPE-001');
  await quoteDialog.locator('[name="validUntil"]').fill('2027-12-31');
  await quoteDialog.getByRole('button', { name: '校验并创建报价' }).click();
  await expect(page.getByText('已创建报价 Q-SCOPE-001')).toBeVisible();
  expect(createdQuote).toMatchObject({
    quoteNumber: 'Q-SCOPE-001',
    opportunityId: 'opportunity-1',
    ctrVersionId: 'ctr-version-1',
    technicalSolutionRevisionId: solutionId,
    costDecisionId: decisionId,
    costTotal: '2300',
  });
});
