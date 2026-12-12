import { h, render } from 'preact';
import { describe, expect, it, vi } from 'vitest';
import {
  installGlobalTestDom,
  type TestElement,
  expectTestElement,
  expectTestElements,
} from '../../../test/fixtures/preact-dom';
import { MrpConsolePage } from './mrp-console';
import { explanationOf } from './mrp-explanation';
import type { MrpConsolePorts, MrpPage, MrpRow, MrpSnapshot } from './mrp-ports';
import { textOf } from './mrp-state';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const element = (host: TestElement, selector: string): TestElement => {
  const node = host.querySelector(selector);
  if (!node) throw new Error(`missing ${selector}`);
  return expectTestElement(node);
};
const byId = (host: TestElement, id: string): TestElement =>
  element(host, `[data-testid="kt-mrp-${id}"]`);
const open = async (host: TestElement, id: string): Promise<void> => {
  byId(host, id).click();
  await flush();
};
const formValues = async (host: TestElement, values: Record<string, string>): Promise<void> => {
  for (const [name, value] of Object.entries(values)) {
    const control = element(host, `[name="${name}"]`);
    control.value = value;
    control.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
  }
};
const submitForm = async (host: TestElement): Promise<void> => {
  element(host, '.form-section button[type="submit"]').click();
  await flush();
};
const confirm = async (host: TestElement, label: string): Promise<void> => {
  const buttons = element(host, '.confirm-dialog').querySelectorAll('button');
  const button = buttons.find((candidate) => candidate.textContent === label);
  if (!button) throw new Error(`missing ${label}`);
  expectTestElement(button).click();
  await flush();
};

const row = (effectiveState = 'PROPOSED'): MrpRow => ({
  id: 'proposal-1',
  mrp_run_id: 'latest',
  item_version_id: 'component',
  sku: 'COMPONENT',
  itemName: '原料',
  due_at: '2026-12-01',
  start_at: '2026-11-27',
  quantity: 10,
  proposal_type: 'PURCHASE',
  effectiveState,
  frozen: true,
  explanation: {
    freezeUntil: '2026-11-29',
    grossDemand: 9,
    safetyStock: 1,
    onHand: 0,
    scheduledReceipts: 0,
    netRequirement: 628.75,
    plannedQuantity: 1000,
  },
  events: [{ sequence: 1, state: 'PROPOSED' }],
});
const snapshot = (proposal = row()): MrpSnapshot => ({
  policies: [],
  demands: [],
  runs: [
    { id: 'latest', run_number: 'RUN-2', status: 'COMPUTED', proposals: [proposal] },
    { id: 'old', run_number: 'RUN-1', status: 'COMPUTED', proposals: [] },
  ],
});
const setup = (overrides: Partial<MrpConsolePorts> = {}, proposal = row()) => {
  const initial = snapshot(proposal);
  const submit = vi.fn<MrpConsolePorts['submit']>().mockResolvedValue(null);
  const refresh = vi.fn<MrpConsolePorts['refresh']>().mockResolvedValue(initial);
  const fetchProposals = vi
    .fn<MrpConsolePorts['fetchProposals']>()
    .mockResolvedValue({ items: [proposal], nextCursor: null });
  const loadRunDetail = vi
    .fn<MrpConsolePorts['loadRunDetail']>()
    .mockResolvedValue({ proposals: [proposal] });
  const loadReplans = vi.fn<MrpConsolePorts['loadReplans']>().mockResolvedValue([]);
  const host = installGlobalTestDom().document.createElement('div');
  render(
    h(
      MrpConsolePage({
        permissions: new Set([
          'mrp:read',
          'mrp-policy:read',
          'mrp:run',
          'mrp:replan',
          'mrp-policy:manage',
          'mrp:approve',
          'mrp:release',
        ]),
        initial,
        submit,
        refresh,
        fetchProposals,
        loadRunDetail,
        loadReplans,
        loadScheduleChanges: () => Promise.resolve({ items: [], eligibleLines: [] }),
        loadPurchaseProposalSource: () => Promise.resolve(null),
        itemVersionChoices: [{ value: 'component', label: 'COMPONENT · 原料' }],
        recordText: (record, camel, snake, fallback = '') =>
          textOf(record[camel] ?? record[snake]) || fallback,
        textValue: textOf,
        businessStateLabel: textOf,
        operationsNextAction: () => '核对建议',
        ...overrides,
      }),
      {},
    ),
    host,
  );
  return { host, submit, refresh, fetchProposals, loadRunDetail, loadReplans };
};

