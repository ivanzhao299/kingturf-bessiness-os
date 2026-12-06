import { SummaryCards } from '@kingturf/ui';
import { h, render } from 'preact';
import { el } from '../dom';
import type { CommercialPermission } from './permissions';
import {
  dashboardQuery,
  currentDashboardSelection,
  setDashboardSelection,
} from './store/dashboard-query';
import type { DashboardSelection } from './store/dashboard-query';
import type { WorkspaceAssemblyContext, WorkspaceDashboardPorts } from './workspace-assembly-ports';
import './workspace-dashboard.css';
import './console/quote-approval-queue.css';

const LABELS: Readonly<Record<string, string>> = {
  weightedForecast: '加权销售预测',
  bookedRevenue: '期间订单额',
  grossMargin: '期间订单预估毛利',
  cashCollected: '期间已核销收款',
  invoiceOutstanding: '当前发票未核销',
  unappliedCredit: '当前未用贷项',
  openReceivable: '当前净应收',
  overdueReceivable: '当前逾期发票',
  releasedOrders: '期间已释放订单',
  activeRisks: '活动风险',
  criticalRisks: '严重风险',
  commissionAccrued: '归属月有效佣金',
  commissionPaid: '期间已支付佣金',
  commissionClawedBack: '期间已追回佣金',
};

const BASIS_LABELS: Readonly<Partial<Record<string, string>>> = {
  'opportunities created in period × probability': '期间新建商机金额按成交概率加权',
  'orders created in period': '按订单创建日期',
  'period order pinned quote margin (estimate)': '按期间订单绑定的报价估算',
  'allocation posting date': '按核销分录入账日期',
  'current open invoice balance': '按当前未核销发票余额',
  'current unapplied credit': '按当前未应用贷项余额',
  'current invoice balance minus unapplied credit': '当前未核销发票余额减未用贷项',
  'current overdue invoices only': '仅统计当前逾期发票',
  'currently released orders created in period': '按创建日期统计当前已释放的订单',
  'current responsibility-task state': '按当前责任任务状态',
  'non-cancelled commission cases by attribution month; clawback does not erase original accrual':
    '按归属月份汇总未取消计提，保留原计提与追回记录',
  'commission payment ledger events by occurred_at': '按支付事件发生日期',
  'commission clawback ledger events by occurred_at': '按追回事件发生日期',
};
const UNIT_LABELS: Readonly<Partial<Record<string, string>>> = { cases: '项', orders: '单' };

const SOURCE_ROUTES: Readonly<Record<string, string>> = {
  weightedForecast: 'opportunities',
  bookedRevenue: 'sales-orders',
  grossMargin: 'quotes',
  cashCollected: 'payments',
  invoiceOutstanding: 'receivables',
  unappliedCredit: 'receivables',
  openReceivable: 'receivables',
  overdueReceivable: 'receivables',
  releasedOrders: 'sales-orders',
  activeRisks: 'business-risks',
  criticalRisks: 'business-risks',
  commissionAccrued: 'commissions',
  commissionPaid: 'commissions',
  commissionClawedBack: 'commissions',
};
const SOURCE_PERMISSIONS: Readonly<Record<string, CommercialPermission>> = {
  opportunities: 'opportunity:read',
  'sales-orders': 'sales-order:read',
  quotes: 'quote:read',
  payments: 'reconciliation:read',
  receivables: 'ar:read',
  'business-risks': 'risk:read',
  commissions: 'commission:read',
};

function field(label: string, type: string, value: string) {
  const labelNode = el('label');
  labelNode.append(document.createTextNode(label));
  const input = el('input');
  input.type = type;
  input.value = value;
  input.required = true;
  labelNode.append(input);
  return { labelNode, input };
}

