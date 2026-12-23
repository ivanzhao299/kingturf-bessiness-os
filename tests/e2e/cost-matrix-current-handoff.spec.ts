import { expect, test } from '@playwright/test';
import { installSyntheticLogin } from './fixtures/browser-session';

test('hands an approved matrix cost directly into a preselected sales quote', async ({ page }) => {
  const matrixId = '00000000-0000-4000-8000-000000000001';
  const calculationId = '00000000-0000-4000-8000-000000000002';
  const decisionId = '00000000-0000-4000-8000-000000000003';
  const solutionId = '00000000-0000-4000-8000-000000000004';
  const modelVersionId = '00000000-0000-4000-8000-000000000005';
  const policyVersionId = '00000000-0000-4000-8000-000000000006';
  let linkedToQuote = false;
  let createdQuote: Record<string, unknown> | null = null;
  let policyEvaluationPayload: Record<string, unknown> | null = null;
  let costDecisionPayload: Record<string, unknown> | null = null;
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
    if (
      route.request().method() === 'POST' &&
      url.pathname === '/api/v1/quotes/policy-evaluation'
    ) {
      policyEvaluationPayload = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 201,
        json: { id: 'policy-evaluation-1', passed: true, reasons: [] },
      });
      return;
    }
    if (route.request().method() === 'POST' && url.pathname === '/api/v1/quotes') {
      const payload = route.request().postDataJSON() as Record<string, unknown>;
      createdQuote = {
        ...payload,
        id: 'quote-1',
        quoteId: 'quote-1',
        status: 'DRAFT',
        revision: 1,
        approvalRequired: false,
      };
      await route.fulfill({ status: 201, json: createdQuote });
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
              subtotal: '20',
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
      '/api/v1/opportunities/opportunity-1/quote-preparation-ctrs': [
        { id: 'ctr-version-1', status: 'APPROVED', opportunityId: 'opportunity-1' },
      ],
      '/api/v1/sales-policies': [
        {
          id: policyVersionId,
          code: 'POLICY-01',
          version: 1,
          status: 'PUBLISHED',
        },
      ],
      '/api/v1/quotes': createdQuote ? [createdQuote] : [],
    };
    await route.fulfill({ status: 200, json: { items: itemsByPath[url.pathname] ?? [] } });
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  await page.getByPlaceholder('账号').fill('KT-COMMERCIAL-01');
  await page.getByPlaceholder('密码').fill('not-a-real-secret');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.evaluate(() => {
    globalThis.location.hash = '#/costing';
  });
  await expect(page).toHaveURL(/#\/costing$/u);

  await page.locator('[data-testid="kt-matrix-open"]').click();
  await expect(page.getByRole('heading', { name: '规格成本模型 · PRESET-01' })).toBeVisible();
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
  await quoteDialog.locator('[name="turfPrice"]').fill('70');
  await quoteDialog.locator('[name="installationPrice"]').fill('4');
  await quoteDialog.locator('[name="servicePrice"]').fill('100');
  await quoteDialog.locator('[name="policyVersionId"]').selectOption(policyVersionId);
  await quoteDialog.locator('[name="quoteNumber"]').fill('Q-MVP-001');
  await quoteDialog.locator('[name="validUntil"]').fill('2027-12-31');
  await quoteDialog.getByRole('button', { name: '校验并创建报价' }).click();
  await expect(page.getByText('已创建报价 Q-MVP-001')).toBeVisible();
  expect(policyEvaluationPayload).toMatchObject({
    costDecisionId: decisionId,
    policyVersionId,
    lines: [
      { description: '人造草坪系统', quantity: '100', unitCode: 'M2' },
      { description: '铺装施工服务', quantity: '100', unitCode: 'M2' },
      { description: '项目技术服务', quantity: '1', unitCode: 'EA' },
    ],
  });
  expect(costDecisionPayload).toMatchObject({
    costBasis: 'PER_M2',
    turfArea: '100',
    installationQuantity: '100',
    installationUnitCost: '2',
    serviceQuantity: '1',
    serviceUnitCost: '100',
  });
  expect(createdQuote).toMatchObject({
    quoteNumber: 'Q-MVP-001',
    opportunityId: 'opportunity-1',
    ctrVersionId: 'ctr-version-1',
    technicalSolutionRevisionId: solutionId,
    costDecisionId: decisionId,
    policyVersionId,
    policyEvaluationId: 'policy-evaluation-1',
    costTotal: '2300',
    lines: [
      { description: '人造草坪系统', quantity: '100', unitCode: 'M2' },
      { description: '铺装施工服务', quantity: '100', unitCode: 'M2' },
      { description: '项目技术服务', quantity: '1', unitCode: 'EA' },
    ],
  });
});
