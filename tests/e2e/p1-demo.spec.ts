import { expect, test, type Page } from '@playwright/test';
import { openNavigation } from './mobile-navigation';
import type { AppRoute } from '../../apps/web/src/shared/navigation';

const login = process.env.KINGTURF_ADMIN_LOGIN ?? 'admin';
const password = process.env.KINGTURF_ADMIN_PASSWORD;

async function openRoute(page: Page, route: AppRoute): Promise<void> {
  const parent = page.locator(`[data-nav-routes~="${route}"]`);
  await expect(parent).toBeAttached();
  await openNavigation(page);
  if ((await parent.isVisible()) && (await parent.getAttribute('aria-expanded')) !== 'true')
    await parent.click();
  const menu = page.locator(`[data-app-route="${route}"]`);
  await menu.click();
  await expect(menu).toHaveAttribute('aria-current', 'page');
  await expect(
    page
      .locator(
        `.commercial-workspace > [data-route-view~="${route}"][data-commercial-data-state="ready"]`,
      )
      .first(),
  ).toBeVisible();
}

async function openAuthenticatedWorkspace(page: Page): Promise<void> {
  if (!password) throw new Error('KINGTURF_ADMIN_PASSWORD is required');
  await page.goto('/');
  await page.getByPlaceholder('账号').fill(login);
  await page.getByPlaceholder('密码').fill(password);
  const loggedIn = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/v1/auth/login') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '登录', exact: true }).click();
  const response = await loggedIn;
  expect(response.ok()).toBeTruthy();
  await openRoute(page, 'opportunities');
  await expect(page.getByRole('heading', { name: '商机阶段看板' })).toBeVisible();
}

async function checkCommissionPeriodDialog(page: Page): Promise<void> {
  const trigger = page.getByTestId('kt-commission-period-open');
  await expect(trigger).toBeVisible();
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: '开启佣金期间', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.and(page.locator('dialog:modal'))).toHaveCount(1);
  await expect(dialog.locator('[name="period"]')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
}

test('shows approved, rejected, and expired credit evidence', async ({ page }, testInfo) => {
  await openAuthenticatedWorkspace(page);
  await openRoute(page, 'credit-review');
  // U3-COM-7：信用审查控制台化后，决定卡片渲染于迁移宿主（data-testid 定位）。
  const workbench = page.locator('[data-testid="kt-commercial-credit"]');
  await expect(workbench).toBeVisible();
  // 控制台主列表（DataTable 行）：每行含状态徽标与申请/敞口/额度三金额（displayMoney 数字形态）。
  const seeded = workbench.locator('tbody tr', { hasText: '¥950,000' });
  await expect(seeded).toHaveCount(3);
  await expect(seeded.filter({ hasText: '信用已批准' })).toContainText('¥0');
  for (const status of ['信用已拒绝', '信用已过期']) {
    await expect(seeded.filter({ hasText: status })).toContainText('¥0');
    await expect(seeded.filter({ hasText: status })).toContainText('¥5,000,000');
  }
  await expect(seeded).toContainText(['¥5,000,000', '¥5,000,000', '¥5,000,000']);
  await testInfo.attach('credit-outcomes-desktop', {
    body: await workbench.screenshot(),
    contentType: 'image/png',
  });
});

test('shows the released order, partial AR, payment, and reconciliation evidence', async ({
  page,
}, testInfo) => {
  await openAuthenticatedWorkspace(page);
  await openRoute(page, 'sales-orders');
  const order = page.locator('.order-workbench');
  const ar = page.getByTestId('kt-ar-console');
  const payment = page.getByTestId('kt-payment-console');
  await expect(order.getByText('SO-KT-P1-DEMO', { exact: true })).toBeVisible();
  await expect(order.getByText('¥950,000', { exact: true })).toBeVisible();
  await testInfo.attach('order-desktop', {
    body: await order.screenshot(),
    contentType: 'image/png',
  });
  await openRoute(page, 'receivables');
  const seededAr = ar.getByRole('row').filter({
    has: page.getByTestId('kt-ar-number').getByText('INV-KT-P1-DEMO', { exact: true }),
  });
  await expect(seededAr.getByTestId('kt-ar-number')).toBeVisible();
  await expect(seededAr.getByTestId('kt-ar-remaining')).toHaveText('¥0');
  await testInfo.attach('receivable-desktop', {
    body: await ar.screenshot(),
    contentType: 'image/png',
  });
  await openRoute(page, 'payments');
  const seededPayment = payment.getByRole('row').filter({
    has: page.getByTestId('kt-payment-reference').getByText('BANK-KT-P1-DEMO', { exact: true }),
  });
  await expect(seededPayment.getByTestId('kt-payment-reference')).toBeVisible();
  await expect(seededPayment.getByTestId('kt-payment-remaining')).toHaveText('¥0');
  const latestRun = payment
    .getByTestId('kt-payment-runs')
    .getByTestId('kt-payment-run-hash')
    .first();
  await expect(latestRun).toBeVisible();
  await expect(latestRun).toHaveText(/^[0-9a-f]{12}$/u);
  await testInfo.attach('payment-reconciliation-desktop', {
    body: await payment.screenshot(),
    contentType: 'image/png',
  });
});

