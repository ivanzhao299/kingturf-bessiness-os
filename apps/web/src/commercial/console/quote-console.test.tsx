// U3-COM-3 报价控制台白盒行为测试（Preact 分域重写后的行为面；
// 测试 DOM=零依赖 double（test/fixtures/preact-dom.ts，与 opportunity/solution 同源）。
import { describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import type { ComponentType } from 'preact';
import {
  installGlobalTestDom,
  TestDocument,
  TestEvent,
  type TestElement,
  expectTestElement,
} from '../../../test/fixtures/preact-dom';
import { QuoteConsolePage } from './quote-console';
import type { QuoteDraft } from '../quote-draft';
import { displayTime } from '../../shared/business-format';
import { noticeOf } from '../../../test/fixtures/console-notice';
import type { QuoteConsolePorts, QuoteSnapshot } from './quote-ports';

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

const element = (node: unknown): TestElement => {
  if (node === null || node === undefined || (node as { nodeType?: number }).nodeType !== 1)
    throw new Error(`expected element, got ${String(node)}`);
  return expectTestElement(node);
};

const quote = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'quote-r2',
  quoteId: 'quote-1',
  opportunityId: 'op-1',
  quoteNumber: 'Q-2026-001',
  revision: 2,
  status: 'APPROVED',
  ctrVersionId: 'ctr-v1-aaaa',
  technicalSolutionRevisionId: 'solution-1-aa',
  costDecisionId: 'cost-1-aaaa',
  policyVersionId: 'policy-1-aa',
  approvalRequired: true,
  currency: 'CNY',
  subtotal: '1000000',
  discount: '0',
  total: '1000000',
  costTotal: '752209',
  margin: '247791',
  marginBasisPoints: 2477,
  validUntil: '2026-12-31T23:59:59.000Z',
  issuedAt: null,
  lines: [
    {
      description: '人造草坪系统',
      quantity: '8050',
      unit_code: 'M2',
      unit_price: '108',
      total: '869400',
    },
  ],
  ...overrides,
});

const snapshot = (): QuoteSnapshot => ({
  quotes: [
    quote(),
    quote({ id: 'quote-r1', revision: 1, status: 'ISSUED', issuedAt: '2026-11-20T01:00:00.000Z' }),
  ],
  costs: [
    {
      id: 'cost-1',
      costBasis: 'ORDER_TOTAL',
      opportunityId: 'op-1',
      technicalSolutionRevisionId: 'solution-1',
      currency: 'CNY',
      total: '652050',
    },
  ],
  policies: [{ id: 'policy-1', code: 'SP-1', version: 1, status: 'PUBLISHED' }],
  solutions: [{ id: 'solution-1', ctrVersionId: 'ctr-v1' }],
  ctrs: [{ id: 'ctr-v1', opportunityId: 'op-1', code: 'CTR-1', version: 1, status: 'APPROVED' }],
  preferredCostDecisionId: '',
});

const portsFor = (
  extraPermissions: readonly string[] = [],
  overrides: Partial<QuoteConsolePorts> = {},
): QuoteConsolePorts => ({
  permissions: new Set(['quote:read', ...extraPermissions]),
  initialSnapshot: snapshot(),
  textValue: (value, fallback = '') =>
    typeof value === 'string' || typeof value === 'number' ? String(value) : fallback,
  recordValue: (value) =>
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {},
  decimalValue: (value) => String(Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000),
  printIssuedQuote: vi.fn(),
  submit: vi.fn().mockResolvedValue({ id: 'evaluation-1', passed: true }),
  command: vi.fn().mockResolvedValue(undefined),
  clearPreferredCostDecisionId: vi.fn(),
  refresh: vi.fn().mockResolvedValue(snapshot()),
  ...overrides,
});

const active = (): TestElement | null => TestDocument.current.activeElement as TestElement | null;

// DetailDrawer 的初焦在「绘制之后」才落到关闭按钮。下面的焦点用例先等它到位再开始；断言本身是同步的
// （FocusAnchor 在提交阶段把焦点带回抽屉），不与那个 effect 赛跑。
const eventually = async (condition: () => boolean, what: string): Promise<void> => {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
};

const mount = (ports: QuoteConsolePorts): TestElement => {
  const dom = installGlobalTestDom();
  const host = dom.document.createElement('div');
  render(h(QuoteConsolePage(ports) as ComponentType, {}), host);
  return host;
};

const fillField = (host: TestElement, name: string, value: string): void => {
  const drawer = element(host.querySelector('.detail-drawer'));
  const select = drawer
    .querySelectorAll('select')
    .find((item) => expectTestElement(item).getAttribute('name') === name) as
    TestElement | undefined;
  if (select) {
    select.value = value;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }
  const input = drawer
    .querySelectorAll('input,textarea')
    .find((item) => expectTestElement(item).getAttribute('name') === name) as
    TestElement | undefined;
  if (!input) throw new Error(`missing field ${name}`);
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
};

const CREATE_FORM: readonly (readonly [string, string])[] = [
  ['quoteNumber', 'Q-2026-009'],
  ['costDecisionId', 'cost-1'],
  ['policyVersionId', 'policy-1'],
  ['turfQuantity', '8050'],
  ['turfPrice', '108'],
  ['installationQuantity', '8050'],
  ['installationPrice', '28'],
  ['serviceQuantity', '1'],
  ['servicePrice', '60000'],
  ['discountPercent', '0'],
  ['validUntil', '2026-12-31'],
];

const draft: QuoteDraft = {
  customerId: 'cust-1',
  customerName: '学校',
  opportunityId: 'op-1',
  opportunityName: '球场',
  contacts: [
    { name: '联系人甲', primary: false },
    { name: '联系人乙', primary: true },
  ],
};

