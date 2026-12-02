import { el } from '../dom';
import { openForm } from '../shared/forms';
import type { FinanceRiskViewContext } from './finance-risk-view-ports';
import {
  createOrderRiskPolicyCard,
  createRiskPolicyButton,
  openRiskEvaluationForm,
} from './order360-risk-controls';

function createRiskCard(
  context: FinanceRiskViewContext,
  evaluation: Record<string, unknown>,
): HTMLElement {
  const { workspace, status, controller, permissions } = context;
  const { recordValue, recordText, businessStateLabel, riskRuleLabel } = context.ports;
  const task = recordValue(evaluation.task);
  const findings = Array.isArray(evaluation.findings) ? evaluation.findings.map(recordValue) : [];
  const events = Array.isArray(evaluation.taskEvents) ? evaluation.taskEvents.map(recordValue) : [];
  const card = el('article', 'qtc-card risk-card');
  card.append(
    el('p', 'eyebrow', recordText(evaluation, 'orderNumber', 'orderNumber', 'ORDER')),
    el(
      'strong',
      '',
      `${businessStateLabel(recordText(evaluation, 'severity', 'severity'))}风险 · ${recordText(evaluation, 'score', 'score')} 分`,
    ),
    el(
      'span',
      `ctr-state state-${recordText(task, 'effective_state', 'effective_state', 'LOW').toLocaleLowerCase()}`,
      businessStateLabel(
        recordText(task, 'effective_state', 'effective_state', '无需任务'),
        '无需任务',
      ),
    ),
    el(
      'p',
      'qtc-metrics',
      findings.length
        ? findings
            .map(
              (finding) =>
                `${riskRuleLabel(finding.code)}：实际 ${recordText(finding, 'actual', 'amount', '—')} / 门槛 ${recordText(finding, 'threshold', 'graceDays', '—')}`,
            )
            .join('；')
        : '未命中风险规则',
    ),
  );
  const timeline = el('ol', 'risk-task-timeline');
  for (const event of events)
    timeline.append(
      el(
        'li',
        '',
        `${recordText(event, 'sequence', 'sequence')} · ${businessStateLabel(recordText(event, 'state', 'state'))} · ${recordText(event, 'reason', 'reason')}`,
      ),
    );
  card.append(timeline);
  const taskState = recordText(task, 'effective_state', 'effective_state');
  if (permissions.has('risk:manage') && typeof task.id === 'string' && taskState !== 'CLOSED') {
    const commands =
      taskState === 'OPEN'
        ? ([
            ['acknowledge', '确认'],
            ['escalate', '升级'],
            ['close', '关闭'],
          ] as const)
        : taskState === 'ACKNOWLEDGED'
          ? ([
              ['escalate', '升级'],
              ['close', '关闭'],
            ] as const)
          : ([['close', '关闭']] as const);
    for (const [action, label] of commands) {
      const command = el('button', 'secondary', label);
      command.addEventListener('click', () => {
        openForm(
          workspace,
          `${label}风险任务`,
          '本操作只追加任务事件；关闭必须提供可追溯证据编号。',
          [
            { name: 'reason', label: '处理理由', type: 'textarea', required: true },
            { name: 'evidence', label: '证据编号', required: true },
          ],
          '追加任务事件',
          async (values) => {
            await controller.submit(`/api/v1/risk-tasks/${task.id as string}/${action}`, {
              reason: values.reason ?? '',
              evidence: { reference: values.evidence ?? '' },
            });
            await controller.load();
            status.textContent = controller.message;
          },
        );
      });
      card.append(command);
    }
  }
  return card;
}

function renderRiskEvaluations(context: FinanceRiskViewContext, ledger: HTMLElement): void {
  const { controller } = context;
  const { recordText, recordValue } = context.ports;
  ledger.textContent = '';
  const riskPriority: Readonly<Record<string, number>> = {
    CRITICAL: 0,
    HIGH: 1,
    MEDIUM: 2,
    LOW: 3,
  };
  const evaluations = [...(controller.views.get('/api/v1/risk-evaluations') ?? [])].sort(
    (left, right) =>
      (riskPriority[recordText(left, 'severity', 'severity')] ?? 9) -
      (riskPriority[recordText(right, 'severity', 'severity')] ?? 9),
  );
  if (evaluations.length) {
    const openTasks = evaluations.filter((item) => {
      const task = recordValue(item.task);
      return (
        Boolean(task.id) && recordText(task, 'effective_state', 'effective_state') !== 'CLOSED'
      );
    }).length;
    const highRisk = evaluations.filter((item) =>
      ['CRITICAL', 'HIGH'].includes(recordText(item, 'severity', 'severity')),
    ).length;
    const summary = el('div', 'workbench-summary-grid');
    summary.append(
      el('div', 'summary-card', `高风险评价\n${String(highRisk)} 项`),
      el('div', 'summary-card', `未关闭责任任务\n${String(openTasks)} 项`),
      el('div', 'summary-card', `全部评价\n${String(evaluations.length)} 项`),
    );
    ledger.append(summary);
  }
  const list = el('div', 'risk-list');
  for (const evaluation of evaluations) {
    const card = createRiskCard(context, evaluation);
    list.append(card);
  }
  if (list.children.length === 0) list.append(el('p', 'pipeline-empty', '暂无风险评价。'));
  ledger.append(list);
}

