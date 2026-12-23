import { expect, test } from '@playwright/test';
import { installSyntheticLogin } from './fixtures/browser-session';

const revisionId = '33333333-3333-4333-8333-333333333333';
const internal = {
  margin: '275.411',
  marginBasisPoints: 2754,
  costTotal: '724.589',
  costDecisionId: 'PRIVATE-COST-REF',
  policyVersionId: 'PRIVATE-POLICY-REF',
  ctrVersionId: 'PRIVATE-DEMAND-REF',
  issuedSnapshotHash: 'PRIVATE-SNAPSHOT-REF',
};
const customer = {
  quoteNumber: 'Q-CUSTOMER-01',
  revision: 1,
  status: 'ISSUED',
  issuedAt: '2026-12-21T17:00:00.000Z',
  validUntil: '2099-06-30T23:59:59.000Z',
  currency: 'CNY',
  subtotal: '1050.00',
  discount: '50.00',
  total: '1000.00',
  lines: [
    {
      description: '运动草坪',
      quantity: '10.5',
      unitCode: 'M2',
      unitPrice: '100.00',
      total: '1050.00',
    },
  ],
};

for (const width of [1440, 390]) {
  for (const fieldProject of [false, true]) {
    const kind = fieldProject ? 'field' : 'standard';
    test(`prints only the selected issued customer revision · ${kind} · ${String(width)}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await installSyntheticLogin(page, {
        employeeId: 'employee-1',
        companyId: 'company-1',
        employeeNumber: 'EMP-01',
        displayName: '报价验证',
        permissions: ['quote:read'],
      });
      const requested: string[] = [];
      await page.route('**/api/v1/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.startsWith('/api/v1/auth/')) return route.fallback();
        if (path.endsWith('/customer-print')) {
          requested.push(path);
          // Extra synthetic private fields also exercise the renderer independently of the API.
          return route.fulfill({ json: { ...customer, fieldProject, ...internal } });
        }
        const selected = {
          ...customer,
          ...internal,
          id: revisionId,
          fieldProject,
          lines: [],
          total: '9999.99',
        };
        const items =
          path === '/api/v1/quotes'
            ? [{ ...selected, id: 'other-version', revision: 2 }, selected]
            : [];
        return route.fulfill({ json: { items } });
      });
      await page.goto('/');
      await page.getByPlaceholder('账号').fill('EMP-01');
      await page.getByPlaceholder('密码').fill('synthetic-quote-only');
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.getByPlaceholder('密码')).toHaveCount(0);
      await page.goto('/#/quotes');
      await page
        .getByRole('row')
        .filter({ hasText: '第 1 版' })
        .getByTestId('kt-quote-open')
        .click();
      const pending = page.context().waitForEvent('page');
      await page.getByTestId('kt-quote-print').click();
      const popup = await pending;
      await expect(
        popup.getByRole('heading', {
          name: fieldProject ? '场地报价单（人民币未税）' : '正式报价单',
          exact: true,
        }),
      ).toBeVisible();
      expect(requested).toEqual([`/api/v1/quotes/${revisionId}/customer-print`]);
      const body = popup.locator('body');
      for (const value of [
        'Q-CUSTOMER-01',
        '第 1 版',
        '运动草坪',
        '10.5',
        'M2',
        '1050.00',
        '1000.00',
        '有效期至',
        '签发日期',
      ])
        await expect(body).toContainText(value);
      await expect(body).toContainText(/2099[-/]0?6[-/]30/u);
      await expect(body).not.toContainText(
        /PRIVATE-|275\.411|724\.589|9999\.99|毛利|版本证据|成本|审批意见|第 2 版/u,
      );
      const pdf = await popup.pdf({
        format: 'A4',
        path: testInfo.outputPath(`customer-${kind}-${String(width)}.pdf`),
      });
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      await popup.close();
    });
  }
}