function mountDraft(overrides: Partial<QuoteConsolePorts> = {}) {
  let open!: (value: QuoteDraft) => void;
  const ports = portsFor(['quote:create'], {
    ...overrides,
    onDraft: (receive) => {
      open = receive;
    },
  });
  const host = mount(ports);
  open(draft);
  return { host, ports, open };
}

async function submitForm(host: TestElement) {
  await flush();
  element(host.querySelector('.detail-drawer button[type="submit"]')).click();
  await flush();
}

describe('标准报价快速起草', () => {
  it('客户、主联系人和商机预填，过滤其他商机成本、清除演示值，关闭后普通新建不带入客户', async () => {
    const { host, ports } = mountDraft({
      initialSnapshot: {
        ...snapshot(),
        preferredCostDecisionId: 'cost-2',
        costs: [...snapshot().costs, { id: 'cost-2', opportunityId: 'op-2', total: '500000' }],
      },
    });
    await flush();
    const field = (name: string) => element(host.querySelector(`[name="${name}"]`));
    expect(field('customerId').value).toBe('cust-1');
    expect(field('opportunityId').value).toBe('op-1');
    expect(field('draftContact').value).toBe('1');
    expect(field('costDecisionId').value).toBe('');
    expect(field('costDecisionId').textContent).not.toContain('500000');
    for (const name of ['turfPrice', 'turfQuantity', 'installationPrice', 'servicePrice'])
      expect(field(name).value).toBe('');
    for (const [name, value] of CREATE_FORM)
      fillField(host, name, name === 'costDecisionId' ? 'cost-2' : value);
    await submitForm(host);
    expect(host.textContent).toContain('请重新选择');
    expect(ports.submit).not.toHaveBeenCalled();
    element(host.querySelector('.drawer-close')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-quote-create"]')).click();
    await flush();
    expect(host.querySelector('[name="draftContact"]')).toBeNull();
    expect(field('costDecisionId').value).toBe('cost-2');
    expect(field('turfPrice').value).toBe('108');
  });

  it('无匹配成本时可刷新后继续同一份草稿，选填行必须成对，报价合同不额外携带客户与联系人', async () => {
    const { host, ports } = mountDraft({ initialSnapshot: { ...snapshot(), costs: [] } });
    await flush();
    expect(host.textContent).toContain('暂无可见的匹配成本');
    for (const [name, value] of CREATE_FORM.slice(0, 5))
      if (name !== 'costDecisionId') fillField(host, name, value);
    fillField(host, 'validUntil', '2099-06-30');
    await submitForm(host);
    expect(ports.submit).not.toHaveBeenCalled();
    element(host.querySelector('.detail-drawer .console-actions button')).click();
    await flush();
    expect(element(host.querySelector('[name="quoteNumber"]')).value).toBe('Q-2026-009');
    fillField(host, 'costDecisionId', 'cost-1');
    fillField(host, 'installationQuantity', '12');
    await submitForm(host);
    expect(host.textContent).toContain('铺装施工服务');
    expect(ports.submit).not.toHaveBeenCalled();
    fillField(host, 'installationQuantity', '');
    await submitForm(host);
    expect(ports.submit).toHaveBeenCalledTimes(2);
    const payload = vi.mocked(ports.submit).mock.calls[1]?.[1];
    expect(payload).toMatchObject({
      opportunityId: 'op-1',
      costDecisionId: 'cost-1',
      lines: [{ quantity: '8050', unitPrice: '108' }],
    });
    expect(payload).not.toHaveProperty('draftContact');
    expect(payload).not.toHaveProperty('customerId');
  });

  it('新商机重新起草清空上一份输入，多位非主联系人不自动选择', async () => {
    const { host, open } = mountDraft();
    await flush();
    fillField(host, 'quoteNumber', 'DISCARD');
    open({
      ...draft,
      opportunityId: 'op-2',
      contacts: draft.contacts.map((contact) => ({ ...contact, primary: false })),
    });
    await flush();
    expect(element(host.querySelector('[name="draftContact"]')).value).toBe('');
    expect(element(host.querySelector('[name="quoteNumber"]')).value).toBe('');
    expect(host.textContent).not.toContain('652050');
  });

  it.each(['', 'gone'])('无有效成本预选 "%s" 时不得替选首条', async (preferredCostDecisionId) => {
    const { host, ports } = mountDraft({
      initialSnapshot: { ...snapshot(), preferredCostDecisionId },
    });
    await flush();
    for (const [name, value] of CREATE_FORM)
      if (name !== 'costDecisionId') fillField(host, name, value);
    await submitForm(host);
    expect(host.textContent).toContain('请选择成本决策');
    expect(ports.submit).not.toHaveBeenCalled();
  });

  it.each([
    ['已选成本消失', { costs: [{ ...snapshot().costs[0], id: 'new-cost' }] }, '请重新选择'],
    ['无方案', { solutions: [] }, '缺少关联方案／已批准需求'],
    ['无需求', { ctrs: [] }, '缺少关联方案／已批准需求'],
    [
      '需求关联其他商机',
      { ctrs: [{ id: 'ctr-v1', status: 'APPROVED', opportunityId: 'other' }] },
      '商机不一致',
    ],
    ['成本缺少金额', { costs: [{ ...snapshot().costs[0], total: null }] }, '成本币种或金额不可用'],
    ['政策失效', { policies: [] }, '销售政策已不可用'],
  ] as const)('%s 时在发送预校验前拦下，保留报价编号', async (_name, change, reason) => {
    let current = snapshot();
    const { host, ports } = mountDraft({ currentSnapshot: () => current });
    await flush();
    for (const [name, value] of CREATE_FORM) fillField(host, name, value);
    current = { ...current, ...change };
    await submitForm(host);
    expect(host.textContent).toContain(reason);
    expect(element(host.querySelector('[name="quoteNumber"]')).value).toBe('Q-2026-009');
    expect(ports.submit).not.toHaveBeenCalled();
  });

  it('已创建后刷新失败仍保留成功回执，只重试读取', async () => {
    const refresh = vi
      .fn()
      .mockRejectedValueOnce(new Error('刷新中断'))
      .mockResolvedValue(snapshot());
    const { host, ports } = mountDraft({ refresh });
    await flush();
    for (const [name, value] of CREATE_FORM) fillField(host, name, value);
    await submitForm(host);
    expect(host.textContent).toContain('已创建报价 Q-2026-009');
    expect(host.textContent).toContain('无需重复提交');
    expect(host.querySelector('.detail-drawer')).toBeNull();
    element(host.querySelector('[data-testid="kt-quote-refresh"]')).click();
    await flush();
    expect(ports.submit).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain('无需重复提交');
  });
});

describe('U3-COM-3 报价控制台', () => {
  it('不显示未按整单范围冻结的旧矩阵成本决策', async () => {
    const base = snapshot();
    const ports = portsFor(['quote:create'], {
      initialSnapshot: {
        ...base,
        preferredCostDecisionId: 'old-matrix',
        costs: [
          ...base.costs,
          {
            ...base.costs[0],
            id: 'old-matrix',
            costBasis: 'UNKNOWN',
            canonicalInput: { context: { sourceType: 'SPECIFICATION_MATRIX' } },
          },
          { ...base.costs[0], id: 'unit-cost', costBasis: 'PER_M2' },
        ],
      },
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-create"]')).click();
    await flush();
    const select = element(host.querySelector('select[name="costDecisionId"]'));
    expect(select.querySelectorAll('option').map((option) => element(option).value)).toEqual([
      '',
      'cost-1',
    ]);
    expect(select.value).toBe('');
    expect(host.textContent).toContain('原先选中的成本决策已不在当前列表，请重新选择。');
    fillField(host, 'costDecisionId', 'cost-1');
    await flush();
    expect(host.textContent).not.toContain('原先选中的成本决策已不在当前列表，请重新选择。');
  });

  it('旧矩阵成本仅供回看，阻止批准和签发并提示重新核算', async () => {
    const ports = portsFor(['quote:issue', 'quote:approve', 'quote:update'], {
      initialSnapshot: {
        ...snapshot(),
        quotes: [quote({ status: 'APPROVED', costBasis: 'UNKNOWN' })],
      },
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-open"]')).click();
    await flush();
    expect(host.textContent).toContain('请重新核算后新建报价');
    expect(host.querySelector('[data-testid="kt-quote-issue"]')).toBeNull();
    expect(host.querySelector('[data-testid="kt-quote-approve"]')).toBeNull();
  });

  it('切换成本决策后重置并显示对应的冻结行和数量', async () => {
    const base = snapshot();
    const standardCost = (id: string, lines: Readonly<Record<string, string>>[]) => ({
      ...base.costs[0],
      id,
      costBasis: 'ORDER_TOTAL',
      canonicalInput: { context: { standardQuote: { basis: 'ORDER_TOTAL', lines } } },
    });
    const ports = portsFor(['quote:create'], {
      initialSnapshot: {
        ...base,
        preferredCostDecisionId: 'cost-1',
        costs: [
          standardCost('cost-1', [
            { description: '人造草坪系统', quantity: '100', unitCode: 'M2' },
            { description: '铺装施工服务', quantity: '100', unitCode: 'M2' },
          ]),
          standardCost('cost-2', [
            { description: '人造草坪系统', quantity: '50', unitCode: 'M2' },
            { description: '项目技术服务', quantity: '2', unitCode: 'EA' },
          ]),
        ],
      },
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-create"]')).click();
    await flush();
    fillField(host, 'quoteNumber', 'KEEP-123');
    fillField(host, 'turfPrice', '88');
    await flush();
    fillField(host, 'costDecisionId', 'cost-2');
    await flush();
    expect(element(host.querySelector('[name="quoteNumber"]')).value).toBe('KEEP-123');
    expect(element(host.querySelector('[name="turfQuantity"]')).value).toBe('50');
    expect(host.querySelector('[name="installationQuantity"]')).toBeNull();
    expect(element(host.querySelector('[name="serviceQuantity"]')).value).toBe('2');
    expect(element(host.querySelector('[name="turfPrice"]')).value).toBe('');
    expect(element(host.querySelector('[name="servicePrice"]')).value).toBe('');
  });

  it('冻结整单成本范围后按成本行数量生成报价并传递完整政策校验行', async () => {
    const base = snapshot();
    const ports = portsFor(['quote:create'], {
      initialSnapshot: {
        ...base,
        preferredCostDecisionId: 'cost-1',
        costs: [
          {
            ...base.costs[0],
            total: '4000',
            costBasis: 'ORDER_TOTAL',
            canonicalInput: {
              context: {
                standardQuote: {
                  basis: 'ORDER_TOTAL',
                  lines: [
                    { description: '人造草坪系统', quantity: '100', unitCode: 'M2' },
                    { description: '铺装施工服务', quantity: '100', unitCode: 'M2' },
                  ],
                },
              },
            },
          },
        ],
      },
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-create"]')).click();
    await flush();
    expect(element(host.querySelector('[name="turfQuantity"]')).value).toBe('100');
    expect(element(host.querySelector('[name="installationQuantity"]')).value).toBe('100');
    expect(host.querySelector('[name="serviceQuantity"]')).toBeNull();
    for (const [name, value] of [
      ['quoteNumber', 'Q-ORDER-001'],
      ['costDecisionId', 'cost-1'],
      ['policyVersionId', 'policy-1'],
      ['turfPrice', '70'],
      ['installationPrice', '4'],
      ['discountPercent', '0'],
      ['validUntil', '2027-12-31'],
    ] as const) {
      fillField(host, name, value);
      await flush();
    }
    element(host.querySelector('.detail-drawer button[type="submit"]')).click();
    await flush();
    await flush();
    expect(ports.submit).toHaveBeenNthCalledWith(
      1,
      '/api/v1/quotes/policy-evaluation',
      expect.objectContaining({
        lines: [
          { description: '人造草坪系统', quantity: '100', unitCode: 'M2', unitPrice: '70' },
          { description: '铺装施工服务', quantity: '100', unitCode: 'M2', unitPrice: '4' },
        ],
      }),
    );
    expect(ports.submit).toHaveBeenNthCalledWith(
      2,
      '/api/v1/quotes',
      expect.objectContaining({
        lines: [
          expect.objectContaining({ description: '人造草坪系统', quantity: '100', unitCode: 'M2' }),
          expect.objectContaining({ description: '铺装施工服务', quantity: '100', unitCode: 'M2' }),
        ],
      }),
    );
  });

  it('同金额成本按方案版次和核算时间辨识，实际重名才展示完整编号', async () => {
    const first = '01234567-0000-4000-8000-000000000001';
    const second = '01234567-0000-4000-8000-000000000002';
    const evaluatedAt = '2026-12-08T06:32:03Z';
    const costs = [first, second, 'other-version', 'other-time', 'partial'].map((id, i) => ({
      ...snapshot().costs[0],
      id,
      evaluatedAt: i === 3 ? '2026-12-09T06:36:00Z' : i === 4 ? 'invalid' : evaluatedAt,
      technicalSolutionRevisionId: i === 2 ? 'sol-2' : i === 4 ? 'sol-3' : 'sol-1',
    }));
    const ports = portsFor(['quote:create'], {
      initialSnapshot: {
        ...snapshot(),
        costs,
        solutions: [
          { id: 'sol-1', code: 'SOL-18', revision: 1, ctrVersionId: 'ctr-v1' },
          { id: 'sol-2', code: 'SOL-18', revision: 2, ctrVersionId: 'ctr-v1' },
          { id: 'sol-3', ctrVersionId: 'ctr-v1' },
        ],
      },
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-create"]')).click();
    await flush();
    const select = element(host.querySelector('select[name="costDecisionId"]'));
    const labels = select.querySelectorAll('option').map((option) => option.textContent);
    expect(labels[0]).toContain('请选择');
    expect(labels[1]).toContain('方案 SOL-18 · 第 1 版');
    expect(labels[1]).toContain('CNY 652050');
    expect(labels[1]).toContain(displayTime(evaluatedAt));
    expect(labels[1]).toContain(first);
    expect(labels[2]).toContain(second);
    expect(labels[3]).toContain('第 2 版');
    expect(labels[4]).toContain(displayTime('2026-12-09T06:36:00Z'));
    expect(labels[5]).toContain('partial');
    expect(labels[5]).not.toContain('Invalid');
    for (const [name, value] of CREATE_FORM)
      fillField(host, name, name === 'costDecisionId' ? second : value);
    await flush();
    expect(host.querySelector('.detail-drawer .field-hint')?.textContent).toBe(labels[2]);
    element(host.querySelector('.detail-drawer button[type="submit"]')).click();
    await flush();
    expect(ports.submit).toHaveBeenNthCalledWith(
      1,
      '/api/v1/quotes/policy-evaluation',
      expect.objectContaining({ costDecisionId: second }),
    );
    expect(ports.submit).toHaveBeenNthCalledWith(
      2,
      '/api/v1/quotes',
      expect.objectContaining({ costDecisionId: second, technicalSolutionRevisionId: 'sol-1' }),
    );
  });
  it('渲染页头与主列表（报价·版本/状态/总额/毛利/有效期）', () => {
    const host = mount(portsFor());
    expect(host.textContent).toContain('销售报价');
    expect(host.textContent).toContain('Q-2026-001 · 第 2 版');
    expect(host.textContent).toContain('已批准');
    expect(host.textContent).toContain('毛利');
    expect(host.querySelector('.data-table table')).not.toBeNull();
  });

  it('状态筛选与编号检索为客户端过滤', async () => {
    const host = mount(portsFor());
    element(host.querySelector('[data-testid="kt-quote-filter-issued"]')).click();
    await flush();
    expect(host.textContent).toContain('Q-2026-001 · 第 1 版');
    element(host.querySelector('[data-testid="kt-quote-filter-all"]')).click();
    await flush();
    const search = element(host.querySelector('[data-testid="kt-quote-search"]'));
    search.value = 'Q-2026-001';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    expect(host.textContent).toContain('第 1 版');
  });

  it('抽屉聚合报价详情（毛利/行项/引用钉/版本历史）', async () => {
    const host = mount(portsFor());
    element(host.querySelector('[data-testid="kt-quote-open"]')).click();
    await flush();
    const detail = element(host.querySelector('[data-testid="kt-quote-detail"]'));
    expect(detail.textContent).toContain('毛利');
    expect(detail.textContent).toContain('247791（24.77%）');
    expect(detail.textContent).toContain('人造草坪系统');
    expect(detail.textContent).toContain('技术需求 ctr-v1-a');
    // COM-UX：版本历史由水平版本时间线承载（时间线行为见 quote-console-timeline.test）。
    const history = element(host.querySelector('[data-testid="kt-quote-timeline"]'));
    expect(history.textContent).toContain('第 1 版');
    expect(history.textContent).toContain('第 2 版');
  });

  it('新建流：政策预校验后 POST /api/v1/quotes（载荷与 vanilla 同构）', async () => {
    const ports = portsFor(['quote:create']);
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-create"]')).click();
    await flush();
    for (const [name, value] of CREATE_FORM) fillField(host, name, value);
    await flush();
    element(
      element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
    ).click();
    await flush();
    expect(ports.submit).toHaveBeenCalledTimes(2);
    expect(ports.submit).toHaveBeenNthCalledWith(1, '/api/v1/quotes/policy-evaluation', {
      policyVersionId: 'policy-1',
      costDecisionId: 'cost-1',
      discount: '0',
      lines: [
        { description: '人造草坪系统', quantity: '8050', unitCode: 'M2', unitPrice: '108' },
        { description: '铺装施工服务', quantity: '8050', unitCode: 'M2', unitPrice: '28' },
        { description: '项目技术服务', quantity: '1', unitCode: 'EA', unitPrice: '60000' },
      ],
    });
    expect(ports.submit).toHaveBeenNthCalledWith(
      2,
      '/api/v1/quotes',
      expect.objectContaining({
        quoteNumber: 'Q-2026-009',
        opportunityId: 'op-1',
        ctrVersionId: 'ctr-v1',
        technicalSolutionRevisionId: 'solution-1',
        policyEvaluationId: 'evaluation-1',
        subtotal: '1154800',
        lines: expect.any(Array) as unknown[],
      }),
    );
    expect(ports.clearPreferredCostDecisionId).toHaveBeenCalledTimes(1);
  });

  it('同额成本按方案版次区分，并提交所选记录的完整 ID', async () => {
    const data = snapshot();
    const secondId = 'aaaaaaaa-2222-4222-8222-222222222222';
    const costs = [
      {
        ...data.costs[0],
        id: 'aaaaaaaa-1111-4111-8111-111111111111',
        technicalSolutionRevisionId: 'solution-rev-1',
        evaluatedAt: '2026-12-08T01:00:00.000Z',
      },
      {
        ...data.costs[0],
        id: secondId,
        technicalSolutionRevisionId: 'solution-rev-2',
        evaluatedAt: '2026-12-08T01:00:00.000Z',
      },
    ];
    const ports = portsFor(['quote:create'], {
      initialSnapshot: {
        ...data,
        costs,
        solutions: [
          { id: 'solution-rev-1', code: 'SOL-A', revision: 1, ctrVersionId: 'ctr-v1' },
          { id: 'solution-rev-2', code: 'SOL-A', revision: 2, ctrVersionId: 'ctr-v1' },
        ],
      },
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-create"]')).click();
    await flush();
    const options = element(host.querySelector('select[name="costDecisionId"]')).querySelectorAll(
      'option',
    );
    expect(options.map((option) => option.textContent)).toEqual([
      '请选择成本决策',
      expect.stringContaining('方案 SOL-A · 第 1 版｜CNY 652050｜核算于 '),
      expect.stringContaining('方案 SOL-A · 第 2 版｜CNY 652050｜核算于 '),
    ]);
    fillField(host, 'costDecisionId', secondId);
    for (const [name, value] of CREATE_FORM)
      if (name !== 'costDecisionId') fillField(host, name, value);
    await flush();
    element(
      element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
    ).click();
    await flush();
    expect(ports.submit).toHaveBeenNthCalledWith(
      1,
      '/api/v1/quotes/policy-evaluation',
      expect.objectContaining({ costDecisionId: secondId }),
    );
    expect(ports.submit).toHaveBeenNthCalledWith(
      2,
      '/api/v1/quotes',
      expect.objectContaining({
        costDecisionId: secondId,
        technicalSolutionRevisionId: 'solution-rev-2',
      }),
    );
  });

  it('首选成本脱离快照时显示空选项并提示重新选择', async () => {
    const host = mount(
      portsFor(['quote:create'], {
        initialSnapshot: { ...snapshot(), preferredCostDecisionId: 'stale-cost-id' },
      }),
    );
    element(host.querySelector('[data-testid="kt-quote-create"]')).click();
    await flush();
    const select = element(host.querySelector('select[name="costDecisionId"]'));
    expect(select.value).toBe('');
    expect(host.textContent).toContain('原先选中的成本决策已不在当前列表，请重新选择。');
  });

  it.each(['solution', 'demand'] as const)(
    '关联资料缺失时停止政策评估和报价写入（%s）',
    async (missing) => {
      const data = snapshot();
      const ports = portsFor(['quote:create'], {
        initialSnapshot: {
          ...data,
          solutions: missing === 'solution' ? [] : data.solutions,
          ctrs: missing === 'demand' ? [] : data.ctrs,
        },
      });
      const host = mount(ports);
      element(host.querySelector('[data-testid="kt-quote-create"]')).click();
      await flush();
      for (const [name, value] of CREATE_FORM) fillField(host, name, value);
      await flush();
      element(host.querySelector('.detail-drawer button[type="submit"]')).click();
      await flush();
      expect(ports.submit).not.toHaveBeenCalled();
      expect(host.textContent).toContain('当前报价资料缺少');
    },
  );

  it('完整标签相同时以完整成本 ID 消歧', async () => {
    const data = snapshot();
    const firstId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const secondId = 'aaaaaaaa-2222-4222-8222-222222222222';
    const host = mount(
      portsFor(['quote:create'], {
        initialSnapshot: {
          ...data,
          costs: [
            {
              ...data.costs[0],
              id: firstId,
              technicalSolutionRevisionId: 'solution-1',
              evaluatedAt: '2026-12-08T01:00:00Z',
            },
            {
              ...data.costs[0],
              id: secondId,
              technicalSolutionRevisionId: 'solution-1',
              evaluatedAt: '2026-12-08T01:00:00Z',
            },
          ],
          solutions: [{ id: 'solution-1', code: 'SOL-A', revision: 1, ctrVersionId: 'ctr-v1' }],
        },
      }),
    );
    element(host.querySelector('[data-testid="kt-quote-create"]')).click();
    await flush();
    const options = element(host.querySelector('select[name="costDecisionId"]')).querySelectorAll(
      'option',
    );
    expect(options.map((option) => option.textContent)).toEqual([
      '请选择成本决策',
      expect.stringContaining(firstId),
      expect.stringContaining(secondId),
    ]);
  });

  it('报价编制只读取当前商机的已批准技术需求最小投影，不依赖 CTR 台账', async () => {
    const current = snapshot();
    const loadQuotePreparationCtrs = vi
      .fn()
      .mockResolvedValue([{ id: 'ctr-v1', opportunityId: 'op-1', version: 1, status: 'APPROVED' }]);
    const ports = portsFor(['quote:create'], {
      initialSnapshot: { ...current, ctrs: [] },
      loadQuotePreparationCtrs,
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-create"]')).click();
    await flush();
    for (const [name, value] of CREATE_FORM) fillField(host, name, value);
    await flush();
    element(
      element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
    ).click();
    await flush();
    expect(loadQuotePreparationCtrs).toHaveBeenCalledExactlyOnceWith('op-1');
    expect(ports.submit).toHaveBeenCalledWith(
      '/api/v1/quotes',
      expect.objectContaining({ ctrVersionId: 'ctr-v1', opportunityId: 'op-1' }),
    );
  });

  it('使用与服务端相同的六位截断计算折扣和行额', async () => {
    const current = snapshot();
    const ports = portsFor(['quote:create'], {
      initialSnapshot: {
        ...current,
        costs: current.costs.map((cost) => ({ ...cost, total: '0' })),
      },
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-create"]')).click();
    await flush();
    for (const [name, value] of CREATE_FORM) fillField(host, name, value);
    fillField(host, 'turfQuantity', '0.333333');
    fillField(host, 'turfPrice', '0.333333');
    fillField(host, 'installationQuantity', '0');
    fillField(host, 'installationPrice', '0');
    fillField(host, 'serviceQuantity', '0');
    fillField(host, 'servicePrice', '0');
    fillField(host, 'discountPercent', '10');
    await flush();
    element(
      element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
    ).click();
    await flush();
    expect(ports.submit).toHaveBeenLastCalledWith(
      '/api/v1/quotes',
      expect.objectContaining({
        subtotal: '0.11111',
        discount: '0.011111',
        total: '0.099999',
        lines: [
          expect.objectContaining({
            quantity: '0.333333',
            unitPrice: '0.333333',
            total: '0.11111',
          }),
          expect.objectContaining({ total: '0' }),
          expect.objectContaining({ total: '0' }),
        ],
      }),
    );
  });

  it('政策未通过时错误就地呈现且不创建报价', async () => {
    const base = snapshot();
    const ports = portsFor(['quote:create'], {
      initialSnapshot: { ...base, costs: [...base.costs, { ...base.costs[0], id: 'cost-2' }] },
      submit: vi.fn().mockResolvedValueOnce({
        id: 'evaluation-1',
        passed: false,
        reasons: ['毛利率低于 20% 红线'],
      }),
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-create"]')).click();
    await flush();
    for (const [name, value] of CREATE_FORM) fillField(host, name, value);
    await flush();
    element(
      element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
    ).click();
    await flush();
    expect(host.textContent).toContain('销售政策未通过：毛利率低于 20% 红线');
    expect(ports.submit).toHaveBeenCalledTimes(1);
    fillField(host, 'costDecisionId', 'cost-2');
    await flush();
    expect(host.textContent).not.toContain('销售政策未通过：毛利率低于 20% 红线');
    expect(ports.submit).toHaveBeenCalledTimes(1);
  });

  it('批准流：DRAFT + quote:approve → command(approve)，reason 进入证据链', async () => {
    const ports = portsFor(['quote:approve'], {
      initialSnapshot: {
        ...snapshot(),
        quotes: [quote({ status: 'DRAFT' })],
      },
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-quote-approve"]')).click();
    await flush();
    fillField(host, 'reason', '报价口径已复核');
    await flush();
    element(
      element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
    ).click();
    await flush();
    expect(ports.command).toHaveBeenCalledExactlyOnceWith('quote-r2', 'approve', {
      decision: 'APPROVED',
      reason: '报价口径已复核',
    });
  });

  it('签发流：APPROVED + quote:issue → command(issue)', async () => {
    const ports = portsFor(['quote:issue']);
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-open"]')).click();
    await flush();
    const trigger = element(host.querySelector('[data-testid="kt-quote-issue"]'));
    trigger.click();
    await flush();
    expect(ports.command).not.toHaveBeenCalled();
    element(host.querySelector('[role="alertdialog"] button.secondary')).click();
    await flush();
    expect(ports.command).not.toHaveBeenCalled();
    trigger.click();
    await flush();
    element(host.querySelector('[role="alertdialog"] button.primary')).click();
    await flush();
    expect(ports.command).toHaveBeenCalledExactlyOnceWith('quote-r2', 'issue', undefined);
  });

  it('签发后加载选中版本的客户安全打印投影', async () => {
    const popup = {
      opener: null as Window | null,
      document: { body: { textContent: '' } },
    } as unknown as Window;
    const open = vi.fn().mockReturnValue(popup);
    vi.stubGlobal('open', open);
    const ports = portsFor([], {
      initialSnapshot: { ...snapshot(), quotes: [quote({ status: 'ISSUED' })] },
      printIssuedQuote: vi.fn().mockResolvedValue(undefined),
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-quote-print"]')).click();
    await flush();
    expect(ports.printIssuedQuote).toHaveBeenCalledTimes(1);
    expect(ports.printIssuedQuote).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'quote-r2' }),
      popup,
    );
    expect(popup.document.body.textContent).toBe('正在加载签发版本…');
    vi.unstubAllGlobals();
  });

  it('延期修订无损回填六位折扣并保留原金额', async () => {
    const ports = portsFor(['quote:update'], {
      initialSnapshot: {
        ...snapshot(),
        quotes: [
          quote({
            status: 'ISSUED',
            subtotal: '134585.184',
            discount: '3162.751824',
            total: '131422.432176',
            costTotal: '70246',
            lines: [
              {
                description: '人造草坪系统',
                quantity: '1500',
                unit_code: 'M2',
                unit_price: '72.123456',
              },
              { description: '铺装施工服务', quantity: '1200', unit_code: 'M2', unit_price: '20' },
              { description: '项目技术服务', quantity: '2', unit_code: 'EA', unit_price: '1200' },
            ],
          }),
        ],
      },
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-quote-revise"]')).click();
    await flush();
    expect(element(host.querySelector('input[name="discountPercent"]')).value).toBe('2.35');
    fillField(host, 'validUntil', '2027-01-31');
    await flush();
    element(
      element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
    ).click();
    await flush();
    expect(ports.submit).toHaveBeenNthCalledWith(
      2,
      '/api/v1/quotes/quote-1',
      expect.objectContaining({
        subtotal: '134585.184',
        discount: '3162.751824',
        total: '131422.432176',
      }),
      'PUT',
    );
  });

  it('场地报价修订按四位折扣精度回填，避免服务端拒绝', async () => {
    const ports = portsFor(['quote:update'], {
      fieldQuotePilot: true,
      initialSnapshot: {
        ...snapshot(),
        quotes: [
          quote({
            status: 'ISSUED',
            fieldProject: true,
            subtotal: '1.234567',
            discount: '0.029012',
          }),
        ],
      },
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-quote-revise"]')).click();
    await flush();
    expect(element(host.querySelector('input[name="discountPercent"]')).value).toBe('2.35');
  });

  it('不可无损还原的旧版要求明确输入折扣', async () => {
    const ports = portsFor(['quote:update'], {
      initialSnapshot: {
        ...snapshot(),
        quotes: [quote({ status: 'ISSUED', subtotal: '1000000', discount: '0.000001' })],
      },
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-quote-revise"]')).click();
    await flush();
    expect(element(host.querySelector('input[name="discountPercent"]')).value).toBe('');
    expect(host.textContent).toContain('请明确填写折扣');
  });

  it('修订流：ISSUED + quote:update → PUT /api/v1/quotes/:quoteId', async () => {
    const ports = portsFor(['quote:update'], {
      initialSnapshot: { ...snapshot(), quotes: [quote({ status: 'ISSUED' })] },
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-quote-revise"]')).click();
    await flush();
    fillField(host, 'discountPercent', '10');
    fillField(host, 'validUntil', '2027-01-31');
    await flush();
    element(
      element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
    ).click();
    await flush();
    expect(ports.submit).toHaveBeenNthCalledWith(
      2,
      '/api/v1/quotes/quote-1',
      expect.objectContaining({ policyEvaluationId: 'evaluation-1', total: '782460' }),
      'PUT',
    );
  });

  it('无权限时行级操作不出现（权限门保持）', async () => {
    const host = mount(portsFor());
    element(host.querySelector('[data-testid="kt-quote-open"]')).click();
    await flush();
    expect(host.querySelector('[data-testid="kt-quote-revise"]')).toBeNull();
    expect(host.querySelector('[data-testid="kt-quote-approve"]')).toBeNull();
    expect(host.querySelector('[data-testid="kt-quote-issue"]')).toBeNull();
    expect(host.querySelector('[data-testid="kt-quote-print"]')).toBeNull();
  });
});
// 回归（TD-WF-004 的调用侧，WF-B 接入时发现）：批准 / 签发两个表单此前把 runCommand 的 Promise
// 用 void 丢掉，FormSection 拿不到它——提交期间既不置灰也不拦重入，双击会发出两次不可逆的命令。
describe('报价行内表单与防重复提交（FormSection 要拿到 onSubmit 的 Promise）', () => {
  const submitButtonOf = (host: TestElement): TestElement =>
    element(element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'));

  it.each([
    ['quote:approve', 'kt-quote-approve', 'DRAFT', 'approve'],
    ['quote:issue', 'kt-quote-issue', 'APPROVED', 'issue'],
  ] as const)(
    '「%s」：请求未返回前再次点击提交，只发出一次 command；失败后可重试',
    async (permission, openTestid, status, action) => {
      // 每次调用都挂起，由测试决定是失败还是成功。
      let fail: (reason: Error) => void = () => undefined;
      const command = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            fail = reject;
          }),
      );
      const ports = portsFor([permission], {
        command,
        initialSnapshot: { ...snapshot(), quotes: [quote({ status })] },
      });
      const host = mount(ports);
      element(host.querySelector('[data-testid="kt-quote-open"]')).click();
      await flush();
      element(host.querySelector(`[data-testid="${openTestid}"]`)).click();
      await flush();
      if (action === 'approve') {
        fillField(host, 'reason', '报价口径已复核');
        await flush();
      }
      const submit =
        action === 'issue'
          ? element(host.querySelector('[role="alertdialog"] button.primary'))
          : submitButtonOf(host);
      // 双击：两次点击之间不让出事件循环（重渲染尚未发生，disabled 还没来得及生效）。
      submit.click();
      submit.click();
      await flush();
      expect(command).toHaveBeenCalledTimes(1);
      const retry =
        action === 'issue' ? element(host.querySelector('[data-testid="kt-quote-issue"]')) : submit;
      expect(retry.disabled).toBe(true);
      fail(new Error('网络错误'));
      await flush();
      await flush();
      expect(retry.disabled).toBe(false);
      if (action === 'issue') {
        expect(host.querySelector('[data-testid="kt-quote-submit-error"]')?.textContent).toBe(
          '网络错误',
        );
      }
      retry.click();
      if (action === 'issue') {
        await flush();
        element(host.querySelector('[role="alertdialog"] button.primary')).click();
      }
      await flush();
      expect(command).toHaveBeenCalledTimes(2);
    },
  );

  // TD-WF-014④（写流程冒烟 WS-P3-04）：点「创建报价修订」后这个按钮被行内表单替换，键盘焦点原先掉到
  // 页面主体，Esc 到不了抽屉。现在焦点进入表单，Esc 照旧关闭抽屉。
  it('打开行内表单后焦点进入表单首个字段，Esc 仍能关闭抽屉', async () => {
    const host = mount(portsFor(['quote:update']));
    element(host.querySelectorAll('[data-testid="kt-quote-open"]')[1] ?? null).click();
    await flush();
    const closeButton = element(host.querySelector('.detail-drawer .drawer-close'));
    await eventually(() => active() === closeButton, 'the drawer initial focus');
    const revise = element(host.querySelector('[data-testid="kt-quote-revise"]'));
    revise.focus();
    revise.click();
    await flush();
    const field = element(host.querySelector('.detail-drawer form.form-section input'));
    expect(host.querySelector('[data-testid="kt-quote-revise"]')).toBeNull();
    expect(active()).toBe(field);
    field.dispatchEvent(new TestEvent('keydown', { key: 'Escape' }));
    await flush();
    expect(host.querySelector('.detail-drawer')).toBeNull();
  });
});

// TD-WF-008（写流程冒烟 WS-P2-05）：批准、签发后列表刷新了，开着的抽屉顶部却还是旧状态，
// 「批准报价」按钮也还在。
describe('U3-COM-3 报价控制台：详情抽屉随写操作刷新', () => {
  const submitInline = async (host: TestElement): Promise<void> => {
    element(
      element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
    ).click();
    await flush();
    await flush();
  };
  const drawerBadge = (host: TestElement): string =>
    element(host.querySelector('.detail-drawer .status-badge')).textContent.trim();

  it('批准、签发后抽屉还开着，徽章与按钮随状态变化', async () => {
    const ports = portsFor(['quote:approve', 'quote:issue'], {
      initialSnapshot: { ...snapshot(), quotes: [quote({ status: 'DRAFT' })] },
      refresh: vi
        .fn()
        .mockResolvedValueOnce({ ...snapshot(), quotes: [quote({ status: 'APPROVED' })] })
        .mockResolvedValue({ ...snapshot(), quotes: [quote({ status: 'ISSUED' })] }),
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-open"]')).click();
    await flush();
    expect(drawerBadge(host)).toBe('草稿');
    expect(host.querySelector('[data-testid="kt-quote-approve"]')).not.toBeNull();

    element(host.querySelector('[data-testid="kt-quote-approve"]')).click();
    await flush();
    fillField(host, 'reason', '报价口径已复核');
    await flush();
    await submitInline(host);
    expect(ports.command).toHaveBeenLastCalledWith('quote-r2', 'approve', {
      decision: 'APPROVED',
      reason: '报价口径已复核',
    });
    expect(host.querySelector('.detail-drawer')).not.toBeNull();
    expect(drawerBadge(host)).toBe('已批准');
    expect(host.querySelector('[data-testid="kt-quote-approve"]')).toBeNull();
    expect(host.querySelector('[data-testid="kt-quote-issue"]')).not.toBeNull();

    element(host.querySelector('[data-testid="kt-quote-issue"]')).click();
    await flush();
    element(host.querySelector('[role="alertdialog"] button.primary')).click();
    await flush();
    await flush();
    expect(ports.command).toHaveBeenLastCalledWith('quote-r2', 'issue', undefined);
    expect(host.querySelector('.detail-drawer')).not.toBeNull();
    expect(drawerBadge(host)).toBe('已签发');
    expect(host.querySelector('[data-testid="kt-quote-issue"]')).toBeNull();
  });

  it('刷新后这条报价已不在列表里：抽屉关闭', async () => {
    const ports = portsFor(['quote:approve'], {
      initialSnapshot: { ...snapshot(), quotes: [quote({ status: 'DRAFT' })] },
      refresh: vi.fn().mockResolvedValue({ ...snapshot(), quotes: [] }),
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-quote-refresh"]')).click();
    await flush();
    await flush();
    expect(host.querySelector('.detail-drawer')).toBeNull();
  });
});

describe('U3-COM-3 报价控制台：写成功后的提示（TD-WF-014①）', () => {
  it('批准成功：提示在开着的详情抽屉底部', async () => {
    const ports = portsFor(['quote:approve'], {
      initialSnapshot: { ...snapshot(), quotes: [quote({ status: 'DRAFT' })] },
      refresh: vi
        .fn()
        .mockResolvedValue({ ...snapshot(), quotes: [quote({ status: 'APPROVED' })] }),
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-quote-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-quote-approve"]')).click();
    await flush();
    fillField(host, 'reason', '报价口径已复核');
    await flush();
    element(
      element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
    ).click();
    await flush();
    await flush();
    expect(noticeOf(host)).toEqual({ text: '已批准报价 Q-2026-001', inDrawer: true });
  });
});
