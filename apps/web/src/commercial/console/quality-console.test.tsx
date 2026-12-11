import { act } from 'preact/test-utils';
import { expect, it, vi } from 'vitest';
import { installGlobalTestDom, type TestElement } from '../../../test/fixtures/preact-dom';
import { operationsContext } from '../../../test/fixtures/operations-context';
import type { OperationsViewContext } from '../operations-view-ports';
import { mountQualityConsole } from './quality-console';
import {
  newQualityInspection,
  newQualityPlan,
  publishQualityPlan,
  qualityInspectionCommand,
  qualityResult,
} from './quality-forms';
import { trimOpsValues } from './ops-form';

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

it('renders the Chinese complaint ledger and exposes batch triage only to the assigned roles', async () => {
  const row = {
    id: 'complaint-1',
    complaint_number: 'CMP-2026-001',
    customerName: '华北体育工程',
    severity: 'MAJOR',
    state: 'REPORTED',
    version: 1,
    sales_order_id: 'sales-order-1',
    shipment_id: 'shipment-1',
    inventory_lot_id: 'lot-1',
    quality_inspection_id: 'inspection-1',
    closure_due_at: '2026-09-01T08:00:00Z',
  };
  for (const canAssign of [true, false]) {
    const { context } = operationsContext();
    const host = installGlobalTestDom().document.createElement('div');
    const get = vi.fn((url: string) =>
      Promise.resolve(
        url.includes('?')
          ? { items: [row], nextCursor: null }
          : {
              ...row,
              events: [{ state: 'REPORTED', reason: '收到投诉' }],
              ncr: {
                ncr_number: 'NCR-1',
                state: 'DISPOSITIONED',
                disposition: '返工',
                events: [{ state: 'DISPOSITIONED', reason: '隔离后返工' }],
                capa: {
                  capa_number: 'CAPA-1',
                  state: 'VERIFIED',
                  root_cause_snapshot: { summary: '工艺参数偏移' },
                  actions: [
                    {
                      description: '校准设备',
                      owner_id: 'employee-1',
                      due_at: '2026-10-01T00:00:00Z',
                      completion: { id: 'completion-1' },
                    },
                  ],
                  events: [{ state: 'VERIFIED', reason: '抽检通过' }],
                  verifications: [
                    {
                      verified_at: '2026-10-02T00:00:00Z',
                      standard: '连续三批合格',
                      sample_scope: '3 batches',
                      result: 'PASS',
                    },
                  ],
                },
              },
            },
      ),
    );
    const configured: OperationsViewContext = {
      ...context,
      permissions: canAssign
        ? new Set(['complaint:read', 'complaint:triage', 'complaint:assign'])
        : new Set(['complaint:read']),
      controller: {
        ...context.controller,
        views: new Map([
          [
            '/api/v1/complaint-assignment-options',
            [{ id: 'investigator-1', name: '质量调查员', employeeNumber: 'Q-001' }],
          ],
        ]),
        api: { ...context.controller.api, get: (url) => Promise.resolve(get(url)) },
      },
      ports: {
        ...context.ports,
        businessStateLabel: () => '—',
        COMPLAINT_SEVERITY_LABELS: { MAJOR: '重大' },
        COMPLAINT_STATE_LABELS: { REPORTED: '待分诊' },
      },
    };
    await act(async () => {
      mountQualityConsole(host as unknown as HTMLElement, configured);
      await tick();
    });
    expect(get).toHaveBeenCalledExactlyOnceWith('/api/v1/complaints?limit=25');
    expect(host.querySelector('[data-testid="kt-qi-complaints-ledger"]')).not.toBeNull();
    for (const text of ['客户投诉与整改闭环', 'CMP-2026-001', '重大', '待分诊'])
      expect(host.textContent).toContain(text);
    for (const text of ['REPORTED', 'MAJOR', '发布处理时限'])
      expect(host.textContent).not.toContain(text);
    expect(host.textContent.includes('批量分派')).toBe(canAssign);
    expect(host.querySelector('[data-testid="kt-qi-tab-inspections"]')).toBeNull();
    const trigger = host.querySelector('[data-testid="kt-qi-complaints-open"]') as TestElement;
    await act(async () => {
      trigger.click();
      await tick();
    });
    expect(get).toHaveBeenLastCalledWith('/api/v1/complaints/complaint-1');
    expect(host.querySelector('[data-testid="kt-qi-complaint-sla"]')?.textContent).toContain(
      '关闭倒计时',
    );
    expect(host.querySelector('[data-testid="kt-qi-complaint-timeline"]')?.textContent).toContain(
      '收到投诉',
    );
    for (const [testId, text] of [
      ['kt-qi-complaint-ncr', 'NCR-1'],
      ['kt-qi-complaint-ncr-events', '隔离后返工'],
      ['kt-qi-complaint-capa', 'CAPA-1'],
      ['kt-qi-complaint-capa-actions', '校准设备'],
      ['kt-qi-complaint-capa-events', '抽检通过'],
      ['kt-qi-complaint-capa-verifications', '连续三批合格'],
    ] as const) {
      expect(host.querySelector(`[data-testid="${testId}"]`)?.textContent).toContain(text);
    }
    for (const id of ['sales-order-1', 'shipment-1', 'lot-1', 'inspection-1'])
      expect(host.textContent).toContain(id);
  }
});