function renderDashboardBody(
  body: HTMLElement,
  dashboard: Record<string, unknown> | null,
  ports: WorkspaceDashboardPorts,
  permissions: ReadonlySet<CommercialPermission>,
  selection: DashboardSelection,
): void {
  const { recordValue, recordText, currencyLabel } = ports;

  const previousGrid = body.querySelector('.executive-metrics');
  if (previousGrid) render(null, previousGrid);
  body.replaceChildren();
  if (!dashboard) {
    body.append(el('p', 'empty', '经营指标暂不可用，请更新指标重试。'));
    return;
  }
  const metrics = recordValue(dashboard.metrics);
  const filters = recordValue(dashboard.filters);
  const drilldowns = recordValue(dashboard.drilldowns);
  const endDate = new Date(recordText(filters, 'to', 'to'));
  const throughLabel = Number.isNaN(endDate.getTime())
    ? currentDashboardSelection().through
    : new Date(endDate.getTime() - 86_400_000).toISOString().slice(0, 10);
  body.append(
    el(
      'p',
      'dashboard-period-note',
      `${currencyLabel(recordText(filters, 'currency', 'currency', selection.currency))} · ${recordText(filters, 'from', 'from').slice(0, 10)} 至 ${throughLabel} · 余额按当前时点 · 刷新 ${recordText(dashboard, 'refreshedAt', 'refreshedAt').slice(0, 16).replace('T', ' ')}`,
    ),
  );
  body.append(
    el('p', 'dashboard-period-note', '计提按佣金归属月份汇总；支付与追回按佣金台账事件日期汇总。'),
  );
  const entries = Object.entries(metrics).map(([id, raw]) => {
    const metric = recordValue(raw);
    const unit = recordText(metric, 'unit', 'unit');
    const basis = recordText(metric, 'basis', 'basis');
    return { id, metric, unit: UNIT_LABELS[unit] ?? unit, basis: BASIS_LABELS[basis] ?? basis };
  });
  const grid = el('div', 'executive-metrics');
  render(
    h(SummaryCards, {
      label: '经营指标汇总',
      testId: 'dashboard-metric',
      items: entries.map(({ id, metric, unit, basis }) => ({
        id,
        label: LABELS[id] ?? id,
        value: recordText(metric, 'value', 'value', '—'),
        hint: `${unit} · ${basis}`,
      })),
    }),
    grid,
  );
  body.append(grid);
  const details = el('div', 'dashboard-drilldowns');
  const lists: readonly [string, string, string][] = [
    ['orders', '订单贡献明细（期间金额最高 20 条）', 'sales-orders'],
    ['overdue', '当前逾期发票', 'receivables'],
    ['risks', '风险责任明细（当前活动）', 'business-risks'],
  ];
  for (const [key, title, route] of lists) {
    const rows = Array.isArray(drilldowns[key]) ? drilldowns[key].map(recordValue) : null;
    if (
      !rows ||
      !permissions.has(
        key === 'orders' ? 'sales-order:read' : key === 'risks' ? 'risk:read' : 'ar:read',
      )
    )
      continue;
    const list = el('article', 'dashboard-list');
    list.setAttribute('aria-label', title);
    list.append(el('h3', '', title));
    if (rows.length === 0) list.append(el('p', 'empty', '暂无记录'));
    for (const row of rows) {
      const text = drilldownText(key, row, filters, ports);
      list.append(el('p', '', text));
    }
    const link = el('a', 'secondary compact', '进入来源工作台');
    link.href = `#/${route}`;
    list.append(link);
    details.append(list);
  }
  body.append(details);
  const sources = el('section', 'dashboard-sources');
  const definitions = el('dl');
  for (const { id, metric, basis } of entries) {
    const entry = el('div');
    entry.setAttribute('data-testid', `dashboard-source-${id}`);
    entry.append(
      el('dt', '', LABELS[id] ?? id),
      el('dd', '', `${basis} · 来源 ${recordText(metric, 'source', 'source')}`),
    );
    const route = SOURCE_ROUTES[id];
    const capability = route ? SOURCE_PERMISSIONS[route] : undefined;
    if (route && capability && permissions.has(capability)) {
      const link = el('a', '', '查看来源');
      link.href = `#/${route}`;
      entry.append(link);
    }
    definitions.append(entry);
  }
  sources.append(el('h3', '', '指标口径与来源'), definitions);
  body.append(sources);
}

function drilldownText(
  key: string,
  row: Record<string, unknown>,
  filters: Record<string, unknown>,
  ports: WorkspaceDashboardPorts,
): string {
  const { recordText, businessStateLabel } = ports;
  switch (key) {
    case 'orders':
      return `${recordText(row, 'orderNumber', 'orderNumber')} · ${recordText(filters, 'currency', 'currency')} ${recordText(row, 'total', 'total')}`;
    case 'overdue':
      return `${recordText(row, 'documentNumber', 'documentNumber')} · ${recordText(filters, 'currency', 'currency')} ${recordText(row, 'remaining', 'remaining')}`;
    default:
      return `${businessStateLabel(recordText(row, 'severity', 'severity'))} / ${recordText(row, 'score', 'score')} 分 · ${businessStateLabel(recordText(row, 'state', 'state'))}`;
  }
}

function renderQuoteApprovalSummary(
  queue: HTMLElement,
  result: Record<string, unknown>,
  ports: WorkspaceDashboardPorts,
): void {
  const { recordText, recordValue } = ports;
  const items = Array.isArray(result.items) ? result.items.map(recordValue) : [];
  const total = typeof result.total === 'number' ? result.total : items.length;
  queue.replaceChildren();
  if (total === 0) queue.append(el('p', '', '当前没有待我处理的报价审批。'));
  for (const item of items) {
    queue.append(
      el(
        'p',
        '',
        `${recordText(item, 'quoteNumber', '报价')} · 第 ${recordText(item, 'revision', '1')} 版 · ${recordText(item, 'status', '状态暂不可见')}`,
      ),
    );
  }
  const link = el(
    'a',
    'secondary compact',
    total > 3 ? `查看全部 ${String(total)} 条` : '进入报价审批',
  );
  link.href = '#/governance/tasks';
  queue.append(link);
}

