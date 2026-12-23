// U3-COM-4 成本矩阵控制台白盒行为测试（Preact 分域重写后的行为面；
// 测试 DOM=零依赖 double（test/fixtures/preact-dom.ts，与前三域控制台同源）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import type { ComponentType } from 'preact';
import {
  installGlobalTestDom,
  type TestElement,
  expectTestElement,
} from '../../../test/fixtures/preact-dom';
import { noticeOf } from '../../../test/fixtures/console-notice';
import { CostMatrixConsolePage } from './cost-matrix-console';
import type { CostMatrixConsolePorts, CostMatrixRow } from './cost-matrix-ports';

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

const element = (node: unknown): TestElement => {
  if (node === null || node === undefined || (node as { nodeType?: number }).nodeType !== 1)
    throw new Error(`expected element, got ${String(node)}`);
  return expectTestElement(node);
};

const matrixRow: CostMatrixRow = {
  id: 'matrix-1',
  code: 'KT-50-3/8',
  name: '50mm 单丝加密型',
  attention: 'READY_FOR_QUOTE',
  updatedAt: '2026-11-20T00:00:00.000Z',
  isSystemPreset: false,
  factors: [{ id: 'factor-1', factorCode: 'YARN-PE', factorName: 'PE 草丝' }],
};

const fullMatrix = {
  ...matrixRow,
  currency: 'CNY',
  defaultTaxRate: '0.13',
  technicalSolutionRevisionId: 'solution-1',
  calculations: [
    { id: 'calc-1', modelVersionId: 'model-v1', total: '20', calculatedAt: '2026-11-20T01:00:00Z' },
  ],
};

const portsFor = (
  extraPermissions: readonly string[] = [],
  overrides: Partial<CostMatrixConsolePorts> = {},
): CostMatrixConsolePorts => ({
  permissions: new Set(['cost-matrix:read', ...extraPermissions]),
  initialQuery: {
    page: 1,
    pageSize: 20,
    query: '',
    productFamily: '',
    attention: 'ALL',
    sort: 'ATTENTION',
  },
  initialPage: { items: [matrixRow], total: 1, page: 1, pageSize: 20 },
  itemVersions: [{ value: 'item-v1', label: '物料 · 草丝 · 第 1 版' }],
  costModelVersions: [{ value: 'model-v1', label: '标准成本 · 第 1 版 · CNY' }],
  approvedSolutions: [{ value: 'solution-1', label: '已定稿方案 · 第 1 版' }],
  roleGuidance: () => '成本测算指引',
  textValue: (value, fallback = '') =>
    typeof value === 'string' || typeof value === 'number' ? String(value) : fallback,
  recordValue: (value) =>
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {},
  decimalValue: (value) => String(value),
  querySummaries: vi
    .fn()
    .mockResolvedValue({ items: [matrixRow], total: 1, page: 1, pageSize: 20 }),
  loadMatrix: vi.fn().mockResolvedValue(fullMatrix),
  submit: vi.fn().mockResolvedValue({}),
  navigateToQuotes: vi.fn(),
  refresh: vi.fn().mockResolvedValue({ items: [matrixRow], total: 1, page: 1, pageSize: 20 }),
  ...overrides,
});

const mount = (ports: CostMatrixConsolePorts): TestElement => {
  const host = installGlobalTestDom().document.createElement('div');
  render(h(CostMatrixConsolePage(ports) as ComponentType, {}), host);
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

// Preact 的 useEffect 在本测试环境里要等约 35 毫秒之后才执行，而测试 DOM 的 focus() 记到「最近安装的文档」
// 上：上一个用例遗留的 effect 会改写下一个用例的焦点。每个用例结束时把这个窗口等过去（同 ctr-view-behavior）。
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise((resolve) => setTimeout(resolve, 60));
});