it.each([
  {
    permissions: ['capa:read', 'capa:manage'],
    state: 'PENDING_CAPA',
    ncrState: 'DISPOSITIONED',
    capa: null,
    expectedAction: '建立纠正预防措施',
  },
  {
    permissions: ['capa:read', 'capa:verify'],
    state: 'READY_FOR_VERIFICATION',
    ncrState: 'DISPOSITIONED',
    capa: {
      id: 'capa-1',
      capaNumber: 'CAPA-1',
      state: 'READY_FOR_VERIFICATION',
      version: 3,
      actions: [
        {
          id: 'action-1',
          description: '调整固化工艺',
          ownerId: 'owner-1',
          dueAt: '2026-12-20',
          completion: { id: 'completion-1' },
        },
      ],
      verifications: [],
    },
    expectedAction: '验证整改效果',
  },
  {
    permissions: ['capa:read', 'capa:manage'],
    state: 'ACTIONS_IN_PROGRESS',
    ncrState: 'DISPOSITIONED',
    capa: {
      id: 'capa-1',
      capaNumber: 'CAPA-1',
      state: 'ACTIONS_IN_PROGRESS',
      version: 3,
      actions: [
        {
          id: 'action-1',
          description: '调整固化工艺',
          ownerId: 'owner-1',
          dueAt: '2026-12-20',
          completion: { id: 'completion-1' },
        },
      ],
      verifications: [{ id: 'verification-1', result: 'FAILED' }],
    },
    expectedAction: '新增整改措施',
  },
  {
    permissions: ['capa:read'],
    state: 'OPEN',
    ncrState: 'DISPOSITIONED',
    capa: {
      id: 'capa-1',
      capaNumber: 'CAPA-1',
      state: 'OPEN',
      version: 1,
      actions: [
        {
          id: 'action-1',
          description: '调整固化工艺',
          ownerId: 'owner-1',
          dueAt: '2026-12-20',
        },
      ],
      verifications: [],
    },
    expectedAction: null,
  },
] as const)(
  'provides an isolated CAPA queue for the granted role: $permissions',
  async ({ permissions, state, ncrState, capa, expectedAction }) => {
    const { context } = operationsContext();
    const host = installGlobalTestDom().document.createElement('div');
    const complaint = { id: 'complaint-1', version: 5, severity: 'MAJOR' };
    const ncr = {
      id: 'ncr-1',
      ncrNumber: 'NCR-1',
      state: ncrState,
      version: 4,
      defectType: '尺寸偏差',
      rootCause: { conclusion: '模具温度控制偏移' },
      disposition: '返工',
      capa,
    };
    const row = {
      id: 'ncr-1',
      ncrNumber: 'NCR-1',
      state,
      complaintVersion: complaint.version,
      severity: complaint.severity,
      targetAt: '2026-12-31',
      complaint,
      ncr,
      capa,
    };
    const get = vi.fn((url: string) =>
      Promise.resolve(
        url === '/api/v1/capa-work/ncr-1'
          ? { ...row, ncr: { ...ncr, capa: undefined }, capa }
          : { items: [row], nextCursor: null },
      ),
    );
    const configured: OperationsViewContext = {
      ...context,
      currentEmployeeId: 'employee-self',
      permissions: new Set(permissions),
      controller: {
        ...context.controller,
        api: { ...context.controller.api, get: (url) => Promise.resolve(get(url)) },
      },
    };
    await act(async () => {
      mountQualityConsole(host as unknown as HTMLElement, configured);
      await tick();
    });
    expect(get).toHaveBeenCalledExactlyOnceWith('/api/v1/capa-work?limit=25');
    expect(host.querySelector('[data-testid="kt-qi-tab-capa"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kt-qi-capa-search"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kt-qi-capa-search-submit"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kt-qi-tab-complaints"]')).toBeNull();
    expect(get.mock.calls.some(([url]) => url.includes('/api/v1/complaints'))).toBe(false);
    expect(host.textContent).toContain('CAPA 整改工作');
    expect(host.textContent).toContain('NCR-1');
    expect(host.textContent).not.toContain('华北体育工程');
    await act(async () => {
      (host.querySelector('[data-testid="kt-qi-capa-open"]') as TestElement).click();
      await tick();
    });
    expect(get).toHaveBeenLastCalledWith('/api/v1/capa-work/ncr-1');
    expect(host.querySelector('[data-testid="kt-qi-capa-detail"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kt-qi-capa-source"]')?.textContent).toContain(
      '模具温度控制偏移',
    );
    expect(host.querySelector('[data-testid="kt-qi-capa-actions"]')?.textContent).toContain(
      capa ? '调整固化工艺' : '尚未登记整改行动',
    );
    const action = [...host.querySelectorAll('.detail-drawer .console-row-actions button')].find(
      (button) => button.textContent === expectedAction,
    );
    expect(action !== undefined).toBe(expectedAction !== null);
    if (action && expectedAction === '建立纠正预防措施') {
      await act(async () => {
        action.click();
        await tick();
      });
      expect(host.querySelector('[name="ownerId"]')?.textContent).toContain('我（当前登录员工）');
    }
  },
);