function appendQuoteApprovalShortcut(
  myWork: HTMLElement,
  controller: ExecutiveDashboardController,
  ports: WorkspaceDashboardPorts,
): void {
  const queue = el('div', 'dashboard-my-work-quote-approvals');
  queue.setAttribute('aria-live', 'polite');
  queue.append(el('p', '', '正在读取报价审批…'));
  const load = async (): Promise<void> => {
    const get = controller.api.get;
    if (!get) {
      queue.replaceChildren(el('p', '', '报价审批待办暂不可用。'));
      return;
    }
    queue.replaceChildren(el('p', '', '正在读取报价审批…'));
    try {
      const result = ports.recordValue(
        await get('/api/v1/quote-approval-tasks?view=summary&limit=3'),
      );
      renderQuoteApprovalSummary(queue, result, ports);
    } catch {
      queue.replaceChildren(el('p', '', '报价审批待办读取失败，请重试。'));
      const retry = el('button', 'secondary compact', '重试读取');
      retry.type = 'button';
      retry.addEventListener('click', () => void load());
      queue.append(retry);
    }
  };
  myWork.append(queue);
  void load();
}

type ExecutiveDashboardController = {
  dashboard: Record<string, unknown> | null;
  api: { get?: (path: string) => Promise<Record<string, unknown>> };
};

export function appendWorkspaceDashboard(
  context: WorkspaceAssemblyContext<ExecutiveDashboardController>,
  ports: WorkspaceDashboardPorts,
): void {
  const { workspace, controller, permissions } = context;
  if (!controller || !permissions.has('executive-dashboard:read')) return;
  const { currencyLabel } = ports;
  const panel = el('section', 'executive-dashboard');
  panel.setAttribute('data-testid', 'kt-dashboard');
  panel.setAttribute('data-route-view', 'overview');
  const heading = el('div', 'pipeline-heading');
  const copy = el('div');
  copy.append(el('p', 'eyebrow', '经营驾驶舱'), el('h2', '', '管理驾驶舱'));
  heading.append(copy);
  panel.append(heading);
  if (permissions.has('quote:approve') || permissions.has('workflow:decide')) {
    const myWork = el('section', 'dashboard-my-work');
    myWork.setAttribute('data-testid', 'kt-home-my-work');
    myWork.append(el('h3', '', '我的待办'));
    if (permissions.has('quote:approve')) appendQuoteApprovalShortcut(myWork, controller, ports);
    else myWork.append(el('p', '', '通用流程审批待办可在统一待办页查看。'));
    const link = el('a', 'secondary compact', '打开我的待办');
    link.href = '#/governance/tasks';
    myWork.append(link);
    panel.append(myWork);
  }

  const selection = currentDashboardSelection();
  const controls = el('form', 'dashboard-period-controls');
  const currency = el('label');
  currency.append(document.createTextNode('币种'));
  const currencyInput = el('select');
  for (const code of ['CNY', 'USD', 'EUR', 'JPY']) {
    const option = el('option');
    option.value = code;
    option.textContent = currencyLabel(code);
    currencyInput.append(option);
  }
  currencyInput.value = selection.currency;
  currency.append(currencyInput);
  const from = field('开始日期', 'date', selection.from);
  const through = field('结束日期', 'date', selection.through);
  const submit = el('button', 'secondary compact', '更新指标');
  submit.type = 'submit';
  const status = el('p', 'dashboard-query-status');
  status.setAttribute('role', 'status');
  controls.append(currency, from.labelNode, through.labelNode, submit, status);
  panel.append(controls);

  const body = el('div', 'dashboard-body');
  panel.append(body);
  const show = (dashboard: Record<string, unknown> | null): void => {
    renderDashboardBody(body, dashboard, ports, permissions, selection);
  };
  show(controller.dashboard);
  controls.addEventListener('submit', (event) => {
    event.preventDefault();
    const next: DashboardSelection = {
      currency: currencyInput.value,
      from: from.input.value,
      through: through.input.value,
    };
    let query: URLSearchParams;
    try {
      query = dashboardQuery(next);
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : '日期无效';
      return;
    }
    if (!controller.api.get) {
      status.textContent = '经营指标服务暂不可用';
      return;
    }
    submit.disabled = true;
    status.textContent = '正在更新指标…';
    void controller.api
      .get(`/api/v1/executive-dashboard?${query.toString()}`)
      .then((dashboard) => {
        setDashboardSelection(next);
        controller.dashboard = dashboard;
        show(dashboard);
        status.textContent = '指标已更新';
      })
      .catch(() => {
        status.textContent = '指标更新失败，请重试';
      })
      .finally(() => {
        submit.disabled = false;
      });
  });
  workspace.append(panel);
}