test('keeps the P1 evidence usable on a mobile viewport', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openAuthenticatedWorkspace(page);
  // Fixed assertion sites identify the failed page without exporting raw private diagnostics.
  await openRoute(page, 'credit-review');
  await expect(page.locator('[data-testid="kt-commercial-credit"]')).toBeVisible();
  await openRoute(page, 'contracts');
  await expect(page.locator('.contract-workbench')).toBeVisible();
  await openRoute(page, 'sales-orders');
  await expect(page.locator('.order-workbench')).toBeVisible();
  await openRoute(page, 'receivables');
  await expect(page.getByTestId('kt-ar-page')).toBeVisible();
  await openRoute(page, 'payments');
  await expect(page.getByTestId('kt-payment-page')).toBeVisible();
  await openRoute(page, 'commissions');
  await expect(page.locator('.commission-workbench')).toBeVisible();
  await checkCommissionPeriodDialog(page);
  await openRoute(page, 'order-360');
  await expect(page.locator('.order-360-workbench')).toBeVisible();
  await openRoute(page, 'business-risks');
  await expect(page.locator('.risk-workbench')).toBeVisible();
  await openRoute(page, 'overview');
  await expect(page.locator('.executive-dashboard')).toBeVisible();
  await openRoute(page, 'manufacturing-master');
  await expect(page.locator('.manufacturing-workbench')).toBeVisible();
  await openRoute(page, 'procurement');
  await expect(page.locator('.procurement-workbench')).toBeVisible();
  await openRoute(page, 'material-planning');
  await expect(page.locator('.mrp-workbench')).toBeVisible();
  await openRoute(page, 'production-orders');
  await expect(page.getByTestId('production-workbench')).toBeVisible();
  await expect(page.locator('.commercial-workspace textarea[aria-label$="JSON 请求"]')).toHaveCount(
    0,
  );
  await openRoute(page, 'sales-orders');
  await testInfo.attach('order-to-cash-mobile', {
    body: await page.locator('.order-workbench').screenshot(),
    contentType: 'image/png',
  });
});

test('shows the permission-bounded Order 360 summary and evidence timeline', async ({
  page,
}, testInfo) => {
  await openAuthenticatedWorkspace(page);
  await openRoute(page, 'order-360');
  const workbench = page.locator('.order-360-workbench');
  await expect(workbench).toBeVisible();
  const summary = workbench.locator('.order-360-card', { hasText: 'SO-KT-P1-DEMO' });
  await summary.getByRole('button', { name: '查看全链路证据', exact: true }).click();
  const card = workbench.locator('.order-360-detail .order-360-card', { hasText: 'SO-KT-P1-DEMO' });
  await expect(card).toBeVisible();
  await expect(card.getByText('¥950,000 · 已放行', { exact: true })).toBeVisible();
  await expect(
    card.getByText(/报价 Q-KT-P1-DEMO · 信用 已批准 · 合同 CT-KT-P1-DEMO/u),
  ).toBeVisible();
  await expect(card.getByText('当前未发现活动异常', { exact: true })).toBeVisible();
  await expect(card.getByText(/应收 1 · 回款 2 ·/u)).toBeVisible();
  await expect(card.getByText(/佣金 1 · 风险 1 · 证据 18/u)).toBeVisible();
  await expect(card.locator('.order-360-timeline > li')).toHaveCount(18);
  for (const event of [
    'OPPORTUNITY_CREATED',
    'QUOTE_ISSUED',
    'CREDIT_DECIDED',
    'CONTRACT_SIGNED',
    'ORDER_RELEASED',
    'AR_POSTED',
    'PAYMENT_RECEIVED',
    'COMMISSION_CLAWED_BACK',
    'RISK_EVALUATED',
    'RISK_TASK_CLOSED',
  ])
    await expect(card.getByTitle(`事件编码：${event}`, { exact: true }).first()).toBeVisible();
  await testInfo.attach('order-360-evidence-desktop', {
    body: await workbench.screenshot(),
    contentType: 'image/png',
  });
});

