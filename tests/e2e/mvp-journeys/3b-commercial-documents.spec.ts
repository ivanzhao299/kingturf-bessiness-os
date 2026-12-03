import { expect, test, type Locator, type Page } from '@playwright/test';

async function login(page: Page): Promise<void> {
  const loginName = process.env.KINGTURF_ADMIN_LOGIN ?? '';
  const password = process.env.KINGTURF_ADMIN_PASSWORD ?? '';
  expect(loginName).not.toBe('');
  expect(password).not.toBe('');
  await page.goto('/');
  await page.getByPlaceholder('账号').fill(loginName);
  await page.getByPlaceholder('密码').fill(password);
  const response = page.waitForResponse(
    (item) =>
      item.request().method() === 'POST' && new URL(item.url()).pathname === '/api/v1/auth/login',
  );
  await page.getByRole('button', { name: '登录', exact: true }).click();
  expect((await response).status()).toBe(200);
}

async function nextApiPage(
  page: Page,
  container: Locator,
  path: string,
  query: string,
): Promise<unknown> {
  const responsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === path &&
      url.searchParams.get('q') === query &&
      Boolean(url.searchParams.get('cursor'))
    );
  });
  await container.getByRole('button', { name: '继续加载', exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  return response.json();
}

const viewports = [
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
  { name: 'mobile', viewport: { width: 390, height: 844 } },
] as const;

for (const entry of viewports) {
  test.describe(`3B business deep pages ${entry.name}`, () => {
    test.use({ viewport: entry.viewport });

    test('customer, opportunity, and online document controls reach deep results', async ({
      page,
    }) => {
      await login(page);
      const count = 250;
      const customerPrefix = 'MVP3B-CUST-';
      const opportunityPrefix = 'MVP3B-OPP-';

      await page.goto('/#/customers');
      const customers = page.getByTestId('kt-customer-page');
      await expect(customers).toBeVisible();
      const customerSearch = customers.getByTestId('kt-customer-search');
      const customerFirst = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === '/api/v1/customers' && url.searchParams.get('q') === customerPrefix;
      });
      await customerSearch.fill(customerPrefix);
      let customerData = await customerFirst.then(async (response) => {
        expect(response.status()).toBe(200);
        return (await response.json()) as {
          items: { customerNumber: string }[];
          nextCursor: string | null;
        };
      });
      const customerRows = customerData.items.map((item) => item.customerNumber);
      const customerPageSizes = [customerData.items.length];
      for (let index = 0; index < 4; index += 1) {
        customerData = (await nextApiPage(
          page,
          customers,
          '/api/v1/customers',
          customerPrefix,
        )) as typeof customerData;
        customerRows.push(...customerData.items.map((item) => item.customerNumber));
        customerPageSizes.push(customerData.items.length);
      }
      expect(customerPageSizes).toEqual([50, 50, 50, 50, 50]);
      expect(customerRows).toHaveLength(count);
      expect(new Set(customerRows).size).toBe(count);
      expect(customerRows).toEqual(
        Array.from(
          { length: count },
          (_, index) => `MVP3B-CUST-${String(index + 1).padStart(4, '0')}`,
        ),
      );
      expect(customerRows[200]).toBe('MVP3B-CUST-0201');
      await expect(customers.locator('tbody tr')).toHaveCount(count);
      await expect(customers.locator('tr').filter({ hasText: 'MVP3B-CUST-0201' })).toHaveCount(1);

      await page.goto('/#/opportunities');
      const opportunities = page.getByTestId('kt-opportunity-page');
      await expect(opportunities).toBeVisible();
      await opportunities.getByTestId('kt-opportunity-view-list').click();
      const opportunityFirst = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === '/api/v1/opportunities' &&
          url.searchParams.get('q') === opportunityPrefix
        );
      });
      await opportunities.getByTestId('kt-opportunity-search').fill(opportunityPrefix);
      let opportunityData = await opportunityFirst.then(async (response) => {
        expect(response.status()).toBe(200);
        return (await response.json()) as {
          items: { name: string }[];
          nextCursor: string | null;
        };
      });
      const opportunityRows = opportunityData.items.map((item) => item.name);
      const opportunityPageSizes = [opportunityData.items.length];
      for (let index = 0; index < 4; index += 1) {
        opportunityData = (await nextApiPage(
          page,
          opportunities,
          '/api/v1/opportunities',
          opportunityPrefix,
        )) as typeof opportunityData;
        opportunityRows.push(...opportunityData.items.map((item) => item.name));
        opportunityPageSizes.push(opportunityData.items.length);
      }
      expect(opportunityPageSizes).toEqual([50, 50, 50, 50, 50]);
      expect(opportunityRows).toHaveLength(count);
      expect(new Set(opportunityRows).size).toBe(count);
      expect(opportunityRows).toEqual(
        Array.from(
          { length: count },
          (_, index) => `MVP3B-OPP-${String(index + 1).padStart(4, '0')}`,
        ),
      );
      expect(opportunityRows[200]).toBe('MVP3B-OPP-0201');
      await expect(opportunities.locator('tbody tr')).toHaveCount(count);
      await expect(opportunities.locator('tr').filter({ hasText: 'MVP3B-OPP-0201' })).toHaveCount(
        1,
      );

      await page.goto('/#/opportunities');
      const documentPanel = page.locator(
        'section.contextual-documents[data-route-view="opportunities"]',
      );
      await expect(documentPanel).toBeVisible();
      const documentSearch = documentPanel.getByRole('searchbox', { name: '按文档标题搜索' });
      await documentSearch.fill('MVP3B-DOC-');
      const documentFirst = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === '/api/v1/business-documents' &&
          url.searchParams.get('q') === 'MVP3B-DOC-'
        );
      });
      await documentPanel.getByRole('button', { name: '搜索', exact: true }).click();
      const documentResponse = await documentFirst;
      expect(documentResponse.status()).toBe(200);
      const firstDocumentPage = (await documentResponse.json()) as {
        items: { id: string; title: string }[];
        total: number;
      };
      expect(firstDocumentPage.total).toBe(210);
      const documentRows: { id: string; title: string }[] = firstDocumentPage.items;
      const documentPageSizes = [firstDocumentPage.items.length];
      for (let index = 0; index < 25; index += 1) {
        const pageData = (await nextApiPage(
          page,
          documentPanel,
          '/api/v1/business-documents',
          'MVP3B-DOC-',
        )) as {
          items: { id: string; title: string }[];
          total: number;
        };
        expect(pageData.total).toBe(210);
        documentRows.push(...pageData.items);
        documentPageSizes.push(pageData.items.length);
      }
      expect(documentPageSizes).toEqual(Array.from({ length: 26 }, () => 8));
      expect(documentRows).toHaveLength(208);
      expect(new Set(documentRows.map((item) => item.id)).size).toBe(208);
      expect(documentRows.map((item) => item.title)).toEqual(
        Array.from(
          { length: 208 },
          (_, index) => `MVP3B-DOC-${String(index + 1).padStart(4, '0')}`,
        ),
      );
      expect(documentRows[200]?.title).toBe('MVP3B-DOC-0201');
      await expect(documentPanel.getByRole('button', { name: /MVP3B-DOC-0201/ })).toHaveCount(1);
      await expect(
        documentPanel
          .locator('.business-document-register-results button')
          .filter({ hasText: 'MVP3B-DOC-' }),
      ).toHaveCount(208);
      console.log(
        `3B_DEEP_PAGE_RESULT ${JSON.stringify({ viewport: entry.name, customers: customerRows.length, customerOrdinal201: customerRows[200], opportunities: opportunityRows.length, opportunityOrdinal201: opportunityRows[200], documents: documentRows.length, documentOrdinal201: documentRows[200]?.title, pageSizes: { customer: 50, opportunity: 50, documents: 8 } })}`,
      );
    });
  });
}