it('offers replan only to replan runners and submits a reason with idempotency after explicit confirmation', async () => {
  const submit = vi.fn<MrpConsolePorts['submit']>().mockResolvedValue({
    successorRunId: 'successor',
    run: { id: 'successor', runNumber: 'RUN-3' },
  });
  const refresh = vi.fn<MrpConsolePorts['refresh']>().mockResolvedValue({
    ...snapshot(),
    runs: [
      { id: 'concurrent', run_number: 'RUN-4', status: 'COMPUTED', proposals: [] },
      { id: 'successor', run_number: 'RUN-3', status: 'COMPUTED', proposals: [] },
      ...(snapshot().runs ?? []),
    ],
  });
  const { host, fetchProposals } = setup({ submit, refresh });
  await flush();
  await open(host, 'replan-run');
  expect(host.textContent).toContain('重编会取消旧批次并保留历史');
  expect(host.textContent).toContain('新建议需要重新审批');
  await formValues(host, { reason: '库存和在途采购已更新' });
  await submitForm(host);
  expect(host.textContent).toContain('将取消批次 RUN-2');
  expect(submit).not.toHaveBeenCalled();
  await confirm(host, '确认重新计算');
  await vi.waitFor(() => {
    expect(submit).toHaveBeenCalledTimes(1);
  });
  const [path, body, method, key] = submit.mock.calls[0] ?? [];
  expect(path).toBe('/api/v1/mrp-runs/latest/replans');
  expect(body).toEqual({ reason: '库存和在途采购已更新' });
  expect(method).toBeUndefined();
  expect(key).toMatch(/^MRP-REPLAN-[a-z0-9]+-[a-z0-9]+$/u);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(fetchProposals).toHaveBeenLastCalledWith({ runId: 'successor', limit: 50 });
  expect(host.textContent).toContain('已重新计算，生成新批次 RUN-3');
  render(null, host);
});

it('does not offer replan without both capabilities or when any loaded proposal was processed', async () => {
  const noCapability = setup({ permissions: new Set(['mrp:read', 'mrp:run']) });
  await flush();
  expect(noCapability.host.querySelector('[data-testid="kt-mrp-replan-run"]')).toBeNull();
  render(null, noCapability.host);

  const mixed = setup({
    initial: {
      ...snapshot(),
      runs: [
        {
          id: 'latest',
          run_number: 'RUN-2',
          status: 'COMPUTED',
          proposals: [row('PROPOSED'), { ...row('APPROVED'), id: 'proposal-2' }],
        },
      ],
    },
  });
  await flush();
  expect(mixed.host.querySelector('[data-testid="kt-mrp-replan-run"]')).toBeNull();
  render(null, mixed.host);
});

it('reuses the idempotency key for an unchanged retry and rotates it when the reason changes', async () => {
  const submit = vi
    .fn<MrpConsolePorts['submit']>()
    .mockRejectedValueOnce(new Error('conflict'))
    .mockRejectedValueOnce(new Error('conflict'))
    .mockResolvedValue(null);
  const { host } = setup({ submit });
  await flush();
  await open(host, 'replan-run');
  await formValues(host, { reason: '库存快照变化' });
  await submitForm(host);
  await confirm(host, '确认重新计算');
  await vi.waitFor(() => {
    expect(host.querySelector('.form-section [role="alert"]')).not.toBeNull();
  });
  const firstKey = submit.mock.calls[0]?.[3];

  await submitForm(host);
  await confirm(host, '确认重新计算');
  await vi.waitFor(() => {
    expect(submit).toHaveBeenCalledTimes(2);
  });
  expect(submit.mock.calls[1]?.[3]).toBe(firstKey);

  await formValues(host, { reason: '原因已经改变' });
  await submitForm(host);
  await confirm(host, '确认重新计算');
  await vi.waitFor(() => {
    expect(submit).toHaveBeenCalledTimes(3);
  });
  expect(submit.mock.calls[2]?.[3]).not.toBe(firstKey);
  render(null, host);
});

it('loads replan lineage only on demand and can navigate to both batches', async () => {
  const loadReplans = vi.fn<MrpConsolePorts['loadReplans']>().mockResolvedValue([
    {
      id: 'replan-1',
      predecessorRunId: 'latest',
      successorRunId: 'successor',
      reason: '库存已变化',
      createdAt: '2026-12-03T10:00:00.000Z',
      correlationId: 'corr-1',
      canonicalHash: 'hash-1',
    },
  ]);
  const { host, fetchProposals } = setup({ loadReplans });
  expect(loadReplans).not.toHaveBeenCalled();
  await flush();
  await open(host, 'replans-load');
  await vi.waitFor(() => {
    expect(host.querySelector('[data-testid="kt-mrp-replan-entry"]')).not.toBeNull();
  });
  expect(loadReplans).toHaveBeenCalledExactlyOnceWith('latest');
  element(host, '[data-testid="kt-mrp-replan-successor"]').click();
  await flush();
  expect(fetchProposals).toHaveBeenLastCalledWith({ runId: 'successor', limit: 50 });
  render(null, host);
});