it('applies CAPA search and cursor paging only to the CAPA endpoint', async () => {
  const { context } = operationsContext();
  const host = installGlobalTestDom().document.createElement('div');
  const get = vi.fn((url: string) => {
    expect(url).toContain('/api/v1/capa-work');
    return Promise.resolve({ items: [], nextCursor: null });
  });
  const configured: OperationsViewContext = {
    ...context,
    permissions: new Set(['capa:read']),
    controller: {
      ...context.controller,
      api: { ...context.controller.api, get: (url) => Promise.resolve(get(url)) },
    },
  };
  await act(async () => {
    mountQualityConsole(host as unknown as HTMLElement, configured);
    await tick();
  });
  const search = host.querySelector('[data-testid="kt-qi-capa-search"]') as TestElement;
  await act(async () => {
    search.value = 'NCR-9';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    (host.querySelector('[data-testid="kt-qi-capa-search-submit"]') as TestElement).click();
    await tick();
  });
  expect(get).toHaveBeenLastCalledWith('/api/v1/capa-work?limit=25&query=NCR-9');
  expect(get).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain('暂无CAPA 整改工作');
});

it('announces CAPA list load failures accessibly', async () => {
  const { context } = operationsContext();
  const host = installGlobalTestDom().document.createElement('div');
  const configured: OperationsViewContext = {
    ...context,
    permissions: new Set(['capa:read']),
    controller: {
      ...context.controller,
      api: {
        ...context.controller.api,
        get: () => Promise.reject(new Error('CAPA 工作列表暂不可用')),
      },
    },
  };
  await act(async () => {
    mountQualityConsole(host as unknown as HTMLElement, configured);
    await tick();
  });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('CAPA 工作列表暂不可用');
});

