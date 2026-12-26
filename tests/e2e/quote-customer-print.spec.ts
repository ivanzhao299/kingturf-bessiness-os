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
  subtotal: '200003460.00',
  discount: '50.00',
  total: '200003410.00',
  lines: [
    {
      description: '运动草坪',
      quantity: '10.5',
      unitCode: 'M2',
      unitPrice: '100.00',
      total: '1050.00',
    },
    {
      description: '铺装施工服务',
      quantity: '10000000.5',
      unitCode: 'M2',
      unitPrice: '20',
      total: '200000010',
    },
    {
      description: '项目技术服务',
      quantity: '2',
      unitCode: 'EA',
      unitPrice: '1200',
      total: '2400',
    },
  ],
};

// Background graphics are optional in the print dialog. Check the ink on white paper.
function contrastOnPaper(color: string) {
  const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/u.exec(color);
  if (!rgb) throw new Error(`Expected opaque header ink, received ${color}`);
  const [red = 0, green = 0, blue = 0] = rgb.slice(1).map((part) => {
    const value = Number(part) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 1.05 / (0.2126 * red + 0.7152 * green + 0.0722 * blue + 0.05);
}

function fitsOnOneLine(cell: Element) {
  const range = document.createRange();
  range.selectNodeContents(cell);
  const bounds = cell.getBoundingClientRect();
  const rects = Array.from(range.getClientRects());
  return rects.length === 1 && rects.every((r) => r.left >= bounds.left && r.right <= bounds.right);
}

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
        '10000000.5',
        '200000010',
        'M2',
        '1050.00',
        '200003410.00',
        '有效期至',
        '签发日期',
      ])
        await expect(body).toContainText(value);
      await expect(body).toContainText(/2099[-/]0?6[-/]30/u);
      await expect(body).not.toContainText(
        /PRIVATE-|275\.411|724\.589|9999\.99|毛利|版本证据|成本|审批意见|第 2 版/u,
      );
      const layout = await popup.evaluate(() => {
        const table = document.querySelector('table.lines');
        const footerNode = document.querySelector('footer');
        const totalsNode = document.querySelector('.totals');
        if (!table || !footerNode || !totalsNode) throw new Error('Missing print elements');
        const footer = footerNode.getBoundingClientRect();
        const totals = totalsNode.getBoundingClientRect();
        const rows = Array.from(table.querySelectorAll('tbody tr'));
        const firstRow = rows[0];
        const lastRow = rows[rows.length - 1];
        if (!firstRow || !lastRow) throw new Error('Missing quote lines');
        return {
          screenWidth: document.documentElement.clientWidth,
          contentWidth: document.documentElement.scrollWidth,
          lastRowBottom: lastRow.getBoundingClientRect().bottom,
          totalsBottom: totals.bottom,
          footerTop: footer.top,
          footerPosition: getComputedStyle(footerNode).position,
          metadataLineCounts: Array.from(document.querySelectorAll('.meta td')).map((cell) => {
            const range = document.createRange();
            range.selectNodeContents(cell);
            return range.getClientRects().length;
          }),
          rowLabels: Array.from(firstRow.querySelectorAll('td')).map((cell) => cell.dataset.label),
          rowWidths: Array.from(firstRow.querySelectorAll('td')).map(
            (cell) => cell.getBoundingClientRect().width,
          ),
        };
      });
      expect(layout.contentWidth).toBeLessThanOrEqual(layout.screenWidth);
      expect(layout.metadataLineCounts).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
      expect(layout.footerPosition).toBe('static');
      expect(layout.footerTop).toBeGreaterThanOrEqual(layout.totalsBottom);
      expect(layout.totalsBottom).toBeGreaterThanOrEqual(layout.lastRowBottom);
      expect(layout.rowLabels).toEqual(['序号', '产品 / 服务', '数量', '单位', '单价', '金额']);
      expect(layout.rowWidths.every((value) => value > 0)).toBe(true);
      if (width === 390) {
        expect(layout.rowWidths[1]).toBeGreaterThan(100);
      }
      const numbers = popup.locator(
        '.lines tbody :is(td:nth-child(3), td:nth-child(5), td:nth-child(6))',
      );
      await expect(numbers).toHaveCount(9);
      for (const cell of await numbers.all()) expect(await cell.evaluate(fitsOnOneLine)).toBe(true);
      // A4 minus both 18 mm margins at 96 CSS pixels per inch.
      await popup.setViewportSize({ width: 657, height: 1000 });
      await popup.emulateMedia({ media: 'print' });
      const printLayout = await popup.evaluate(() => {
        const footer = document.querySelector('footer');
        if (!footer) throw new Error('Missing print footer');
        return {
          wrappedHeaders: Array.from(document.querySelectorAll('table.lines th')).filter((cell) => {
            const range = document.createRange();
            range.selectNodeContents(cell);
            return range.getClientRects().length !== 1;
          }).length,
          footer: getComputedStyle(footer).position,
          metadataRows: document.querySelectorAll('.meta tr').length,
          lines: document.querySelectorAll('table.lines tbody tr').length,
        };
      });
      expect(printLayout).toEqual({
        wrappedHeaders: 0,
        footer: 'static',
        metadataRows: 2,
        lines: 3,
      });
      const inks = await popup
        .locator('.lines th')
        .evaluateAll((cells) => cells.map((cell) => getComputedStyle(cell).color));
      expect(inks).toHaveLength(6);
      expect.soft(Math.min(...inks.map(contrastOnPaper))).toBeGreaterThanOrEqual(4.5);
      for (const cell of await numbers.all()) {
        expect.soft(await cell.evaluate(fitsOnOneLine), await cell.innerText()).toBe(true);
      }
      expect(await popup.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        657,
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