it('offers replan for a fully visible run with zero proposals and hides restricted history fields', async () => {
  const { host, submit } = setup({
    initial: {
      ...snapshot(),
      runs: [{ id: 'empty', run_number: 'RUN-EMPTY', status: 'COMPUTED', proposals: [] }],
    },
    fetchProposals: () => Promise.resolve({ items: [], nextCursor: null }),
    loadReplans: () => Promise.resolve([{ createdAt: '2026-12-03T10:00:00.000Z' }]),
  });
  await flush();
  await open(host, 'replans-load');
  const history = element(host, '[data-testid="kt-mrp-replan-entry"]');
  expect(history.textContent).toContain('未授权查看');
  expect(history.textContent).not.toContain('undefined');
  expect(history.querySelector('button')).toBeNull();
  await open(host, 'replan-run');
  await formValues(host, { reason: '长'.repeat(1001) });
  await submitForm(host);
  expect(host.textContent).toContain('重新计算原因不能超过 1000 个字符');
  expect(submit).not.toHaveBeenCalled();
  render(null, host);
});

it('lets a planner request an earlier date for a specific frozen order line', async () => {
  const { host, submit } = setup({
    permissions: new Set(['mrp:read', 'mrp:schedule-request']),
    loadScheduleChanges: () =>
      Promise.resolve({
        items: [],
        eligibleLines: [
          {
            id: 'line-2',
            orderNumber: 'SO-1',
            lineNumber: 2,
            itemSku: 'TEST-SKU',
            originalRequiredAt: '2026-12-20',
            currentRequiredAt: '2026-12-20',
            baseQuantity: '6',
            baseUnitCode: 'M2',
          },
        ],
      }),
  });
  await flush();
  await open(host, 'schedule-load');
  const panel = element(host, '[data-testid="kt-mrp-schedule-changes"]');
  const choice = element(panel, 'select');
  choice.value = 'line-2';
  choice.dispatchEvent(new Event('change', { bubbles: true }));
  await flush();
  expect(panel.textContent).toContain('原订单交期 2026-12-20');
  await formValues(panel, { requestedRequiredAt: '2026-12-21', reason: '提早备料' });
  await submitForm(panel);
  expect(panel.textContent).toContain('计划需求日不能晚于原订单交期');
  expect(submit).not.toHaveBeenCalled();
  await formValues(panel, { requestedRequiredAt: '2026-12-19' });
  await submitForm(panel);
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    '/api/v1/mrp-runs/latest/schedule-changes',
    { salesOrderLineId: 'line-2', requestedRequiredAt: '2026-12-19', reason: '提早备料' },
    'POST',
    expect.stringMatching(/^MRP-SCHEDULE-[0-9a-f-]{36}$/u),
  );
  render(null, host);
});

it('requires confirmation before approving the specific schedule change', async () => {
  const { host, submit } = setup({
    permissions: new Set(['mrp:read', 'mrp:schedule-approve']),
    loadScheduleChanges: () =>
      Promise.resolve({
        items: [
          {
            id: 'change-2',
            orderNumber: 'SO-1',
            lineNumber: 2,
            fromRequiredAt: '2026-12-20',
            requestedRequiredAt: '2026-12-19',
            reason: '提早备料',
            status: 'PENDING',
            mayApprove: true,
          },
          { id: 'redacted', orderNumber: 'SO-1', status: 'PENDING', mayApprove: true },
        ],
        eligibleLines: [],
      }),
  });
  await flush();
  await open(host, 'schedule-load');
  expect(host.querySelectorAll('[data-testid="kt-mrp-schedule-entry"] button')).toHaveLength(1);
  const entry = element(host, '[data-testid="kt-mrp-schedule-entry"]');
  element(entry, 'button').click();
  await flush();
  expect(host.textContent).toContain('原批次及待审批建议将取消并留档');
  expect(submit).not.toHaveBeenCalled();
  await confirm(host, '确认批准改期');
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    '/api/v1/mrp-runs/latest/schedule-changes/change-2/approve',
    {},
    'POST',
    expect.stringMatching(/^MRP-SCHEDULE-[0-9a-f-]{36}$/u),
  );
  render(null, host);
});