describe('U3-COM-4 成本矩阵控制台', () => {
  it('渲染台账页头/度量/主列表（含角色指引）', () => {
    const host = mount(portsFor());
    expect(host.textContent).toContain('规格成本模型台账');
    expect(host.textContent).toContain('成本测算指引');
    expect(host.textContent).toContain('KT-50-3/8 · 50mm 单丝加密型');
    expect(host.textContent).toContain('可报价');
    expect(host.querySelector('.data-table table')).not.toBeNull();
  });

  it('摘要查询透传分页/筛选参数并翻页', async () => {
    const ports = portsFor([], {
      initialPage: { items: [matrixRow], total: 25, page: 1, pageSize: 20 },
      querySummaries: vi
        .fn()
        .mockResolvedValue({ items: [matrixRow], total: 25, page: 2, pageSize: 20 }),
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-matrix-next"]')).click();
    await flush();
    expect(ports.querySummaries).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ page: 2 }),
    );
  });

  it('详情抽屉打开时经 api.get 加载完整矩阵（因子/核算历史）', async () => {
    const ports = portsFor();
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-matrix-open"]')).click();
    await flush();
    expect(ports.loadMatrix).toHaveBeenCalledWith('matrix-1');
    const detail = element(host.querySelector('[data-testid="kt-matrix-detail"]'));
    expect(detail.textContent).toContain('YARN-PE');
    expect(detail.textContent).toContain('含税成本');
    expect(detail.textContent).toContain('核算历史');
  });

  it('创建矩阵走 POST /api/v1/cost-matrices（bridge 轨）', async () => {
    const ports = portsFor(['cost-matrix:manage']);
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-matrix-create"]')).click();
    await flush();
    fillField(host, 'code', 'KT-60');
    fillField(host, 'name', '60mm 景观');
    fillField(host, 'currency', 'CNY');
    fillField(host, 'defaultTaxRate', '0.13');
    await flush();
    element(
      element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
    ).click();
    await flush();
    expect(ports.submit).toHaveBeenCalledExactlyOnceWith(
      '/api/v1/cost-matrices',
      expect.objectContaining({ code: 'KT-60', name: '60mm 景观', currency: 'CNY' }),
    );
  });

  it('添加因子走 legacy POST /factors（旧轨语义保持）', async () => {
    const ports = portsFor(['cost-matrix:manage']);
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-matrix-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-matrix-add-factor"]')).click();
    await flush();
    for (const [name, value] of [
      ['factorCode', 'BACKING'],
      ['factorName', '底布'],
      ['category', 'DIRECT_MATERIAL'],
      ['sourceType', 'MANUAL'],
      ['quantity', '1'],
      ['unitCode', 'M2'],
      ['manualUnitPriceTaxInclusive', '10'],
      ['taxRate', '0.13'],
      ['priceSourceName', '基准'],
    ] as const)
      fillField(host, name, value);
    await flush();
    element(
      element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
    ).click();
    await flush();
    expect(ports.submit).toHaveBeenCalledExactlyOnceWith(
      '/api/v1/cost-matrices/matrix-1/factors',
      expect.objectContaining({
        factorCode: 'BACKING',
        factorName: '底布',
        sortOrder: 0,
        adjustable: true,
      }),
    );
  });

  it('重算走 legacy calculate 端点并刷新详情；失败就地呈现', async () => {
    const ports = portsFor(['cost-matrix:calculate']);
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-matrix-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-matrix-calculate"]')).click();
    await flush();
    expect(ports.submit).toHaveBeenCalledExactlyOnceWith(
      '/api/v1/cost-matrices/matrix-1/calculate',
      { pricingMode: 'TAX_INCLUSIVE' },
    );
    const failing = portsFor(['cost-matrix:calculate'], {
      submit: vi.fn().mockRejectedValue(new Error('价格来源暂不可用')),
    });
    const failingHost = mount(failing);
    element(failingHost.querySelector('[data-testid="kt-matrix-open"]')).click();
    await flush();
    element(failingHost.querySelector('[data-testid="kt-matrix-calculate-exclusive"]')).click();
    await flush();
    expect(
      element(failingHost.querySelector('[data-testid="kt-matrix-submit-error"]')).textContent,
    ).toBe('价格来源暂不可用');
  });

  it('系统预置矩阵不提供因子操作（治理门保持）', async () => {
    const ports = portsFor(['cost-matrix:manage'], {
      initialPage: {
        items: [{ ...matrixRow, isSystemPreset: true }],
        total: 1,
        page: 1,
        pageSize: 20,
      },
      loadMatrix: vi.fn().mockResolvedValue({ ...fullMatrix, isSystemPreset: true }),
    });
    const host = mount(ports);
    element(host.querySelector('[data-testid="kt-matrix-open"]')).click();
    await flush();
    expect(host.querySelector('[data-testid="kt-matrix-add-factor"]')).toBeNull();
    expect(host.querySelector('[data-testid="kt-matrix-factor-list"]')).toBeNull();
  });

  // WFD-2（本批盘点发现）：抽屉里的详情与页面上的列表各自读取。添加 / 更新因子、重算之后此前只重读了
  // 抽屉里的详情，列表（状态、因子数、「本页待重新核算」计数）仍是写入之前的。
  describe('写操作之后列表跟着重查（WFD-2）', () => {
    const pending: CostMatrixRow = {
      ...matrixRow,
      attention: 'NEEDS_CALCULATION',
      needsRecalculation: true,
    };
    const recalculated: CostMatrixRow = {
      ...matrixRow,
      attention: 'READY_FOR_QUOTE',
      needsRecalculation: false,
      factors: [
        { id: 'factor-1', factorCode: 'YARN-PE', factorName: 'PE 草丝' },
        { id: 'factor-2', factorCode: 'BACKING', factorName: '底布' },
      ],
    };
    const portsForPending = (permissions: readonly string[]) =>
      portsFor(permissions, {
        initialPage: { items: [pending], total: 1, page: 1, pageSize: 20 },
        querySummaries: vi
          .fn()
          .mockResolvedValue({ items: [recalculated], total: 1, page: 1, pageSize: 20 }),
      });
    // editing=true 对应「更新因子」表单（没有「因子编号」字段）。
    const fillFactor = async (host: TestElement, { editing = false } = {}): Promise<void> => {
      for (const [name, value] of [
        ['factorCode', 'BACKING'],
        ['factorName', '底布'],
        ['category', 'DIRECT_MATERIAL'],
        ['sourceType', 'MANUAL'],
        ['quantity', '1'],
        ['unitCode', 'M2'],
        ['manualUnitPriceTaxInclusive', '10'],
        ['taxRate', '0.13'],
        ['priceSourceName', '基准'],
      ] as const) {
        if (editing && name === 'factorCode') continue;
        fillField(host, name, value);
      }
      await flush();
    };

    it('重算之后按当前查询条件重查列表：「本页待重新核算」从 1 变 0，那一行的状态变为「可报价」', async () => {
      const ports = portsForPending(['cost-matrix:calculate']);
      const host = mount(ports);
      expect(
        element(host.querySelector('[data-testid="kt-matrix-summary"]')).textContent,
      ).toContain('1');
      element(host.querySelector('[data-testid="kt-matrix-open"]')).click();
      await flush();
      element(host.querySelector('[data-testid="kt-matrix-calculate"]')).click();
      await flush();
      await flush();
      expect(ports.querySummaries).toHaveBeenCalledExactlyOnceWith(ports.initialQuery);
      expect(
        element(host.querySelector('[data-testid="kt-matrix-summary"]')).textContent,
      ).toContain('0');
      expect(host.querySelector('.data-table')?.textContent).toContain('可报价');
      // 抽屉仍然开着。
      expect(host.querySelector('[data-testid="kt-matrix-detail"]')).not.toBeNull();
    });

    it('添加因子之后列表里那一行的因子数变为 2', async () => {
      const ports = portsForPending(['cost-matrix:manage']);
      const host = mount(ports);
      element(host.querySelector('[data-testid="kt-matrix-open"]')).click();
      await flush();
      element(host.querySelector('[data-testid="kt-matrix-add-factor"]')).click();
      await flush();
      await fillFactor(host);
      element(
        element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
      ).click();
      await flush();
      await flush();
      expect(ports.querySummaries).toHaveBeenCalledExactlyOnceWith(ports.initialQuery);
      const row = element(host.querySelector('.data-table tbody tr'));
      expect(row.textContent).toContain('2');
    });

    it('更新因子之后同样重查列表', async () => {
      const ports = portsForPending(['cost-matrix:manage']);
      const host = mount(ports);
      element(host.querySelector('[data-testid="kt-matrix-open"]')).click();
      await flush();
      element(host.querySelector('[data-testid="kt-matrix-edit-factor"]')).click();
      await flush();
      await fillFactor(host, { editing: true });
      element(
        element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
      ).click();
      await flush();
      await flush();
      expect(ports.submit).toHaveBeenCalledTimes(1);
      expect(ports.querySummaries).toHaveBeenCalledExactlyOnceWith(ports.initialQuery);
    });
  });

  // WFD 补齐（TD-WF-014① 在本控制台的缺口）：六个写动作各有一条成功状态行。
  describe('写成功后的状态行（WFD）', () => {
    const openDetail = async (ports: CostMatrixConsolePorts): Promise<TestElement> => {
      const host = mount(ports);
      element(host.querySelector('[data-testid="kt-matrix-open"]')).click();
      await flush();
      return host;
    };

    it('新建规格成本模型：状态行在页头下方', async () => {
      const ports = portsFor(['cost-matrix:manage']);
      const host = mount(ports);
      element(host.querySelector('[data-testid="kt-matrix-create"]')).click();
      await flush();
      fillField(host, 'code', 'KT-60');
      fillField(host, 'name', '60mm 景观');
      fillField(host, 'currency', 'CNY');
      fillField(host, 'defaultTaxRate', '0.13');
      await flush();
      element(
        element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
      ).click();
      await flush();
      await flush();
      expect(noticeOf(host)).toEqual({ text: '已创建规格成本模型 KT-60', inDrawer: false });
    });

    it.each([
      ['kt-matrix-calculate', '已重新核算（含税成本）'],
      ['kt-matrix-calculate-exclusive', '已重新核算（未税成本）'],
    ] as const)('重算（%s）：状态行在抽屉底部', async (testId, text) => {
      const ports = portsFor(['cost-matrix:calculate']);
      const host = await openDetail(ports);
      expect(noticeOf(host).text).toBe('');
      element(host.querySelector(`[data-testid="${testId}"]`)).click();
      await flush();
      await flush();
      expect(noticeOf(host)).toEqual({ text, inDrawer: true });
      // 打开下一个动作（因子表单）时清空。
      expect(host.querySelector('[data-testid="kt-matrix-add-factor"]')).toBeNull();
    });

    it('重算过程中不能重复重算、切换计税方式或提交旧核算的报价决策', async () => {
      let finish!: () => void;
      const pending = new Promise<null>((resolve) => {
        finish = () => {
          resolve(null);
        };
      });
      const ports = portsFor(['cost-matrix:calculate', 'cost:evaluate'], {
        submit: vi.fn(() => pending),
      });
      const host = await openDetail(ports);
      const action = (id: string) => element(host.querySelector(`[data-testid="kt-matrix-${id}"]`));
      const buttons = ['calculate', 'calculate-exclusive', 'quote-decision'];
      action('calculate').click();
      action('calculate-exclusive').click();
      await flush();
      expect(ports.submit).toHaveBeenCalledTimes(1);
      for (const name of buttons) expect(action(name).getAttribute('disabled')).not.toBeNull();
      finish();
      await flush();
      await flush();
      for (const name of buttons) expect(action(name).getAttribute('disabled')).toBeNull();
    });

    it('重算失败：不留下状态行，原因在抽屉的动作区', async () => {
      const ports = portsFor(['cost-matrix:calculate'], {
        submit: vi.fn().mockRejectedValue(new Error('Internal server error')),
      });
      const host = await openDetail(ports);
      element(host.querySelector('[data-testid="kt-matrix-calculate"]')).click();
      await flush();
      await flush();
      expect(noticeOf(host).text).toBe('');
      expect(
        element(host.querySelector('[data-testid="kt-matrix-submit-error"]')).textContent,
      ).toBe('服务器处理请求时出错，请稍后重试');
    });

    it('添加因子、更新因子：状态行在抽屉底部；开始填写因子时上一条清空', async () => {
      const ports = portsFor(['cost-matrix:manage']);
      const host = await openDetail(ports);
      element(host.querySelector('[data-testid="kt-matrix-add-factor"]')).click();
      await flush();
      const fill = async (editing: boolean): Promise<void> => {
        for (const [name, value] of [
          ['factorCode', 'BACKING'],
          ['factorName', editing ? 'PE 草丝（更新）' : '底布'],
          ['category', 'DIRECT_MATERIAL'],
          ['sourceType', 'MANUAL'],
          ['quantity', '1'],
          ['unitCode', 'M2'],
          ['manualUnitPriceTaxInclusive', '10'],
          ['taxRate', '0.13'],
          ['priceSourceName', '基准'],
        ] as const) {
          if (editing && name === 'factorCode') continue;
          fillField(host, name, value);
        }
        await flush();
      };
      await fill(false);
      expect(noticeOf(host).text).toBe('');
      element(
        element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
      ).click();
      await flush();
      await flush();
      expect(noticeOf(host)).toEqual({ text: '已添加因子 底布', inDrawer: true });
      // 开始下一个动作：打开「更新因子」表单时上一次的提示清空。
      element(host.querySelector('[data-testid="kt-matrix-edit-factor"]')).click();
      await flush();
      expect(noticeOf(host).text).toBe('');
      await fill(true);
      element(
        element(host.querySelector('.detail-drawer')).querySelector('button[type="submit"]'),
      ).click();
      await flush();
      await flush();
      expect(noticeOf(host)).toEqual({ text: '已更新因子 PE 草丝（更新）', inDrawer: true });
    });

    it('生成报价成本决策：留下状态行并转到报价页', async () => {
      const ports = portsFor(['cost:evaluate', 'quote:read'], {
        submit: vi.fn().mockResolvedValue({ costDecisionId: 'decision-1' }),
      });
      const host = await openDetail(ports);
      const basis = element(host.querySelector('[data-testid="kt-matrix-cost-basis"]'));
      basis.checked = true;
      basis.dispatchEvent(new Event('input', { bubbles: true }));
      const area = element(host.querySelector('[data-testid="kt-matrix-turf-area"]'));
      area.value = '100';
      area.dispatchEvent(new Event('input', { bubbles: true }));
      const installationQuantity = element(host.querySelector('[aria-label="铺装数量（㎡）"]'));
      installationQuantity.value = '100';
      installationQuantity.dispatchEvent(new Event('input', { bubbles: true }));
      const installationCost = element(host.querySelector('[aria-label="铺装单位成本"]'));
      installationCost.value = '2';
      installationCost.dispatchEvent(new Event('input', { bubbles: true }));
      const serviceQuantity = element(host.querySelector('[aria-label="项目技术服务数量"]'));
      serviceQuantity.value = '1';
      serviceQuantity.dispatchEvent(new Event('input', { bubbles: true }));
      const serviceCost = element(host.querySelector('[aria-label="项目技术服务单位成本"]'));
      serviceCost.value = '100';
      serviceCost.dispatchEvent(new Event('input', { bubbles: true }));
      element(host.querySelector('[data-testid="kt-matrix-quote-decision"]')).click();
      await flush();
      await flush();
      expect(ports.submit).toHaveBeenCalledWith(
        '/api/v1/cost-matrix-calculations/calc-1/quote-cost-decision',
        {
          technicalSolutionRevisionId: 'solution-1',
          modelVersionId: 'model-v1',
          costBasis: 'PER_M2',
          turfArea: '100',
          installationQuantity: '100',
          installationUnitCost: '2',
          serviceQuantity: '1',
          serviceUnitCost: '100',
        },
      );
      expect(ports.navigateToQuotes).toHaveBeenCalledWith('decision-1');
      expect(noticeOf(host)).toEqual({
        text: '已生成报价成本决策，请到「销售报价」选用',
        inDrawer: true,
      });
    });

    it('矩阵报价必须明确确认每平方米口径并提供有效面积', async () => {
      const ports = portsFor(['cost:evaluate'], {
        submit: vi.fn().mockResolvedValue({ costDecisionId: 'decision-1' }),
      });
      const host = await openDetail(ports);
      element(host.querySelector('[data-testid="kt-matrix-quote-decision"]')).click();
      await flush();
      expect(ports.submit).not.toHaveBeenCalled();
      expect(host.textContent).toContain('请确认矩阵成本口径为每平方米成品');
    });

    it('配套成本数量和单位成本必须成对填写', async () => {
      const ports = portsFor(['cost:evaluate']);
      const host = await openDetail(ports);
      const basis = element(host.querySelector('[data-testid="kt-matrix-cost-basis"]'));
      basis.checked = true;
      basis.dispatchEvent(new Event('input', { bubbles: true }));
      const area = element(host.querySelector('[data-testid="kt-matrix-turf-area"]'));
      area.value = '100';
      area.dispatchEvent(new Event('input', { bubbles: true }));
      const serviceQuantity = element(host.querySelector('[aria-label="项目技术服务数量"]'));
      serviceQuantity.value = '1';
      serviceQuantity.dispatchEvent(new Event('input', { bubbles: true }));
      element(host.querySelector('[data-testid="kt-matrix-quote-decision"]')).click();
      await flush();
      expect(ports.submit).not.toHaveBeenCalled();
      expect(host.textContent).toContain('技术服务数量和单位成本须同时填写');
    });

    it('没有已发布成本模型版本时阻止生成报价成本决策并给出修复指引', async () => {
      const host = await openDetail(portsFor(['cost:evaluate'], { costModelVersions: [] }));
      const button = element(host.querySelector('[data-testid="kt-matrix-quote-decision"]'));
      expect(button.getAttribute('disabled')).not.toBeNull();
      expect(
        host.querySelector('[data-testid="kt-matrix-cost-model-empty"]')?.textContent,
      ).toContain('联系成本模型管理员发布');
    });

    it('没有已定稿方案时禁止报价成本交接并说明先完成定稿', async () => {
      const host = await openDetail(portsFor(['cost:evaluate'], { approvedSolutions: [] }));
      const button = element(host.querySelector('[data-testid="kt-matrix-quote-decision"]'));
      expect(button.getAttribute('disabled')).not.toBeNull();
      expect(host.querySelector('[data-testid="kt-matrix-solution-empty"]')?.textContent).toContain(
        '先完成技术方案定稿',
      );
    });
  });
});