async function refreshRiskLedger(
  context: FinanceRiskViewContext,
  panel: HTMLElement,
  ledger: HTMLElement,
): Promise<void> {
  try {
    if (context.permissions.has('risk:read')) {
      if (!context.controller.refreshViews) throw new Error('风险台账刷新不可用');
      await context.controller.refreshViews(['/api/v1/risk-evaluations']);
      if (panel.isConnected && !panel.hidden) renderRiskEvaluations(context, ledger);
    }
    if (panel.isConnected && !panel.hidden) context.status.textContent = '风险评价已提交';
  } catch {
    if (panel.isConnected && !panel.hidden)
      context.status.textContent = '风险评价已提交，刷新失败。';
  }
}

function appendScopedRiskEvaluation(
  context: FinanceRiskViewContext,
  controls: HTMLElement,
  panel: HTMLElement,
  ledger: HTMLElement,
): void {
  const { workspace, controller, permissions } = context;
  const { get } = controller.api ?? {};
  const employeeId = controller.currentEmployeeId;
  if (!permissions.has('risk:evaluate') || !get || !employeeId) return;
  const evaluate = el('button', 'primary', '运行订单风险评价');
  evaluate.type = 'button';
  evaluate.setAttribute('data-testid', 'kt-risk-evaluate');
  evaluate.addEventListener('click', () => {
    const policies = controller.views.get('/api/v1/risk-policies') ?? [];
    if (!policies.some((policy) => policy.status === 'PUBLISHED')) {
      context.status.textContent = '暂无可用的已发布风险政策。';
      return;
    }
    openForm(
      workspace,
      '查找可评价订单',
      '按订单号查询当前有权限评价的订单。',
      [{ name: 'query', label: '销售订单号', required: true, maxLength: 100 }],
      '查找订单',
      async (values) => {
        const query = new URLSearchParams({ query: values.query ?? '' });
        const page = await get(`/api/v1/risk-evaluation-order-options?${query.toString()}`);
        if (page.hasMore === true) throw new Error('匹配订单超过 25 条，请输入更完整的订单号。');
        const orders = (Array.isArray(page.items) ? page.items : [])
          .map(context.ports.recordValue)
          .flatMap(({ id, orderNumber }) =>
            typeof id === 'string' && typeof orderNumber === 'string'
              ? [{ value: id, label: orderNumber }]
              : [],
          );
        if (!orders.length) throw new Error('未找到有权限评价的订单，请检查订单号。');
        setTimeout(() => {
          if (!panel.isConnected || panel.hidden) return;
          openRiskEvaluationForm(
            context,
            orders,
            policies,
            [{ value: employeeId, label: '我（当前登录员工）' }],
            () => refreshRiskLedger(context, panel, ledger),
          );
        }, 0);
      },
    );
  });
  controls.append(evaluate);
}

export function appendRiskView(
  context: FinanceRiskViewContext,
  riskPolicyControls: HTMLElement | null,
): void {
  const { workspace, controller, permissions } = context;
  const panel = el('section', 'qtc-workbench risk-workbench');
  panel.setAttribute('data-testid', 'kt-risk-page');
  const heading = el('div', 'pipeline-heading');
  const copy = el('div');
  copy.append(
    el('p', 'eyebrow', '风险评估'),
    el('h2', '', '风险评价与责任任务'),
    el('p', '', '风险评价、责任任务与处置记录'),
  );
  heading.append(copy);
  const controls = riskPolicyControls ?? el('div', 'risk-policy-controls');
  if (!riskPolicyControls) {
    const policies = controller.views.get('/api/v1/risk-policies') ?? [];
    if (permissions.has('risk-policy:manage')) controls.append(createRiskPolicyButton(context));
    const strip = el('div', 'version-strip risk-policy-strip');
    for (const policy of policies)
      strip.append(
        createOrderRiskPolicyCard(context, policy, (value) => String(Number(value) / 100)),
      );
    if (policies.length) controls.append(strip);
  }
  const ledger = el('div');
  if (!controls.querySelector('[data-testid="kt-risk-evaluate"]'))
    appendScopedRiskEvaluation(context, controls, panel, ledger);
  panel.append(heading, controls, ledger);
  renderRiskEvaluations(context, ledger);
  workspace.append(panel);
}