it('keeps a successful schedule submission separate from a failed history refresh', async () => {
  const eligible = {
    items: [],
    eligibleLines: [
      {
        id: 'line-2',
        orderNumber: 'SO-1',
        lineNumber: 2,
        originalRequiredAt: '2026-12-20',
        currentRequiredAt: '2026-12-20',
      },
    ],
  };
  const history = vi
    .fn<MrpConsolePorts['loadScheduleChanges']>()
    .mockResolvedValue(eligible)
    .mockResolvedValueOnce(eligible)
    .mockRejectedValueOnce(new Error('改期记录暂时不可读'));
  const { host, submit } = setup({
    permissions: new Set(['mrp:read', 'mrp:schedule-request']),
    loadScheduleChanges: history,
  });
  await flush();
  const selectAndSubmit = async (): Promise<void> => {
    const panel = element(host, '[data-testid="kt-mrp-schedule-changes"]');
    const choice = element(panel, 'select');
    choice.value = 'line-2';
    choice.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    await formValues(panel, { requestedRequiredAt: '2026-12-19', reason: '提早备料' });
    await submitForm(panel);
  };
  await open(host, 'schedule-load');
  await selectAndSubmit();
  expect(host.textContent).toContain('计划改期已提交');
  expect(host.textContent).toContain('改期记录暂时不可读');
  expect(host.textContent).not.toContain('计划改期提交失败');
  await open(host, 'schedule-load');
  await open(host, 'schedule-load');
  await selectAndSubmit();
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[1]?.[3]).not.toBe(submit.mock.calls[0]?.[3]);
  render(null, host);
});

it('opens the shared purchase form with the released proposal and its current transferable quantity', async () => {
  const loadPurchaseProposalSource = vi
    .fn<MrpConsolePorts['loadPurchaseProposalSource']>()
    .mockResolvedValue({
      id: 'proposal-1',
      number: 'RUN-2',
      itemVersionId: 'component',
      sku: 'COMPONENT',
      itemName: '原料',
      requiredAt: '2026-12-01',
      quantity: '6',
      unitCode: 'KG',
    });
  const { host, submit, refresh } = setup(
    {
      permissions: new Set(['mrp:read', 'procurement:manage']),
      loadPurchaseSuppliers: () => Promise.resolve([{ value: 'supplier', label: '供应商' }]),
      loadPurchaseProposalSource,
    },
    row('RELEASED'),
  );
  await flush();
  await open(host, 'open');
  await flush();
  await open(host, 'create-purchase');
  await vi.waitFor(() => {
    expect(host.querySelector('[data-testid="kt-po-source-fixed"] input')).not.toBeNull();
  });
  const fixed = element(host, '[data-testid="kt-po-source-fixed"] input');
  expect(loadPurchaseProposalSource).toHaveBeenCalledExactlyOnceWith('proposal-1');
  expect(fixed.value).toBe('proposal-1');
  expect(fixed.getAttribute('aria-readonly')).toBe('true');
  expect(element(host, '[name="quantity"]').value).toBe('6');
  expect(host.textContent).toContain('可转 6 KG');
  expect(element(host, '[name="requiredAt"]').value).toBe('2026-12-01');
  await formValues(host, {
    poNumber: 'PO-SUGGESTION',
    supplierId: 'supplier',
    itemVersionId: 'component',
    unitPrice: '2',
    mrpProposalId: 'other-proposal',
  });
  await submitForm(host);
  expect(submit).toHaveBeenCalledExactlyOnceWith('/api/v1/purchase-orders', {
    poNumber: 'PO-SUGGESTION',
    supplierId: 'supplier',
    supplierQuoteId: null,
    currency: 'CNY',
    issue: true,
    lines: [
      { itemVersionId: 'component', quantity: '6', unitPrice: '2', requiredAt: '2026-12-01' },
    ],
    mrpProposalId: 'proposal-1',
  });
  expect(refresh).toHaveBeenCalledTimes(1);
  render(null, host);
});

it.each(['PROPOSED', 'APPROVED'])(
  'does not offer purchase creation for %s proposals',
  async (status) => {
    const { host } = setup(
      { permissions: new Set(['mrp:read', 'procurement:manage']) },
      row(status),
    );
    await flush();
    await open(host, 'open');
    expect(host.querySelector('[data-testid="kt-mrp-create-purchase"]')).toBeNull();
    render(null, host);
  },
);

