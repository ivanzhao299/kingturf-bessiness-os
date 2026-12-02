import { expect, it, vi } from 'vitest';
import { installGlobalTestDom, TestElement } from '../../test/fixtures/preact-dom';
import { appendWorkspaceFinance } from './workspace-finance';
import * as forms from '../shared/forms';
import type { FinHostController } from './console/fin-host-kit';
import type { FinanceRiskViewContext } from './finance-risk-view-ports';
import type { CommercialPermission } from './permissions';

const period = (period: string, state: 'OPEN' | 'CLOSED') => ({ period, state });

function setupCommissionPage(
  reload?: (
    paths: readonly string[],
    views: Map<string, readonly Record<string, unknown>[]>,
  ) => Promise<void>,
  options: {
    policies?: readonly Record<string, unknown>[];
    supplements?: readonly Record<string, unknown>[];
    permissions?: readonly CommercialPermission[];
  } = {},
) {
  const { document } = installGlobalTestDom();
  const workspace = document.createElement('div');
  const status = document.createElement('p');
  const neighboringPanel = document.createElement('section');
  neighboringPanel.setAttribute('data-testid', 'neighboring-panel');
  workspace.append(status, neighboringPanel);
  document.documentElement.append(workspace);

  const views = new Map<string, readonly Record<string, unknown>[]>([
    ['/api/v1/commission-policies', options.policies ?? []],
    ['/api/v1/commission-periods', [period('2026-08', 'OPEN')]],
    ['/api/v1/commission-supplements', options.supplements ?? []],
    ['/api/v1/commissions', []],
  ]);
  const submit = vi.fn().mockResolvedValue({});
  const load = vi.fn(() => Promise.resolve());
  const refreshViews = vi.fn((paths: readonly string[]) =>
    reload ? reload(paths, views) : Promise.resolve(),
  );
  const permissions = new Set<CommercialPermission>(
    options.permissions ?? ['commission:read', 'commission:period-manage'],
  );
  const controller = {
    customers: [],
    employees: [],
    views,
    message: '佣金数据已刷新',
    submit,
    load,
    refreshViews,
    api: { get: vi.fn(() => Promise.resolve({ items: [], nextCursor: null })), submit },
    submitReturningRecord: vi.fn(() => Promise.resolve({})),
  } as unknown as FinHostController;
  const context: FinanceRiskViewContext = {
    workspace: workspace as unknown as HTMLElement,
    status: status as unknown as HTMLElement,
    controller,
    permissions,
    ports: {
      recordValue: (value) =>
        typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {},
      recordText: (record, camel, snake, fallback = '') => {
        const value = record[camel] ?? record[snake];
        return typeof value === 'string' || typeof value === 'number' ? String(value) : fallback;
      },
      textValue: (value, fallback) =>
        typeof value === 'string' || typeof value === 'number' ? String(value) : fallback,
      displayMoney: (_currency, value) => String(value),
      decimalValue: (value) => String(value),
      currencyLabel: (value) => String(value),
      businessStateLabel: (value) => String(value),
      commissionNextAction: (state) => state,
      riskRuleLabel: (value) => String(value),
    },
  };

  appendWorkspaceFinance(
    {
      workspace: workspace as unknown as HTMLElement,
      status: status as unknown as HTMLElement,
      controller,
      permissions,
    },
    context.ports,
    null,
    new Set(['commissions']),
  );
  return {
    document,
    workspace,
    status,
    neighboringPanel,
    views,
    context,
    submit,
    load,
    refreshViews,
  };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

it('refreshes only the commission workbench after closing a period and restores focus', async () => {
  const {
    document,
    workspace,
    status,
    neighboringPanel,
    context,
    submit,
    load,
    refreshViews,
    views,
  } = setupCommissionPage((_paths, currentViews) => {
    currentViews.set('/api/v1/commission-periods', [
      period('2026-08', 'CLOSED'),
      period('2026-09', 'OPEN'),
    ]);
    return Promise.resolve();
  });
  const oldPanel = workspace.querySelector('[data-testid="kt-commission-page"]');
  if (!(oldPanel instanceof TestElement)) throw new Error('Expected the commission panel');
  oldPanel.setAttribute('data-route-view', 'commissions');
  const close = workspace.querySelector('[data-testid="kt-commission-period-close-2026-08"]');
  if (!(close instanceof TestElement)) throw new Error('Expected the open period close action');

  close.click();
  close.click();
  await tick();
  await tick();

  expect(context.controller.submit).toHaveBeenCalledWith(
    '/api/v1/commission-periods/2026-08/close',
    {},
  );
  expect(submit).toHaveBeenCalledTimes(1);
  expect(load).not.toHaveBeenCalled();
  expect(refreshViews).toHaveBeenCalledExactlyOnceWith([
    '/api/v1/commissions',
    '/api/v1/commission-periods',
    '/api/v1/commission-supplements',
  ]);
  expect(workspace.querySelector('[data-testid="neighboring-panel"]')).toBe(neighboringPanel);
  expect(workspace.textContent).toContain('2026-09');
  expect(workspace.textContent).toContain('开放');
  expect(
    workspace.querySelector('[data-testid="kt-commission-period-close-2026-09"]'),
  ).not.toBeNull();
  expect(status.textContent).toBe('佣金数据已更新');
  expect(views.get('/api/v1/commission-periods')?.map((item) => item.period)).toEqual([
    '2026-08',
    '2026-09',
  ]);
  expect(workspace.querySelector('[data-testid="kt-commission-page"]')).toBe(oldPanel);
  expect(oldPanel.getAttribute('data-route-view')).toBe('commissions');
  expect(document.activeElement).toBe(
    workspace.querySelector('[data-testid="kt-commission-page"]'),
  );

  const openForm = vi.spyOn(forms, 'openForm').mockImplementation(() => undefined);
  try {
    const open = workspace.querySelector('[data-testid="kt-commission-period-open"]');
    if (!(open instanceof TestElement)) throw new Error('Expected the refreshed period action');
    open.click();
    expect(openForm.mock.calls[0]?.[0]).toBe(workspace);
  } finally {
    openForm.mockRestore();
  }
});

it('submits a supplement approval once for a double click', async () => {
  const { workspace, submit, refreshViews, views } = setupCommissionPage(
    (_paths, currentViews) => {
      currentViews.set('/api/v1/commission-supplements', [
        { id: 'supplement-1', state: 'APPROVED', orderNumber: 'SO-1' },
      ]);
      return Promise.resolve();
    },
    {
      supplements: [{ id: 'supplement-1', state: 'PENDING', orderNumber: 'SO-1' }],
    },
  );
  const approve = workspace.querySelector(
    '[data-testid="kt-commission-supplement-approve-supplement-1"]',
  );
  if (!(approve instanceof TestElement)) throw new Error('Expected the supplement approve action');

  approve.click();
  approve.click();
  await tick();
  await tick();

  expect(submit).toHaveBeenCalledExactlyOnceWith(
    '/api/v1/commission-supplements/supplement-1/approve',
    {},
  );
  expect(refreshViews).toHaveBeenCalledTimes(1);
  expect(views.get('/api/v1/commission-supplements')?.[0]?.state).toBe('APPROVED');
  expect(workspace.textContent).toContain('APPROVED');
});

it('allows a failed policy publish to retry but only one submit per click', async () => {
  const { workspace, status, submit, refreshViews, views } = setupCommissionPage(
    (_paths, currentViews) => {
      currentViews.set('/api/v1/commission-policies', [
        { id: 'policy-1', policyId: 'policy-1', code: 'COM-1', version: 1, status: 'PUBLISHED' },
      ]);
      return Promise.resolve();
    },
    {
      policies: [
        { id: 'policy-1', policyId: 'policy-1', code: 'COM-1', version: 1, status: 'DRAFT' },
      ],
      permissions: [
        'commission:read',
        'commission-policy:read',
        'commission-policy:manage',
        'commission:period-manage',
      ],
    },
  );
  submit.mockRejectedValueOnce(new Error('政策发布被拒绝'));
  const publish = workspace.querySelector('[data-testid="kt-commission-policy-publish-policy-1"]');
  if (!(publish instanceof TestElement)) throw new Error('Expected the policy publish action');

  publish.click();
  publish.click();
  await tick();
  await tick();

  expect(submit).toHaveBeenCalledTimes(1);
  expect(status.textContent).toBe('政策发布被拒绝');
  expect(publish.disabled).toBe(false);
  publish.click();
  await tick();
  await tick();

  expect(submit).toHaveBeenCalledTimes(2);
  expect(refreshViews).toHaveBeenCalledExactlyOnceWith([
    '/api/v1/commissions',
    '/api/v1/commission-periods',
    '/api/v1/commission-supplements',
    '/api/v1/commission-policies',
  ]);
  expect(views.get('/api/v1/commission-policies')?.[0]?.status).toBe('PUBLISHED');
  expect(
    workspace.querySelector('[data-testid="kt-commission-policy-publish-policy-1"]'),
  ).toBeNull();
});

it('does not repeat a successful write when the scoped read fails', async () => {
  const { workspace, status, submit, load, refreshViews } = setupCommissionPage(() =>
    Promise.reject(new Error('佣金期间刷新失败')),
  );
  const close = workspace.querySelector('[data-testid="kt-commission-period-close-2026-08"]');
  if (!(close instanceof TestElement)) throw new Error('Expected the open period close action');

  close.click();
  await tick();
  await tick();

  expect(submit).toHaveBeenCalledExactlyOnceWith('/api/v1/commission-periods/2026-08/close', {});
  expect(refreshViews).toHaveBeenCalledTimes(1);
  expect(load).not.toHaveBeenCalled();
  expect(status.textContent).toBe('已提交，刷新失败：佣金期间刷新失败');
  expect(workspace.textContent).toContain('2026-08');
  expect(workspace.querySelector('[data-testid="kt-commission-page"]')).not.toBeNull();
});

it('discards an in-flight commission refresh after leaving the route', async () => {
  let resolveReload: (() => void) | undefined;
  const { workspace, status, submit, load, refreshViews } = setupCommissionPage(
    () =>
      new Promise<void>((resolve) => {
        resolveReload = resolve;
      }),
  );
  const oldPanel = workspace.querySelector('[data-testid="kt-commission-page"]');
  const close = workspace.querySelector('[data-testid="kt-commission-period-close-2026-08"]');
  if (!(close instanceof TestElement)) throw new Error('Expected the open period close action');

  close.click();
  await tick();
  expect(refreshViews).toHaveBeenCalledTimes(1);
  if (!(oldPanel instanceof TestElement)) throw new Error('Expected the commission panel');
  oldPanel.hidden = true;
  status.textContent = '其他路由加载状态';
  resolveReload?.();
  await tick();
  await tick();

  expect(submit).toHaveBeenCalledTimes(1);
  expect(load).not.toHaveBeenCalled();
  expect(workspace.querySelector('[data-testid="kt-commission-page"]')).toBe(oldPanel);
  expect(status.textContent).toBe('其他路由加载状态');
});

it('serializes parallel commission view reads so older data cannot render last', async () => {
  let resolveFirst: (() => void) | undefined;
  let resolveSecond: (() => void) | undefined;
  let refreshCount = 0;
  const { workspace, context, submit, refreshViews, views } = setupCommissionPage(
    () => {
      refreshCount += 1;
      return new Promise<void>((resolve) => {
        if (refreshCount === 1) resolveFirst = resolve;
        else resolveSecond = resolve;
      });
    },
    {
      supplements: [{ id: 'supplement-1', state: 'PENDING', orderNumber: 'SO-1' }],
    },
  );
  const oldPanel = workspace.querySelector('[data-testid="kt-commission-page"]');
  const close = workspace.querySelector('[data-testid="kt-commission-period-close-2026-08"]');
  const approve = workspace.querySelector(
    '[data-testid="kt-commission-supplement-approve-supplement-1"]',
  );
  if (!(close instanceof TestElement) || !(approve instanceof TestElement))
    throw new Error('Expected period close and supplement approval actions');

  close.click();
  approve.click();
  for (let index = 0; index < 3; index += 1) await tick();
  expect(submit).toHaveBeenCalledTimes(2);
  expect(refreshViews).toHaveBeenCalledTimes(1);

  views.set('/api/v1/commission-periods', [period('2026-08', 'OPEN')]);
  views.set('/api/v1/commission-supplements', [
    { id: 'supplement-1', state: 'PENDING', orderNumber: 'SO-1' },
  ]);
  resolveFirst?.();
  for (let index = 0; index < 3; index += 1) await tick();
  expect(refreshViews).toHaveBeenCalledTimes(2);
  expect(workspace.querySelector('[data-testid="kt-commission-page"]')).toBe(oldPanel);
  expect(workspace.textContent).toContain('2026-08');
  expect(workspace.textContent).toContain('PENDING');

  views.set('/api/v1/commission-periods', [period('2026-08', 'CLOSED'), period('2026-09', 'OPEN')]);
  views.set('/api/v1/commission-supplements', [
    { id: 'supplement-1', state: 'APPROVED', orderNumber: 'SO-1' },
  ]);
  resolveSecond?.();
  for (let index = 0; index < 3; index += 1) await tick();

  expect(workspace.querySelector('[data-testid="kt-commission-page"]')).toBe(oldPanel);
  expect(workspace.textContent).toContain('2026-09');
  expect(workspace.textContent).toContain('APPROVED');
  expect(context.controller.load).not.toHaveBeenCalled();
});