it('retains the exact quality form bytes including blank, trimmed, omitted and derived values', () => {
  const now = () => new Date('2026-11-25T12:00:00.000Z');
  const date = '2026-11-25T12:00:00.000Z';
  const plan = newQualityPlan([]);
  expect(
    JSON.stringify(
      plan.payload(
        trimOpsValues({
          code: ' QP-1 ',
          name: ' 计划 ',
          itemVersionId: 'item',
          inspectionStage: 'FINAL',
          samplingMethod: '全检',
          acceptanceRule: '必检',
          effectiveAt: date,
          characteristicCode: 'LENGTH',
          characteristicName: '长度',
          lowerLimit: '',
        }),
      ),
    ),
  ).toBe(
    '["/api/v1/quality-plans",{"code":"QP-1","name":"计划","itemVersionId":"item","inspectionStage":"FINAL","samplingMethod":"全检","acceptanceRule":{"description":"必检"},"effectiveAt":"2026-11-25T12:00:00.000Z","characteristics":[{"code":"LENGTH","name":"长度","dataType":"NUMERIC","lowerLimit":"","required":true,"instructions":""}],"publish":true}]',
  );
  expect(JSON.stringify(publishQualityPlan('plan').payload({ confirmation: 'ignored' }))).toBe(
    '["/api/v1/quality-plans/plan/publish",{}]',
  );
  expect(
    JSON.stringify(
      newQualityInspection([], [{ value: 'roll', lotId: 'lot', label: '卷一 · 批次一' }]).payload({
        inspectionNumber: 'QI-1',
        planVersionId: 'plan',
        sourceId: 'roll',
        sampleSize: '2.5',
      }),
    ),
  ).toBe(
    '["/api/v1/quality-inspections",{"inspectionNumber":"QI-1","planVersionId":"plan","lotId":"lot","sourceType":"PRODUCTION_ROLL","sourceId":"roll","sampleSize":"2.5"}]',
  );
  for (const action of ['sample', 'complete', 'cancel', 'release', 'reject'] as const) {
    expect(
      JSON.stringify(
        qualityInspectionCommand('inspection', action).payload({
          reason: '检查',
          evidence: 'E-1',
          idempotencyKey: 'K-1',
        }),
      ),
    ).toBe(
      `["/api/v1/quality-inspections/inspection/${action}",{"reason":"检查","evidence":{"reference":"E-1"},"idempotencyKey":"K-1"}]`,
    );
  }
  expect(
    JSON.stringify(
      qualityResult('inspection', [], now).payload({
        characteristicId: 'length',
        measuredNumeric: '10.5',
        passed: 'false',
        idempotencyKey: 'K-2',
      }),
    ),
  ).toBe(
    '["/api/v1/quality-inspections/inspection/results",{"characteristicId":"length","measuredNumeric":"10.5","passed":false,"notes":"","occurredAt":"2026-11-25T12:00:00.000Z","idempotencyKey":"K-2"}]',
  );
});