it('explains exhausted capacity and prevents submission from the proposal drawer', async () => {
  const { host, submit } = setup(
    { permissions: new Set(['mrp:read', 'procurement:manage']) },
    row('RELEASED'),
  );
  await flush();
  await open(host, 'open');
  await open(host, 'create-purchase');
  await vi.waitFor(() => {
    expect(host.textContent).toContain('该建议目前没有可转数量。');
  });
  expect(host.querySelector('[name="quantity"]')).toBeNull();
  expect(submit).not.toHaveBeenCalled();
  render(null, host);
});

it('opens a source-fixed production-order form and renders per-line sales demand trace', async () => {
  const production = {
    ...row('RELEASED'),
    proposal_type: 'PRODUCTION',
    salesOrderAllocations: [
      {
        salesOrderLineId: 'sales-line-1',
        orderNumber: 'SO-26-004',
        lineNumber: 2,
        description: '50mm 景观草',
        baseQuantity: '4',
        baseUnitCode: 'M2',
      },
    ],
  };
  const { host, submit } = setup(
    {
      permissions: new Set(['mrp:read', 'production:plan', 'routing:read', 'sales-order:read']),
      loadProductionRoutings: () =>
        Promise.resolve([
          { value: 'routing-v1', label: 'RT-50 · 50mm 草坪', itemVersionId: 'component' },
        ]),
      loadRunDetail: vi.fn().mockResolvedValue({ proposals: [production] }),
    },
    production,
  );
  await flush();
  await open(host, 'open');
  await flush();
  expect(host.textContent).toContain('销售订单 SO-26-004 · 行 2');
  await open(host, 'create-production-order');
  await flush();
  expect(element(host, '[name="plannedQuantity"]').value).toBe('10');
  await formValues(host, {
    orderNumber: 'WO-SO-26-004-1',
    routingVersionId: 'routing-v1',
    plannedStartAt: '2026-11-27',
    plannedDueAt: '2026-12-01',
  });
  await submitForm(host);
  expect(submit).toHaveBeenCalledExactlyOnceWith('/api/v1/production-orders', {
    orderNumber: 'WO-SO-26-004-1',
    itemVersionId: 'component',
    routingVersionId: 'routing-v1',
    mrpProposalId: 'proposal-1',
    plannedQuantity: '10',
    plannedStartAt: '2026-11-27',
    plannedDueAt: '2026-12-01',
    sourceReference: 'WO-SO-26-004-1',
  });
});

it('TD-MFG-013 purchase creation requires the procurement write permission and a purchase proposal', async () => {
  for (const [permissions, proposal] of [
    [new Set(['mrp:read']), row()],
    [new Set(['mrp:read', 'procurement:manage']), { ...row(), proposal_type: 'PRODUCTION' }],
  ] as const) {
    const { host } = setup({ permissions }, proposal);
    await flush();
    await open(host, 'open');
    expect(host.querySelector('[data-testid="kt-mrp-create-purchase"]')).toBeNull();
    render(null, host);
  }
});

it('TD-MFG-013 lists purchase orders linked to the selected proposal', async () => {
  const { host } = setup({
    loadRunDetail: () =>
      Promise.resolve({
        proposals: [row()],
        purchaseOrders: [
          {
            proposalId: 'proposal-1',
            orderId: 'po-1',
            poNumber: 'PO-LINKED',
            status: 'PARTIALLY_RECEIVED',
            lines: [
              {
                lineNumber: 1,
                sku: 'RM-RAW',
                orderedQuantity: 10,
                receivedQuantity: 4,
                shortClosedQuantity: 6,
                openQuantity: 0,
                sourceAllocations: [
                  {
                    sourceSalesOrderLineId: 'sales-line-2',
                    sourceSalesOrderLineNumber: 2,
                    sourceSalesQuantity: 6,
                    sourceSalesUnitCode: 'ROLL',
                    sourceBaseQuantity: 12,
                    sourceBaseUnitCode: 'M2',
                    sourceConversionFactor: 2,
                    allocatedQuantity: 10,
                    releasedQuantity: 6,
                    activeQuantity: 4,
                    proposalUnitCode: 'KG',
                    mrpTrace: { bomPaths: [['bom-version-v1']] },
                  },
                ],
              },
            ],
          },
          { proposalId: 'other', orderId: 'po-2', poNumber: 'PO-OTHER', status: 'DRAFT' },
        ],
      }),
  });
  await flush();
  await open(host, 'open');
  await flush();
  expect(byId(host, 'purchases').textContent).toContain('PO-LINKED');
  expect(byId(host, 'purchases').textContent).toContain('建议 10 · 已收 4 · 短交关闭 6 · 未到 0');
  expect(byId(host, 'purchases').textContent).toContain('销售量 6 ROLL · 折算 12 M2（系数 2）');
  expect(byId(host, 'purchases').textContent).toContain(
    '采购建议分配 10 KG · 已释放 6 · 仍占用 4 · BOM 路径 1 条',
  );
  expect(byId(host, 'purchases').textContent).not.toContain('PO-OTHER');
  render(null, host);
});