test('shows commission economics and the immutable control ledger', async ({ page }, testInfo) => {
  await openAuthenticatedWorkspace(page);
  await openRoute(page, 'commissions');
  const workbench = page.locator('.commission-workbench');
  await expect(workbench).toBeVisible();
  await expect(
    workbench.locator('.version-pin').filter({ hasText: 'COM-KT-P1-2026 第 1 版' }).first(),
  ).toBeVisible();
  const card = workbench.locator('.commission-card', { hasText: 'SO-KT-P1-DEMO' });
  await expect(card.getByText('¥28,500', { exact: true })).toBeVisible();
  await expect(card.getByText('已追回', { exact: true })).toBeVisible();
  await expect(card.getByText(/1 · 已计提/)).toBeVisible();
  await expect(card.getByText(/2 · 已冻结/)).toBeVisible();
  await expect(card.getByText(/3 · 已释放/)).toBeVisible();
  await expect(card.getByText(/4 · 已支付/)).toBeVisible();
  await expect(card.getByText(/5 · 已追回/)).toBeVisible();
  await checkCommissionPeriodDialog(page);
  await testInfo.attach('commission-ledger-desktop', {
    body: await workbench.screenshot(),
    contentType: 'image/png',
  });
});

test('shows explainable risk findings and the closed responsibility trail', async ({
  page,
}, testInfo) => {
  await openAuthenticatedWorkspace(page);
  await openRoute(page, 'business-risks');
  const workbench = page.locator('.risk-workbench');
  await expect(workbench).toBeVisible();
  const card = workbench.locator('.risk-card', { hasText: 'SO-KT-P1-DEMO' });
  await expect(card.getByText('高风险 · 45 分', { exact: true })).toBeVisible();
  await expect(card.getByText('已关闭', { exact: true })).toBeVisible();
  await expect(card.getByText(/毛利率低于政策门槛：实际 2410 \/ 门槛 2500/u)).toBeVisible();
  for (const [state, label] of [
    ['OPEN', '待处理'],
    ['ACKNOWLEDGED', '已确认'],
    ['ESCALATED', '已升级'],
    ['CLOSED', '已关闭'],
  ] as const)
    await expect(
      card.getByText(new RegExp(`· ${label} ·`, 'u')),
      `risk state ${state}`,
    ).toBeVisible();
  await testInfo.attach('risk-task-evidence-desktop', {
    body: await workbench.screenshot(),
    contentType: 'image/png',
  });
});

test('shows server-calculated executive KPIs with source and responsibility drilldowns', async ({
  page,
}, testInfo) => {
  await openAuthenticatedWorkspace(page);
  await openRoute(page, 'overview');
  const dashboard = page.locator('.executive-dashboard');
  await expect(dashboard).toBeVisible();
  await expect(dashboard.getByRole('heading', { name: '管理驾驶舱' })).toBeVisible();
  const metric = (name: string) => dashboard.getByTestId(`dashboard-metric-${name}`);
  for (const [key, hint, value] of [
    ['bookedRevenue', 'CNY · 按订单创建日期', '950000'],
    ['grossMargin', 'CNY · 按期间订单绑定的报价估算', '229000'],
    ['cashCollected', 'CNY · 按核销分录入账日期', '950000'],
    ['openReceivable', 'CNY · 当前未核销发票余额减未用贷项', '0'],
    ['activeRisks', '项 · 按当前责任任务状态', '0'],
  ] as const) {
    await expect(metric(key).locator('.stat-card-value')).toHaveText(value);
    await expect(metric(key).locator('.stat-card-hint')).toHaveText(hint);
  }
  await expect(
    dashboard.getByTestId('dashboard-source-bookedRevenue').getByText(/来源 sales_orders/u),
  ).toBeVisible();
  await expect(dashboard.getByText(/SO-KT-P1-DEMO/u)).toBeVisible();
  const activeRisks = dashboard.getByRole('article', { name: '风险责任明细（当前活动）' });
  await expect(activeRisks.getByText('暂无记录', { exact: true })).toBeVisible();
  await expect(activeRisks.getByRole('link', { name: '进入来源工作台' })).toHaveAttribute(
    'href',
    '#/business-risks',
  );
  await testInfo.attach('executive-dashboard-desktop', {
    body: await dashboard.screenshot(),
    contentType: 'image/png',
  });
});