it('searches and pages actual rolls, scopes plans to the selected item, and carries the exact lot', async () => {
  const { context } = operationsContext();
  const host = installGlobalTestDom().document.createElement('div');
  const get = vi.fn((url: string) => {
    if (url.includes('/quality-inspection-sources?')) {
      const params = new URLSearchParams(url.split('?')[1]);
      if (params.get('kind') === 'rolls') {
        if (!params.has('query') && !params.has('cursor'))
          return {
            items: [
              {
                id: 'roll-1',
                rollId: 'roll-1',
                lotId: 'lot-1',
                lotNumber: 'LOT-1',
                rollNumber: 'ROLL-1',
                itemVersionId: 'item-1',
                sku: 'SKU-1',
              },
            ],
            nextCursor: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          };
        return {
          items: [
            {
              id: 'roll-2',
              rollId: 'roll-2',
              lotId: 'lot-2',
              lotNumber: 'LOT-2',
              rollNumber: 'ROLL-2',
              itemVersionId: 'item-2',
              sku: 'SKU-2',
            },
          ],
          nextCursor: null,
        };
      }
      if (params.get('kind') === 'returns') return { items: [], nextCursor: null };
      return {
        items: [{ id: 'plan-2', code: 'PLAN-2', name: '计划二', itemVersionId: 'item-2' }],
        nextCursor: null,
      };
    }
    return { items: [], nextCursor: null, summary: { open: '0', sampled: '0', completed: '0' } };
  });
  const configured: OperationsViewContext = {
    ...context,
    permissions: new Set(['quality:inspect']),
    controller: {
      ...context.controller,
      api: { ...context.controller.api, get: (url) => Promise.resolve(get(url)) },
    },
    ports: { ...context.ports, businessStateLabel: () => '—' },
  };
  await act(async () => {
    mountQualityConsole(host as unknown as HTMLElement, configured);
    await tick();
  });
  expect(host.textContent).toContain('＋ 开立检验');
  expect(get.mock.calls.some(([url]) => url.includes('/quality-plans?'))).toBe(false);
  expect(get.mock.calls.some(([url]) => url.includes('/lot-traceability?'))).toBe(false);
  await act(async () => {
    (host.querySelector('button.primary.compact') as TestElement).click();
    await tick();
  });
  await act(async () => {
    const more = [...host.querySelectorAll('button')].find(
      (button) => button.textContent === '加载更多待检来源',
    ) as TestElement;
    more.click();
    await tick();
  });
  expect(
    get.mock.calls.some(([url]) => url.includes('cursor=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')),
  ).toBe(true);
  const rollSearch = host.querySelectorAll('input[type="search"]')[0] as TestElement;
  rollSearch.value = 'ROLL-2';
  await act(async () => {
    rollSearch.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
  });
  expect(get.mock.calls.some(([url]) => url.includes('query=ROLL-2'))).toBe(true);
  const rollSelect = host.querySelector('select') as TestElement;
  rollSelect.value = 'roll-2';
  await act(async () => {
    rollSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
  });
  expect(get).toHaveBeenCalledWith(expect.stringContaining('kind=plans'));
  const planSearch = host.querySelectorAll('input[type="search"]')[1] as TestElement;
  planSearch.value = '计划二';
  await act(async () => {
    planSearch.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
  });
  expect(get.mock.calls.some(([url]) => url.includes('query=%E8%AE%A1%E5%88%92%E4%BA%8C'))).toBe(
    true,
  );
  const planSelect = host.querySelectorAll('select')[1] as TestElement;
  planSelect.value = 'plan-2';
  await act(async () => {
    planSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
  });
  await act(async () => {
    const continueButton = [...host.querySelectorAll('button')].find(
      (button) => button.textContent === '继续填写检验单',
    ) as TestElement;
    continueButton.click();
    await tick();
  });
  expect(host.textContent).toContain('开立批次检验');
  expect((host.querySelector('select[name="planVersionId"]') as TestElement | null)?.value).toBe(
    'plan-2',
  );
  expect((host.querySelector('select[name="sourceId"]') as TestElement | null)?.value).toBe(
    'roll-2',
  );
  expect(get).toHaveBeenCalledWith(expect.stringContaining('itemVersionId=item-2'));
  const form = newQualityInspection(
    [{ value: 'plan-2', label: 'PLAN-2 · 计划二' }],
    [{ value: 'roll-2', lotId: 'lot-2', label: 'ROLL-2 · LOT-2' }],
  );
  expect(
    form.payload({
      inspectionNumber: 'QI-2',
      planVersionId: 'plan-2',
      sourceId: 'roll-2',
      sampleSize: '1',
    }),
  ).toEqual([
    '/api/v1/quality-inspections',
    {
      inspectionNumber: 'QI-2',
      planVersionId: 'plan-2',
      lotId: 'lot-2',
      sourceType: 'PRODUCTION_ROLL',
      sourceId: 'roll-2',
      sampleSize: '1',
    },
  ]);
});

