import { expect, test, type Response } from '@playwright/test';

type DirectoryResult = Readonly<{
  items: readonly Readonly<{ employeeId: string; employeeNumber: string }>[];
}>;

async function resultOf(response: Response): Promise<DirectoryResult> {
  return (await response.json()) as DirectoryResult;
}

const viewports = [
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
  { name: 'mobile', viewport: { width: 390, height: 844 } },
] as const;

for (const entry of viewports) {
  test.describe(`3B directory ${entry.name}`, () => {
    test.use({ viewport: entry.viewport });

    test('reaches the ninth, 101st, and 201st records without gaps or duplicates', async ({
      page,
    }) => {
      const prefix = 'MVP3B-';
      const login = process.env.KINGTURF_ADMIN_LOGIN ?? '';
      const password = process.env.KINGTURF_ADMIN_PASSWORD ?? '';
      expect(login).not.toBe('');
      expect(password).not.toBe('');

      await page.goto('/');
      await page.getByPlaceholder('账号').fill(login);
      await page.getByPlaceholder('密码').fill(password);
      const loginResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === '/api/v1/auth/login',
      );
      await page.getByRole('button', { name: '登录', exact: true }).click();
      expect((await loginResponsePromise).status()).toBe(200);

      await page.goto('/#/governance/identity');
      const directory = page.getByTestId('kt-identity-page');
      await expect(directory).toBeVisible();
      await directory.getByRole('combobox', { name: '账号状态' }).selectOption('');
      await directory.getByRole('combobox', { name: '排序' }).selectOption('number');
      await directory.getByRole('combobox', { name: '每页' }).selectOption('100');
      await directory.getByRole('searchbox', { name: '账号查询' }).fill(prefix);
      const firstResponse = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === '/api/v1/user-access-profiles' && url.searchParams.get('q') === prefix
        );
      });
      await directory.getByRole('button', { name: '查询', exact: true }).click();
      const pageData: DirectoryResult[] = [];
      const first = await firstResponse;
      expect(first.status()).toBe(200);
      pageData.push(await resultOf(first));
      await expect(directory.locator('tr').filter({ hasText: `${prefix}00009` })).toHaveCount(1);

      for (const ordinal of [101, 201]) {
        const nextPage = page.waitForResponse((response) => {
          const url = new URL(response.url());
          return (
            url.pathname === '/api/v1/user-access-profiles' && url.searchParams.get('q') === prefix
          );
        });
        await page.getByTestId('kt-directory-next').click();
        const response = await nextPage;
        expect(response.status()).toBe(200);
        const data = await resultOf(response);
        pageData.push(data);
        const employeeNumber = `${prefix}${String(ordinal).padStart(5, '0')}`;
        expect(data.items[0]?.employeeNumber).toBe(employeeNumber);
        await expect(directory.locator('tr').filter({ hasText: employeeNumber })).toHaveCount(1);
      }

      expect(pageData.map((result) => result.items.length)).toEqual([100, 100, 100]);
      const firstThreeHundred = pageData.flatMap((result) => result.items);
      expect(new Set(firstThreeHundred.map((row) => row.employeeId)).size).toBe(300);
      expect(firstThreeHundred.map((row) => row.employeeNumber)).toEqual(
        Array.from({ length: 300 }, (_, index) => `${prefix}${String(index + 1).padStart(5, '0')}`),
      );
      const domRows = await directory.locator('tbody tr').count();
      expect(domRows).toBe(100);

      const samples: number[] = [];
      for (let index = 0; index < 10; index += 1) {
        for (const button of ['上一页', '下一页']) {
          const start = performance.now();
          const responsePromise = page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
              url.pathname === '/api/v1/user-access-profiles' &&
              url.searchParams.get('q') === prefix
            );
          });
          await page.getByRole('button', { name: button, exact: true }).click();
          const response = await responsePromise;
          expect(response.status()).toBe(200);
          expect((await resultOf(response)).items).toHaveLength(100);
          samples.push(performance.now() - start);
        }
      }

      const filter = `${prefix}00009`;
      const filteredResponse = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === '/api/v1/user-access-profiles' && url.searchParams.get('q') === filter
        );
      });
      await directory.getByRole('searchbox', { name: '账号查询' }).fill(filter);
      await directory.getByRole('button', { name: '查询', exact: true }).click();
      const filtered = await filteredResponse;
      expect(filtered.status()).toBe(200);
      expect((await resultOf(filtered)).items.map((row) => row.employeeNumber)).toEqual([filter]);
      await expect(directory.getByLabel('账号目录工具栏').getByRole('status')).toContainText(
        '第 1 页',
      );
      await expect(directory.locator('tbody tr')).toHaveCount(1);

      const sorted = [...samples].sort((left, right) => left - right);
      const p50 = sorted[Math.ceil(0.5 * sorted.length) - 1] ?? 0;
      const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1] ?? 0;
      const result = {
        viewport: entry.name,
        fixtureRows: 10000,
        visibleOrdinals: [9, 101, 201],
        uniqueFirst300: new Set(firstThreeHundred.map((row) => row.employeeId)).size,
        domRows: domRows,
        responseSamples: samples.length,
        responseP50Ms: Number(p50.toFixed(2)),
        responseP95Ms: Number(p95.toFixed(2)),
        changedFilterReturnsPageOne: true,
      };
      console.log(`3B_DIRECTORY_RESULT ${JSON.stringify(result)}`);
      await test.info().attach(`3b-directory-${entry.name}.json`, {
        contentType: 'application/json',
        body: JSON.stringify(result, null, 2),
      });
    });
  });
}