test('shows published manufacturing versions, BOM substitute evidence, and ordered operations', async ({
  page,
}, testInfo) => {
  await openAuthenticatedWorkspace(page);
  // MFG-3B：物料 / BOM / 工艺路线三个控制台各自成为一条制造主数据子路由——逐条进入，各断言
  // 自己的那段编码可见。「已发布 · 第 1 版」与「发布版本」两条断言原样保留（同样的匹配、同样
  // 自动重试），作用域由原来的 .manufacturing-workbench 改为三个控制台宿主的并集（宿主在登录
  // 时已全部挂载，不在当前路由的也计入）。合计口径守恒：物料 4（演示种子的四个物料版本均为
  // 已发布）+ BOM 1 + 工艺路线 1 = 6。
  const consoles = page.locator(
    '[data-testid="kt-mfg-items"], [data-testid="kt-mfg-boms"], [data-testid="kt-mfg-routings"]',
  );
  await openRoute(page, 'manufacturing/items');
  await expect(
    page.locator('[data-testid="kt-mfg-items"]').getByText('FG-KT-PRO-50', { exact: true }),
  ).toBeVisible();
  await openRoute(page, 'manufacturing/boms');
  await expect(
    page.locator('[data-testid="kt-mfg-boms"]').getByText('BOM-KT-PRO-50', { exact: true }),
  ).toBeVisible();
  await openRoute(page, 'manufacturing/routings');
  const routings = page.locator('[data-testid="kt-mfg-routings"]');
  await expect(routings.getByText('RT-KT-PRO-50', { exact: true })).toBeVisible();
  await expect(consoles.getByText('已发布 · 第 1 版')).toHaveCount(6);
  await expect(consoles.getByText('发布版本')).toHaveCount(0);
  await testInfo.attach('manufacturing-routings-desktop', {
    body: await routings.screenshot(),
    contentType: 'image/png',
  });
});

test('shows supplier qualification, received purchase order, receipt, and derived lot balance', async ({
  page,
}, testInfo) => {
  await openAuthenticatedWorkspace(page);
  // PROC-2：供应商 / 询价 / 采购订单 / 收货四个控制台各自成为一条采购子路由——逐条进入，
  // 在对应子路由的控制台宿主内断言；PROC-6A 的供应商报价也有独立子路由。
  await openRoute(page, 'procurement/suppliers');
  const suppliers = page.locator('[data-testid="kt-proc-suppliers"]');
  await expect(suppliers.getByText(/SUP-KT-YARN-001 · 青岛金特夫草纱战略供应商/u)).toBeVisible();
  await openRoute(page, 'procurement/rfqs');
  const rfqs = page.locator('[data-testid="kt-proc-rfqs"]');
  await expect(rfqs.getByText(/RFQ-KT-YARN-2026-001 · 已签发/u)).toBeVisible();
  await openRoute(page, 'procurement/purchase-orders');
  const purchaseOrders = page.locator('[data-testid="kt-proc-purchase-orders"]');
  await expect(purchaseOrders.getByText(/PO-KT-YARN-2026-001 · 已收货/u)).toBeVisible();
  // TD-UI-009：数字输入框不写 step 时浏览器按步长 1 做原生校验，小数提交不了；单测替身算不了
  // 原生校验，只有真浏览器守得住。只读核对——填入小数后原生校验须通过，不提交。
  await purchaseOrders.getByRole('button', { name: '＋ 创建并签发采购订单' }).click();
  const orderForm = page
    .locator('form.form-section')
    .filter({ has: page.locator('input[name="poNumber"]') });
  for (const [name, value] of [
    ['quantity', '2.5'],
    ['unitPrice', '12.68'],
  ] as const)
    await orderForm.locator(`input[name="${name}"]`).fill(value);
  expect(
    await orderForm
      .locator('input[type="number"]')
      .evaluateAll((inputs) =>
        inputs.map((input) => (input as HTMLInputElement).validity.stepMismatch),
      ),
  ).toEqual([false, false]);
  await page.keyboard.press('Escape');
  await expect(orderForm).toBeHidden();
  await openRoute(page, 'procurement/goods-receipts');
  const receipts = page.locator('[data-testid="kt-proc-goods-receipts"]');
  await expect(receipts.getByText(/收货 GR-KT-YARN-2026-001/u)).toBeVisible();
  await openRoute(page, 'procurement');
  const workbench = page.locator('.procurement-workbench');
  await expect(workbench).toBeVisible();
  await openRoute(page, 'procurement/inventory');
  const inventory = page.getByTestId('kt-inv-host');
  const lot = inventory.getByRole('row').filter({ hasText: 'LOT-KT-YARN-20260920-A' });
  await expect(lot.locator('[data-column="lot"]')).toHaveText('LOT-KT-YARN-20260920-A');
  await expect(lot.locator('[data-column="location"]')).toHaveText('RAW-A01');
  await expect(lot.locator('[data-column="quantity"]')).toHaveText('3704.5');
  await openRoute(page, 'procurement/supplier-quotes');
  const supplierQuotes = page.getByTestId('kt-sq-host');
  await expect(supplierQuotes.getByText(/报价 SQ-KT-YARN-2026-001/u)).toBeVisible();
  // 新表单保留同一小数原生校验判据。直接赋值不触发 input。
  await supplierQuotes.getByRole('button', { name: '＋ 登记供应商报价' }).click();
  const quotePrice = supplierQuotes.locator('form.form-section input[name="unitPrice"]');
  await expect(quotePrice).toBeVisible();
  await quotePrice.evaluate((input: HTMLInputElement) => {
    input.value = '12.68';
  });
  expect(await quotePrice.evaluate((input: HTMLInputElement) => input.validity.stepMismatch)).toBe(
    false,
  );
  await page.keyboard.press('Escape');
  await expect(quotePrice).toBeHidden();
  await openRoute(page, 'procurement/inventory');
  await testInfo.attach('procurement-inventory-desktop', {
    body: await inventory.screenshot(),
    contentType: 'image/png',
  });
});

