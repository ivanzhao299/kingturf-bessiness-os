import { beforeEach, expect, it, vi } from 'vitest';
import { installGlobalTestDom } from '../../test/fixtures/preact-dom';
import { openForm } from '../shared/forms';
import type { FulfillmentViewContext } from './fulfillment-view-ports';
import { appendProductionCostView } from './production-cost-view';

vi.mock('../shared/forms', () => ({ openForm: vi.fn() }));

const orderId = 'ad00c6ef-3741-4ac4-8743-dd4187401fcd';
const runId = 'b8107284-bb2b-4d27-ade9-013745954ab1';
const reference = '成本复核凭证'.repeat(12);

beforeEach(() => vi.clearAllMocks());

function mount(runState?: 'CALCULATED' | 'REJECTED') {
  const { document } = installGlobalTestDom();
  const workspace = document.createElement('div');
  const status = document.createElement('p');
  const submit = vi
    .fn<FulfillmentViewContext['controller']['submit']>()
    .mockResolvedValue(undefined);
  const refreshViews = vi
    .fn<(paths: readonly string[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const onListUpdated = vi.fn();
  const views = new Map<string, readonly Record<string, unknown>[]>([
    ['/api/v1/production-cost-policies', [{ id: 'policy-1' }]],
    ['/api/v1/production-orders', [{ id: orderId, state: 'COMPLETED', orderNumber: 'WO-1' }]],
    [
      '/api/v1/production-cost-runs',
      runState
        ? [{ id: runId, production_order_id: orderId, revision_number: 1, state: runState }]
        : [],
    ],
  ]);
  appendProductionCostView({
    workspace: workspace as unknown as HTMLElement,
    status: status as unknown as HTMLElement,
    onListUpdated,
    permissions: new Set(['manufacturing-cost:calculate', 'manufacturing-cost:approve']),
    controller: {
      views,
      submit,
      refreshViews,
      load: () => Promise.resolve(),
      loadOrder360: () => Promise.resolve({}),
      employees: [],
      opportunities: [],
      message: '已保存；已取得回执',
    },
    ports: {
      recordValue: () => ({}),
      recordText: (record, first, second) => {
        const value = record[first] ?? record[second];
        return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
      },
      textValue: String,
      displayMoney: String,
      decimalValue: String,
      inventoryLocationOption: () => ({ value: '', label: '' }),
      businessStateLabel: String,
      operationsNextAction: () => '',
      shipmentGateLabel: String,
      businessEventLabel: String,
      businessEventDetailLabel: String,
    },
  });
  const click = (name: string) => {
    const button = workspace.querySelectorAll('button').find((node) => node.textContent === name);
    if (!button) throw new Error(`Missing cost action ${name}`);
    button.click();
  };
  return { click, submit, refreshViews, onListUpdated, workspace, status, views };
}

it('submits valid stable numbers for both the initial cost and an allowed revision', () => {
  const v1 = mount();
  v1.click('核算 WO-1');
  const v2 = mount('REJECTED');
  v2.click('修订核算 WO-1 · 第 2 版');
  expect(v1.submit).toHaveBeenCalledWith('/api/v1/production-cost-runs', {
    productionOrderId: orderId,
    policyId: 'policy-1',
    runNumber: 'COST-AD00C6EF37414AC48743DD4187401FCD-R1',
    idempotencyKey: 'COST-AD00C6EF37414AC48743DD4187401FCD-R1',
  });
  expect(v2.submit).toHaveBeenCalledWith('/api/v1/production-cost-runs', {
    productionOrderId: orderId,
    policyId: 'policy-1',
    runNumber: 'COST-AD00C6EF37414AC48743DD4187401FCD-R2',
    idempotencyKey: 'COST-AD00C6EF37414AC48743DD4187401FCD-R2',
    expectedRejectedRunId: runId,
  });
});

it('shows the saved cost and removes the completed calculation action on the same page', async () => {
  const view = mount();
  view.refreshViews.mockImplementation(() => {
    view.views.set('/api/v1/production-cost-runs', [
      {
        id: runId,
        run_number: 'COST-NEW-R1',
        revision_number: 1,
        production_order_id: orderId,
        state: 'CALCULATED',
      },
    ]);
    return Promise.resolve();
  });
  view.click('核算 WO-1');
  await vi.waitFor(() => {
    expect(view.workspace.textContent).toContain('COST-NEW-R1 · 第 1 版');
  });
  expect(view.workspace.textContent).not.toContain('核算 WO-1');
  expect(view.status.textContent).toBe('已保存；已取得回执');
  expect(view.refreshViews).toHaveBeenCalledExactlyOnceWith(['/api/v1/production-cost-runs']);
  expect(view.onListUpdated).toHaveBeenCalledTimes(1);
});

it('explains a failed refresh after the cost has already been saved', async () => {
  const view = mount();
  view.refreshViews.mockRejectedValue(new Error('数据已保存，但刷新失败'));
  view.click('核算 WO-1');
  await vi.waitFor(() => {
    expect(view.status.textContent).toBe('数据已保存，但刷新失败');
  });
  expect(view.submit).toHaveBeenCalledTimes(1);
});

it.each([
  ['批准成本', 'approve', 'COST-APPROVE'],
  ['驳回成本', 'reject', 'COST-REJECT'],
] as const)(
  'submits a repeatable key for %s while preserving the evidence',
  async (label, action, prefix) => {
    const review = mount('CALCULATED');
    review.click(label);
    const submitForm = vi.mocked(openForm).mock.lastCall?.[5];
    if (!submitForm) throw new Error('Missing cost review form');
    await submitForm({ reason: '独立复核', evidenceReference: reference });
    await submitForm({ reason: '独立复核', evidenceReference: reference });
    const calls = review.submit.mock.calls;
    const key = calls[0]?.[1].idempotencyKey;
    expect(key).toMatch(new RegExp(`^${prefix}-[A-F0-9]{32}$`, 'u'));
    expect(calls).toEqual([
      [
        `/api/v1/production-cost-runs/${runId}/${action}`,
        { reason: '独立复核', evidence: { reference }, idempotencyKey: key },
      ],
      calls[0],
    ]);
  },
);