const writeCases = [
  {
    id: 'create-policy',
    path: '/api/v1/mrp-policies',
    confirmation: '',
    values: {
      itemVersionId: 'component',
      makeOrBuy: 'BUY',
      safetyStock: '0.5',
      minimumOrderQuantity: '3',
      orderMultiple: '2',
      leadTimeDays: '4',
      freezeWindowDays: '5',
      effectiveAt: '2026-11-01',
    },
    wire: '{"itemVersionId":"component","makeOrBuy":"BUY","safetyStock":"0.5","minimumOrderQuantity":"3","orderMultiple":"2","leadTimeDays":4,"freezeWindowDays":5,"effectiveAt":"2026-11-01T00:00:00.000Z"}',
  },
  {
    id: 'create-demand',
    path: '/api/v1/mrp-demands',
    confirmation: '',
    values: {
      itemVersionId: 'component',
      sourceType: ' SALES-FORECAST ',
      sourceId: ' source-1 ',
      requiredAt: '2026-11-02',
      quantity: '3.5',
      priority: '2',
    },
    wire: '{"itemVersionId":"component","sourceType":"SALES-FORECAST","sourceId":"source-1","requiredAt":"2026-11-02","quantity":"3.5","priority":2}',
  },
  {
    id: 'run',
    path: '/api/v1/mrp-runs',
    confirmation: '确认运行',
    values: { runNumber: ' RUN-3 ', asOf: '2026-11-01', horizonEnd: '2026-12-01' },
    wire: '{"runNumber":"RUN-3","asOf":"2026-11-01T00:00:00.000Z","horizonEnd":"2026-12-01"}',
  },
  ...(['approve', 'reject'] as const).map((id) => ({
    id,
    path: `/api/v1/mrp-proposals/proposal-1/${id}`,
    confirmation: id === 'approve' ? '确认批准' : '确认拒绝',
    values: { reason: ' 核对 ', approval: ' EV ', freezeOverrideApproval: ' FREEZE ' },
    wire: '{"reason":"核对","evidence":{"approval":"EV","freezeOverrideApproval":"FREEZE"}}',
  })),
  {
    id: 'release',
    path: '/api/v1/mrp-proposals/proposal-1/release',
    confirmation: '确认下达',
    values: { reason: ' 核对 ', evidenceReference: ' REF ' },
    wire: '{"reason":"核对","evidence":{"reference":"REF"}}',
  },
];