test('shows recursive MRP explanations, frozen overrides, and released proposal ledgers', async ({
  page,
}, testInfo) => {
  await openAuthenticatedWorkspace(page);
  await openRoute(page, 'material-planning');
  const workbench = page.locator('.mrp-workbench');
  await expect(workbench).toBeVisible();
  await expect(workbench.getByTestId('kt-mrp-run-heading')).toHaveText('MRP-KT-2026-001 · 已计算');
  const table = workbench.getByTestId('kt-mrp-proposal-table');
  await expect(table.getByTestId('kt-mrp-proposal-sku')).toHaveCount(5);
  await expect(table.getByTestId('kt-mrp-frozen')).toHaveCount(2);
  await expect(table.getByText('已下达', { exact: true })).toHaveCount(5);
  const longRangeYarn = table.getByRole('row', { name: /RM-KT-YARN-12000.*2026-11-15/u });
  await expect(longRangeYarn).toContainText('采购建议 6000');
  await longRangeYarn.getByTestId('kt-mrp-open').click();
  const drawer = page.getByRole('dialog');
  const formula = drawer.getByTestId('kt-mrp-formula');
  await expect(formula).toContainText('毛需求 10300');
  await expect(formula).toContainText('安全库存 500');
  await expect(formula).toContainText('按批量取整为 6000');
  const tree = drawer.getByTestId('kt-mrp-tree');
  await expect(tree.locator('[data-target="true"][data-level="1"]')).toContainText(
    'RM-KT-YARN-12000',
  );
  await expect(tree.locator('[data-level="0"]')).toContainText('销售订单 SO-KT-P1-DEMO');
  await expect(tree).toContainText('毛需求贡献 10300');
  await expect(drawer.getByTestId('kt-mrp-events')).toContainText('已下达');
  await expect(drawer.getByTestId('kt-mrp-events')).toContainText('MRP-KT-2026-001');
  await testInfo.attach('mrp-explainable-planning-desktop', {
    body: await drawer.screenshot(),
    contentType: 'image/png',
  });
  await page.keyboard.press('Escape');
  const frozenRows = table.getByRole('row').filter({ has: table.getByTestId('kt-mrp-frozen') });
  for (const row of await frozenRows.all()) {
    await row.getByTestId('kt-mrp-open').click();
    await expect(drawer.getByTestId('kt-mrp-freeze-warning')).toHaveText(
      '冻结窗口内：批准必须提供覆盖审批证据',
    );
    await expect(drawer.getByTestId('kt-mrp-freeze')).toContainText('FREEZE-OVERRIDE-KT-2026-001');
    await page.keyboard.press('Escape');
  }
});