it('offers quarantined shipment returns to the matching inspection plan', async () => {
  const { context } = operationsContext();
  const host = installGlobalTestDom().document.createElement('div');
  const get = vi.fn((url: string) => {
    if (url.includes('/quality-inspection-sources?')) {
      const params = new URLSearchParams(url.split('?')[1]);
      if (params.get('kind') === 'returns')
        return {
          items: [
            {
              id: 'return-1',
              rollId: 'return-1',
              sourceType: 'SHIPMENT_RETURN',
              returnNumber: 'RMA-1',
              lotId: 'return-lot-1',
              lotNumber: 'RMA-LOT-1',
              itemVersionId: 'item-1',
              sku: 'SKU-1',
            },
          ],
          nextCursor: null,
        };
      if (params.get('kind') === 'rolls') return { items: [], nextCursor: null };
      return {
        items: [{ id: 'plan-1', code: 'PLAN-1', name: '返货检验', itemVersionId: 'item-1' }],
        nextCursor: null,
      };
    }
    return { items: [], nextCursor: null, summary: { open: '0', sampled: '0', completed: '0' } };
  });
  const configured: OperationsViewContext = {
    ...context,
    permissions: new Set(['quality:inspect']),
    controller: {
      ...context.controller,
      api: { ...context.controller.api, get: (url) => Promise.resolve(get(url)) },
    },
    ports: { ...context.ports, businessStateLabel: () => '—' },
  };
  await act(async () => {
    mountQualityConsole(host as unknown as HTMLElement, configured);
    await tick();
  });
  await act(async () => {
    (host.querySelector('button.primary.compact') as TestElement).click();
    await tick();
  });
  const sourceSelect = host.querySelector('select') as TestElement;
  sourceSelect.value = 'return-1';
  await act(async () => {
    sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
  });
  expect(
    get.mock.calls.some(
      ([url]) => url.includes('kind=plans') && url.includes('itemVersionId=item-1'),
    ),
  ).toBe(true);
  const planSelect = host.querySelectorAll('select')[1] as TestElement;
  planSelect.value = 'plan-1';
  await act(async () => {
    planSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
  });
  await act(async () => {
    const continueButton = [...host.querySelectorAll('button')].find(
      (button) => button.textContent === '继续填写检验单',
    ) as TestElement;
    continueButton.click();
    await tick();
  });
  expect((host.querySelector('select[name="planVersionId"]') as TestElement | null)?.value).toBe(
    'plan-1',
  );
  expect((host.querySelector('select[name="sourceId"]') as TestElement | null)?.value).toBe(
    'return-1',
  );
  expect(
    newQualityInspection(
      [{ value: 'plan-1', label: 'PLAN-1 · 返货检验' }],
      [
        {
          value: 'return-1',
          lotId: 'return-lot-1',
          sourceType: 'SHIPMENT_RETURN',
          label: 'RMA-1 · RMA-LOT-1',
        },
      ],
    ).payload({
      inspectionNumber: 'QI-RMA-1',
      planVersionId: 'plan-1',
      sourceId: 'return-1',
      sampleSize: '1',
    }),
  ).toEqual([
    '/api/v1/quality-inspections',
    {
      inspectionNumber: 'QI-RMA-1',
      planVersionId: 'plan-1',
      lotId: 'return-lot-1',
      sourceType: 'SHIPMENT_RETURN',
      sourceId: 'return-1',
      sampleSize: '1',
    },
  ]);
});