describe('MRP console', () => {
  it.each(writeCases)(
    '$id keeps the legacy request body bytes',
    async ({ id, path, confirmation, values, wire }) => {
      const { host, submit, refresh } = setup({}, row(id === 'release' ? 'APPROVED' : 'PROPOSED'));
      await flush();
      await open(host, id);
      await formValues(host, values);
      await submitForm(host);
      if (confirmation) {
        expect(submit).not.toHaveBeenCalled();
        await confirm(host, '取消');
        expect(submit).not.toHaveBeenCalled();
        await submitForm(host);
        await confirm(host, confirmation);
      }
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls[0]?.[0]).toBe(path);
      expect(JSON.stringify(submit.mock.calls[0]?.[1])).toBe(wire);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(host.textContent).toMatch(/已新建|已登记|已运行|已批准|已拒绝|已下达/u);
    },
  );

  it('requires an item choice and puts the server error inside the form', async () => {
    const submit = vi
      .fn<MrpConsolePorts['submit']>()
      .mockRejectedValue(new Error('Internal server error'));
    const { host } = setup({ submit });
    await open(host, 'create-policy');
    await formValues(host, { makeOrBuy: 'BUY', effectiveAt: '2026-11-01' });
    await submitForm(host);
    expect(element(host, '.form-section [role="alert"]').textContent).toContain('请选择物料版本');
    expect(submit).not.toHaveBeenCalled();
    await formValues(host, { itemVersionId: 'component' });
    await submitForm(host);
    expect(element(host, '.form-section [role="alert"]').textContent).toContain(
      '服务器处理请求时出错',
    );
  });

  it('guards confirmed writes and refreshes the open proposal and latest batch total', async () => {
    let settle: (value: null) => void = () => undefined;
    const submit = vi.fn<MrpConsolePorts['submit']>(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    const approved = row('APPROVED');
    const refresh = vi.fn<MrpConsolePorts['refresh']>().mockResolvedValue(snapshot(approved));
    const loadRunDetail = vi
      .fn<MrpConsolePorts['loadRunDetail']>()
      .mockResolvedValueOnce({ proposals: [row()] })
      .mockResolvedValue({ proposals: [approved] });
    const { host } = setup({ submit, refresh, loadRunDetail });
    await flush();
    await open(host, 'open');
    expect(byId(host, 'formula').textContent).toContain('净需求 628.75');
    expect(byId(host, 'formula').textContent).toContain('按批量取整为 1000');
    expect(byId(host, 'freeze-warning').textContent).toContain('冻结窗口内');
    expect(host.querySelectorAll('[data-testid="kt-mrp-proposal-sku"]')).toHaveLength(1);
    await open(host, 'detail-approve');
    await formValues(host, { reason: '核对', approval: 'EV', freezeOverrideApproval: 'FREEZE' });
    await submitForm(host);
    await confirm(host, '确认批准');
    await submitForm(host);
    expect(host.querySelector('.confirm-dialog')).toBeNull();
    expect(submit).toHaveBeenCalledTimes(1);
    settle(null);
    await flush();
    expect(byId(host, 'detail-release').textContent).toBe('下达');
    expect(byId(host, 'summary').textContent).toContain('已审批 1');
    expect(byId(host, 'detail').textContent).toContain('已审批');
  });

  it('keeps a saved approval when the batch list fails to refresh', async () => {
    const approved = row('APPROVED');
    const refresh = vi
      .fn<MrpConsolePorts['refresh']>()
      .mockRejectedValue(new Error('批次列表刷新失败'));
    const loadRunDetail = vi
      .fn<MrpConsolePorts['loadRunDetail']>()
      .mockResolvedValueOnce({ proposals: [row()] })
      .mockResolvedValue({ proposals: [approved] });
    const fetchProposals = vi
      .fn<MrpConsolePorts['fetchProposals']>()
      .mockResolvedValueOnce({ items: [row()], nextCursor: null })
      .mockResolvedValue({ items: [approved], nextCursor: null });
    const { host, submit } = setup({ refresh, loadRunDetail, fetchProposals });
    await flush();
    await open(host, 'open');
    await open(host, 'detail-approve');
    await formValues(host, { reason: '核对', approval: 'EV', freezeOverrideApproval: 'FREEZE' });
    await submitForm(host);
    await confirm(host, '确认批准');
    expect(submit).toHaveBeenCalledTimes(1);
    expect(byId(host, 'detail').textContent).toContain('已审批');
    expect(byId(host, 'detail-release').textContent).toBe('下达');
    expect(host.querySelector('[data-testid="kt-mrp-detail-approve"]')).toBeNull();
    expect(byId(host, 'refresh-error').textContent).toContain('批次列表刷新失败');
    expect(element(host, '.console-notice').textContent).toContain('已批准');
  });

  it('disables entry actions while the list refresh is in progress', async () => {
    let complete: (value: MrpSnapshot) => void = () => undefined;
    const refresh = vi.fn<MrpConsolePorts['refresh']>(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const { host } = setup({ refresh });
    await flush();
    await open(host, 'refresh');
    for (const id of ['create-policy', 'create-demand', 'run'])
      expect(byId(host, id).disabled).toBe(true);
    complete(snapshot());
    await flush();
    await open(host, 'create-demand');
    expect(element(host, '.detail-drawer').textContent).toContain('登记独立需求');
  });

  it('clears the old batch rows while recommendations for a new run load', async () => {
    let finish: (page: MrpPage) => void = () => undefined;
    const fetchProposals = vi
      .fn<MrpConsolePorts['fetchProposals']>()
      .mockResolvedValueOnce({ items: [row()], nextCursor: null })
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const before = snapshot();
    const created = { id: 'new', run_number: 'RUN-3', status: 'COMPUTED' };
    const refresh = vi
      .fn<MrpConsolePorts['refresh']>()
      .mockResolvedValue({ ...before, runs: [created, ...(before.runs ?? [])] });
    const { host } = setup({ fetchProposals, refresh });
    await flush();
    await open(host, 'run');
    await formValues(host, { runNumber: 'RUN-3', asOf: '2026-12-01', horizonEnd: '2026-12-01' });
    await submitForm(host);
    await confirm(host, '确认运行');
    expect(byId(host, 'run-heading').textContent).toBe('RUN-3 · 已计算');
    expect(host.querySelectorAll('[data-testid="kt-mrp-open"]')).toHaveLength(0);
    finish({ items: [{ ...row(), id: 'proposal-2', mrp_run_id: 'new' }], nextCursor: null });
    await flush();
    expect(host.querySelectorAll('[data-testid="kt-mrp-open"]')).toHaveLength(1);
  });

  it('avoids unavailable proposal requests and hides write actions for policy readers', async () => {
    const { host, fetchProposals } = setup({
      permissions: new Set(['mrp-policy:read']),
      initial: { policies: [], demands: null, runs: null },
    });
    await flush();
    expect(byId(host, 'tab-policies').getAttribute('aria-selected')).toBe('true');
    expect(host.querySelector('[data-testid="kt-mrp-create-policy"]')).toBeNull();
    expect(host.querySelector('[data-testid="kt-mrp-run"]')).toBeNull();
    await open(host, 'tab-proposals');
    expect(byId(host, 'unreadable').textContent).toContain('mrp:read');
    expect(fetchProposals).not.toHaveBeenCalled();
  });

  it('switches batch, applies filters and uses the current cursor', async () => {
    const page = { items: [row()], nextCursor: 'next' };
    const fetchProposals = vi.fn<MrpConsolePorts['fetchProposals']>().mockResolvedValue(page);
    const { host } = setup({ fetchProposals });
    await flush();
    await open(host, 'filter-override');
    expect(fetchProposals).toHaveBeenLastCalledWith({
      runId: 'latest',
      freezeOverride: true,
      limit: 50,
    });
    const search = byId(host, 'search');
    search.value = 'COMPONENT';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    await open(host, 'search-submit');
    expect(fetchProposals).toHaveBeenLastCalledWith({
      runId: 'latest',
      freezeOverride: true,
      query: 'COMPONENT',
      limit: 50,
    });
    element(host, '.data-table-footer button').click();
    await flush();
    expect(fetchProposals).toHaveBeenLastCalledWith({
      runId: 'latest',
      freezeOverride: true,
      query: 'COMPONENT',
      limit: 50,
      cursor: 'next',
    });
    await open(host, 'tab-runs');
    const buttons = expectTestElements(
      host.querySelectorAll('[data-testid="kt-mrp-run-proposals"]'),
    );
    buttons[1]?.click();
    await flush();
    expect(fetchProposals).toHaveBeenLastCalledWith({
      runId: 'old',
      freezeOverride: true,
      query: 'COMPONENT',
      limit: 50,
    });
    expect(byId(host, 'run-heading').textContent).toBe('RUN-1 · 已计算');
  });
});

it.each([
  [{ bomEdges: [], bomEvidence: 'FROZEN' }, 'BOM 路径来自本批次计算时冻结的版本。'],
  [{ bomEdges: [] }, '当前详情未提供 BOM 版本来源。'],
  [
    { bomEdges: [], bomEvidence: 'LEGACY_RECONSTRUCTED' },
    '历史 BOM 按基准日从当前目录重构，仅供参考。',
  ],
  [{}, null],
] as const)('shows BOM evidence only for a readable explanation: %j', async (detail, caption) => {
  const loadRunDetail = vi
    .fn<MrpConsolePorts['loadRunDetail']>()
    .mockResolvedValue({ ...detail, proposals: [row()] });
  const { host } = setup({ loadRunDetail });
  await flush();
  await open(host, 'open');
  const label = host.querySelector('[data-testid="kt-mrp-bom-evidence"]');
  expect(label?.textContent ?? null).toBe(caption);
  render(null, host);
});

it('retains only relevant demand paths, with per-level rounding and distinct snapshot keys', () => {
  const edge = (parent: string, component: string, outputQuantity: number) => ({
    parentItemVersionId: parent,
    componentItemVersionId: component,
    outputQuantity,
    quantity: 1,
    scrapBasisPoints: 0,
    lineNumber: 1,
  });
  const demand = (id: string) => ({
    id,
    item_version_id: 'parent',
    quantity: 1,
    required_at: '2026-12-01',
  });
  const tree = explanationOf(
    {
      bomEdges: [
        edge('parent', 'middle', 3),
        { ...edge('parent', 'other', 1), lineNumber: 2 },
        edge('middle', 'component', 2),
        edge('component', 'parent', 1),
      ],
      demandSnapshots: [demand('d1'), demand('d2'), { ...demand('d3'), required_at: '2026-12-02' }],
    },
    row(),
  );
  expect(tree.map((node) => node.key)).toEqual(['d1', 'd2']);
  expect(tree[0]?.children.map((node) => node.itemVersionId)).toEqual(['middle']);
  expect(tree[0]?.children[0]?.quantity).toBe(0.333333);
  expect(tree[0]?.children[0]?.children[0]).toMatchObject({
    target: true,
    level: 2,
    quantity: 0.166667,
    children: [],
  });
});