// U3-MFG-4：工单区改为主从控制台——列表行（工单号独占元素/完工进度/状态徽章）+
// 详情抽屉（状态轨迹、工序进度、物料台账、成品序列）。证据从卡片视图迁入抽屉：
// 打开已关闭工单逐项核对；附列表与抽屉两张截图。
test('shows closed production execution with routing, material, reports, and serialized output', async ({
  page,
}, testInfo) => {
  await openAuthenticatedWorkspace(page);
  await openRoute(page, 'production-orders');
  const workbench = page.getByTestId('production-workbench');
  await expect(workbench).toBeVisible();
  const row = workbench.locator('tbody tr').filter({ hasText: 'WO-KT-2026-001' });
  await expect(row).toHaveCount(1);
  await expect(row.getByTestId('kt-wo-number')).toHaveText('WO-KT-2026-001');
  await expect(row).toContainText('FG-KT-PRO-50');
  await expect(row).toContainText('已关闭');
  await expect(row).toContainText('1000 / 1000');
  await testInfo.attach('production-orders-desktop', {
    body: await workbench.screenshot(),
    contentType: 'image/png',
  });
  // TD-UI-009：新建工单的计划数量接受小数（原生 step 校验不拦）；只读核对，不提交。
  await workbench.getByRole('button', { name: '＋ 新建生产工单' }).click();
  const createForm = page
    .locator('form.form-section')
    .filter({ has: page.locator('input[name="orderNumber"]') });
  await createForm.locator('input[name="plannedQuantity"]').fill('2.5');
  expect(
    await createForm
      .locator('input[type="number"]')
      .evaluateAll((inputs) =>
        inputs.map((input) => (input as HTMLInputElement).validity.stepMismatch),
      ),
  ).toEqual([false]);
  await page.keyboard.press('Escape');
  await expect(createForm).toBeHidden();
  // 详情抽屉：工序进度（三道工序全部完成）、物料台账、成品序列与状态轨迹。
  await row.getByTestId('kt-wo-open').click();
  const drawer = page.locator('.detail-drawer');
  await expect(drawer).toBeVisible();
  await expect(drawer.getByTestId('kt-wo-operation-step')).toHaveCount(3);
  await expect(drawer.locator('.com-flow-step[data-state="done"]')).toHaveCount(3);
  await expect(drawer.getByText('领料 1287.5')).toBeVisible();
  await expect(drawer.getByTestId('kt-wo-roll')).toHaveText(/ROLL-KT-2026-001 · 1000.*待检隔离/u);
  // U3-MFG-5：已关闭的工单没有任何车间执行入口（出现条件与 legacy 逐条一致）。
  await expect(drawer.getByTestId('kt-wo-execution')).toHaveCount(0);
  const track = drawer.getByTestId('kt-wo-state-track');
  await expect(track.locator('.po-state-node')).toHaveCount(5);
  await expect(track.locator('[data-state="current"]')).toHaveText('已关闭');
  await testInfo.attach('production-execution-drawer', {
    body: await drawer.screenshot(),
    contentType: 'image/png',
  });
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  // 领退料演示数据在另一张进行中工单上（WO-KT-2026-RETURN-DEMO：领料 10、退料 2）——
  // 旧断言作用域是整张工作台（多卡并存），现按工单拆分到各自的详情抽屉。
  const returnRow = workbench.locator('tbody tr').filter({ hasText: 'WO-KT-2026-RETURN-DEMO' });
  await returnRow.getByTestId('kt-wo-open').click();
  const returnDrawer = page.locator('.detail-drawer');
  await expect(returnDrawer).toBeVisible();
  await expect(returnDrawer.getByText('领料 10')).toBeVisible();
  await expect(returnDrawer.getByText('退料 2')).toBeVisible();
  // U3-MFG-5（只读）：进行中且已有领退料的工单出现「工序报工」「领料/退料」入口；没有报工
  // 记录，所以「成品卷入库」不出现（legacy 出现条件逐条一致；表单已迁入控制台抽屉）。
  await expect(returnDrawer.getByTestId('kt-wo-report-open')).toBeVisible();
  await expect(returnDrawer.getByTestId('kt-wo-material-open')).toBeVisible();
  await expect(returnDrawer.getByTestId('kt-wo-output-open')).toHaveCount(0);
});
