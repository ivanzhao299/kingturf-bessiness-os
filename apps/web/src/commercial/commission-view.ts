import { el } from '../dom';
import { openForm } from '../shared/forms';
import type { FinanceRiskViewContext } from './finance-risk-view-ports';
import { appendCommissionHeading, createCommissionPolicyCard } from './commission-policy';
import { createCommissionCard } from './commission-ledger';
import { openCommissionBeneficiaryPicker } from './commission-beneficiary-picker';

async function submitCommissionAction(
  context: FinanceRiskViewContext,
  path: string,
  fallbackMessage: string,
  button: HTMLButtonElement,
): Promise<void> {
  if (button.disabled) return;
  button.disabled = true;
  try {
    await context.controller.submit(path, {});
    await refreshCommissionAfterWrite(context);
  } catch (error) {
    button.disabled = false;
    if (context.isCommissionPageActive?.() === false) return;
    context.status.textContent = error instanceof Error ? error.message : fallbackMessage;
  }
}

async function refreshCommissionAfterWrite(context: FinanceRiskViewContext): Promise<void> {
  try {
    if (context.refreshCommission) {
      if (!(await context.refreshCommission())) return;
      context.status.textContent = '佣金数据已更新';
      return;
    }
    await context.controller.load();
    context.status.textContent = context.controller.message;
  } catch (error) {
    if (context.isCommissionPageActive?.() === false) return;
    const reason = error instanceof Error ? error.message : '请重新进入本页面';
    context.status.textContent = `已提交，刷新失败：${reason}`;
  }
}

function rememberCommissionFocus(context: FinanceRiskViewContext, focusId: string): void {
  context.rememberCommissionFocus?.(focusId);
}

function appendCommissionAccrual(
  context: FinanceRiskViewContext,
  panel: HTMLElement,
  publishedPolicies: readonly Record<string, unknown>[],
  percent: (value: string) => string,
): void {
  const { workspace, controller, permissions } = context;
  const { textValue, recordText } = context.ports;
  const openPeriods = (controller.views.get('/api/v1/commission-periods') ?? []).filter(
    (item) => item.state === 'OPEN',
  );
  if (permissions.has('commission:accrue') && publishedPolicies.length && openPeriods.length) {
    const accrue = el('button', 'primary', '＋ 计算并计提佣金');
    accrue.setAttribute('data-testid', 'kt-commission-accrue');
    accrue.setAttribute('data-commission-focus-id', 'commission-accrue');
    accrue.addEventListener('click', () => {
      rememberCommissionFocus(context, 'commission-accrue');
      const orders = controller.views.get('/api/v1/sales-orders') ?? [];
      openCommissionBeneficiaryPicker(context, (beneficiary) => {
        openForm(
          workspace,
          '计算并计提佣金',
          '服务器读取订单、报价毛利与核销台账，金额和状态不能由前端指定。',
          [
            {
              name: 'salesOrderId',
              label: '销售订单',
              type: 'select',
              required: true,
              options: orders.map((item) => ({
                value: textValue(item.id, ''),
                label: `${recordText(item, 'orderNumber', 'order_number')} · ${recordText(item, 'currency', 'currency')} ${recordText(item, 'total', 'total')}`,
              })),
            },
            {
              name: 'beneficiaryEmployeeId',
              label: '佣金受益人',
              type: 'select',
              required: true,
              value: beneficiary.id,
              options: [
                {
                  value: beneficiary.id,
                  label: `${beneficiary.displayName} · ${beneficiary.employeeNumber}`,
                },
              ],
            },
            {
              name: 'policyVersionId',
              label: '已发布政策版本',
              type: 'select',
              required: true,
              options: publishedPolicies.map((item) => ({
                value: textValue(item.id, ''),
                label: `${recordText(item, 'code', 'code')} · 第 ${recordText(item, 'version', 'version', '1')} 版 · ${percent(recordText(item, 'baseRateBasisPoints', 'base_rate_basis_points', '0'))}%`,
              })),
            },
            {
              name: 'accountingPeriod',
              label: '归属会计期间',
              type: 'select',
              required: true,
              options: openPeriods.map((item) => ({
                value: recordText(item, 'period', 'period'),
                label: recordText(item, 'period', 'period'),
              })),
            },
          ],
          '执行计提',
          async (values) => {
            await controller.submit('/api/v1/commissions/accrue', {
              salesOrderId: values.salesOrderId ?? '',
              beneficiaryEmployeeId: values.beneficiaryEmployeeId ?? '',
              policyVersionId: values.policyVersionId ?? '',
              accountingPeriod: values.accountingPeriod ?? '',
            });
            await refreshCommissionAfterWrite(context);
          },
        );
      });
    });
    panel.append(accrue);
  } else if (permissions.has('commission:accrue') && publishedPolicies.length) {
    panel.append(
      el('p', 'pipeline-empty', '当前没有开放的佣金会计期间，请联系期间管理员开启后再计提。'),
    );
  }
}

function appendCommissionPeriods(context: FinanceRiskViewContext, panel: HTMLElement): void {
  const { controller, permissions, workspace } = context;
  const { recordText, textValue } = context.ports;
  const periods = controller.views.get('/api/v1/commission-periods') ?? [];
  const supplements = controller.views.get('/api/v1/commission-supplements') ?? [];
  if (permissions.has('commission:period-manage')) {
    const open = el('button', 'secondary', '＋ 开启佣金期间');
    open.setAttribute('data-testid', 'kt-commission-period-open');
    open.setAttribute('aria-haspopup', 'dialog');
    open.setAttribute('data-form-dialog-trigger', 'true');
    open.setAttribute('data-commission-focus-id', 'commission-period-open');
    open.addEventListener('click', () => {
      rememberCommissionFocus(context, 'commission-period-open');
      openForm(
        workspace,
        '开启佣金期间',
        '开启后可在该期间计提佣金。已关闭期间不能重开。',
        [{ name: 'period', label: '会计期间（YYYY-MM）', required: true }],
        '开启期间',
        async (values) => {
          await controller.submit(
            `/api/v1/commission-periods/${encodeURIComponent(values.period ?? '')}/open`,
            {},
          );
          await refreshCommissionAfterWrite(context);
        },
      );
    });
    panel.append(open);
  }
  if (periods.length) {
    const area = el('section', 'workbench-summary-grid');
    area.append(el('h3', '', '佣金会计期间'));
    for (const period of periods) {
      const line = el('article', 'summary-card');
      line.append(
        el('strong', '', recordText(period, 'period', 'period')),
        el('span', '', recordText(period, 'state', 'state') === 'OPEN' ? '开放' : '已关期'),
        el(
          'span',
          '',
          `补计申请 ${recordText(period, 'supplementsPending', 'supplementsPending', '0')} 待审 · ${recordText(period, 'supplementsPosted', 'supplementsPosted', '0')} 已过账`,
        ),
      );
      if (
        permissions.has('commission:period-manage') &&
        recordText(period, 'state', 'state') === 'OPEN'
      ) {
        const close = el('button', 'secondary', '关闭期间');
        const focusId = `commission-period-close-${recordText(period, 'period', 'period')}`;
        close.setAttribute('data-commission-focus-id', focusId);
        close.setAttribute('data-testid', `kt-${focusId}`);
        close.addEventListener('click', () => {
          rememberCommissionFocus(context, focusId);
          void submitCommissionAction(
            context,
            `/api/v1/commission-periods/${encodeURIComponent(recordText(period, 'period', 'period'))}/close`,
            '关闭佣金期间失败',
            close,
          );
        });
        line.append(close);
      }
      area.append(line);
    }
    panel.append(area);
  }
  const closed = periods.filter((item) => item.state === 'CLOSED');
  const open = periods.filter((item) => item.state === 'OPEN');
  const published = (controller.views.get('/api/v1/commission-policies') ?? []).filter(
    (item) => item.status === 'PUBLISHED',
  );
  if (permissions.has('commission:accrue') && closed.length && open.length && published.length) {
    const request = el('button', 'secondary', '申请关期补计');
    request.setAttribute('data-testid', 'kt-commission-supplement-request');
    request.setAttribute('data-commission-focus-id', 'commission-supplement-request');
    request.addEventListener('click', () => {
      rememberCommissionFocus(context, 'commission-supplement-request');
      const orders = controller.views.get('/api/v1/sales-orders') ?? [];
      openCommissionBeneficiaryPicker(context, (beneficiary) => {
        openForm(
          workspace,
          '申请关期补计',
          '申请需由另一位期间管理员批准；获批后按所选开放期间过账。',
          [
            {
              name: 'salesOrderId',
              label: '销售订单',
              type: 'select',
              required: true,
              options: orders.map((item) => ({
                value: textValue(item.id, ''),
                label: recordText(item, 'orderNumber', 'order_number'),
              })),
            },
            {
              name: 'beneficiaryEmployeeId',
              label: '佣金受益人',
              type: 'select',
              required: true,
              value: beneficiary.id,
              options: [
                {
                  value: beneficiary.id,
                  label: `${beneficiary.displayName} · ${beneficiary.employeeNumber}`,
                },
              ],
            },
            {
              name: 'policyVersionId',
              label: '已发布政策版本',
              type: 'select',
              required: true,
              options: published.map((item) => ({
                value: textValue(item.id, ''),
                label: `${recordText(item, 'code', 'code')} · v${recordText(item, 'version', 'version', '1')}`,
              })),
            },
            {
              name: 'attributionPeriod',
              label: '原归属期间',
              type: 'select',
              required: true,
              options: closed.map((item) => ({
                value: recordText(item, 'period', 'period'),
                label: recordText(item, 'period', 'period'),
              })),
            },
            {
              name: 'postingPeriod',
              label: '补计过账期间',
              type: 'select',
              required: true,
              options: open.map((item) => ({
                value: recordText(item, 'period', 'period'),
                label: recordText(item, 'period', 'period'),
              })),
            },
            { name: 'reason', label: '申请原因', required: true },
          ],
          '提交补计申请',
          async (values) => {
            await controller.submit('/api/v1/commission-supplements', values);
            await refreshCommissionAfterWrite(context);
          },
        );
      });
    });
    panel.append(request);
  }
  if (supplements.length) {
    const queue = el('section', 'qtc-list');
    queue.append(el('h3', '', '关期补计申请'));
    for (const supplement of supplements) {
      const row = el('article', 'qtc-card');
      row.dataset.testid = `kt-commission-supplement-${textValue(supplement.id, '')}`;
      row.append(
        el(
          'strong',
          '',
          `${recordText(supplement, 'orderNumber', 'orderNumber', '订单')} · ${recordText(supplement, 'attributionPeriod', 'attribution_period')} → ${recordText(supplement, 'postingPeriod', 'posting_period')}`,
        ),
        el(
          'p',
          '',
          `${recordText(supplement, 'beneficiaryName', 'beneficiaryName')} · ${recordText(supplement, 'reason', 'reason')} · ${recordText(supplement, 'state', 'state')}`,
        ),
      );
      if (
        permissions.has('commission:period-manage') &&
        ['PENDING', 'APPROVED'].includes(String(supplement.state))
      ) {
        const approve = el(
          'button',
          'primary',
          supplement.state === 'PENDING' ? '批准并补计' : '重试补计过账',
        );
        const focusId = `commission-supplement-approve-${textValue(supplement.id, '')}`;
        approve.setAttribute('data-commission-focus-id', focusId);
        approve.setAttribute('data-testid', `kt-${focusId}`);
        approve.addEventListener('click', () => {
          rememberCommissionFocus(context, focusId);
          const id = textValue(supplement.id, '');
          void submitCommissionAction(
            context,
            `/api/v1/commission-supplements/${id}/approve`,
            '批准佣金补计失败',
            approve,
          );
        });
        row.append(approve);
      }
      queue.append(row);
    }
    panel.append(queue);
  }
}

export function appendCommissionView(context: FinanceRiskViewContext): void {
  const { workspace, controller } = context;
  let refreshSequence = 0;
  const isPageActive =
    context.isCommissionPageActive ??
    (() => {
      const panel = workspace.querySelector<HTMLElement>('[data-testid="kt-commission-page"]');
      return panel !== null && !panel.hasAttribute('hidden') && workspace.contains(panel);
    });
  let refresh = context.refreshCommission;
  refresh ??= async () => {
    const current = workspace.querySelector<HTMLElement>('[data-testid="kt-commission-page"]');
    if (!current || !isPageActive() || !workspace.contains(current)) return false;
    const sequence = ++refreshSequence;
    try {
      if (context.reloadCommissionViews) {
        if (!(await context.reloadCommissionViews())) return false;
      } else await controller.load();
    } catch (error) {
      if (
        sequence !== refreshSequence ||
        !workspace.contains(current) ||
        !isPageActive() ||
        workspace.querySelector('[data-testid="kt-commission-page"]') !== current
      )
        return false;
      throw error;
    }
    if (
      sequence !== refreshSequence ||
      !workspace.contains(current) ||
      !isPageActive() ||
      workspace.querySelector('[data-testid="kt-commission-page"]') !== current
    )
      return false;
    const ownerDocument =
      (workspace as unknown as { ownerDocument?: Document }).ownerDocument ?? globalThis.document;
    const active = ownerDocument.activeElement as HTMLElement | null;
    const focusId =
      current.getAttribute('data-commission-focus-return') ??
      (active && current.contains(active)
        ? (active.getAttribute('data-commission-focus-id') ?? undefined)
        : undefined);
    const panelScrollTop = current.scrollTop;
    const workspaceScrollTop = workspace.scrollTop;
    const replacement = createCommissionPanel(viewContext);
    current.textContent = '';
    current.append(...Array.from(replacement.children));
    current.scrollTop = panelScrollTop;
    workspace.scrollTop = workspaceScrollTop;
    if (focusId) {
      setTimeout(() => {
        if (!isPageActive()) return;
        const target = Array.from(
          workspace.querySelectorAll<HTMLElement>('[data-commission-focus-id]'),
        ).find((element) => element.getAttribute('data-commission-focus-id') === focusId);
        (
          target ?? workspace.querySelector<HTMLElement>('[data-testid="kt-commission-page"]')
        )?.focus();
      }, 0);
    }
    context.status.textContent = '佣金数据已更新';
    return true;
  };
  const rememberFocus =
    context.rememberCommissionFocus ??
    ((id: string) => {
      const panel = workspace.querySelector<HTMLElement>('[data-testid="kt-commission-page"]');
      panel?.setAttribute('data-commission-focus-return', id);
    });
  const viewContext = {
    ...context,
    refreshCommission: refresh,
    rememberCommissionFocus: rememberFocus,
    isCommissionPageActive: isPageActive,
  };
  workspace.append(createCommissionPanel(viewContext));
}

function createCommissionPanel(viewContext: FinanceRiskViewContext): HTMLElement {
  const { controller, ports } = viewContext;
  const { recordText } = ports;
  const panel = el('section', 'qtc-workbench commission-workbench');
  panel.setAttribute('data-testid', 'kt-commission-page');
  panel.tabIndex = -1;
  const percent = (value: string) => String(Number(value) / 100);
  const heading = el('div', 'pipeline-heading');
  const copy = el('div');
  copy.append(el('h2', '', '佣金引擎与不可变台账'), el('p', '', '佣金计提、释放、支付与追回'));
  appendCommissionHeading(viewContext, heading, copy);
  panel.append(heading);
  const policies = controller.views.get('/api/v1/commission-policies') ?? [];
  const publishedPolicies = policies.filter((item) => item.status === 'PUBLISHED');
  appendCommissionAccrual(viewContext, panel, publishedPolicies, percent);
  appendCommissionPeriods(viewContext, panel);
  if (policies.length) {
    const policyStrip = el('div', 'commission-policy-strip');
    for (const policy of policies.slice(0, 4)) {
      const policyCard = createCommissionPolicyCard(viewContext, policy, percent);
      policyStrip.append(policyCard);
    }
    panel.append(policyStrip);
  }
  const commissionPriority: Readonly<Record<string, number>> = {
    RELEASED: 0,
    FROZEN: 1,
    ACCRUED: 2,
    PAID: 3,
    CLAWED_BACK: 4,
    CANCELLED: 5,
  };
  const cases = [...(controller.views.get('/api/v1/commissions') ?? [])].sort(
    (left, right) =>
      (commissionPriority[recordText(left, 'effectiveState', 'effective_state')] ?? 9) -
      (commissionPriority[recordText(right, 'effectiveState', 'effective_state')] ?? 9),
  );
  if (cases.length) {
    const summary = el('div', 'workbench-summary-grid');
    const released = cases.filter(
      (item) => recordText(item, 'effectiveState', 'effective_state') === 'RELEASED',
    ).length;
    const frozen = cases.filter(
      (item) => recordText(item, 'effectiveState', 'effective_state') === 'FROZEN',
    ).length;
    summary.append(
      el('div', 'summary-card', `待登记支付\n${String(released)} 笔`),
      el('div', 'summary-card', `冻结待处理\n${String(frozen)} 笔`),
      el('div', 'summary-card', `全部佣金\n${String(cases.length)} 笔`),
    );
    panel.append(summary);
  }
  const list = el('div', 'qtc-list commission-list');
  const labels: Record<string, string> = {
    ACCRUED: '已计提',
    FROZEN: '已冻结',
    RELEASED: '已释放',
    PAID: '已支付',
    CLAWED_BACK: '已追回',
    CANCELLED: '已取消',
  };
  for (const commission of cases) {
    const card = createCommissionCard(viewContext, commission, percent, labels);
    list.append(card);
  }
  if (list.children.length === 0) list.append(el('p', 'pipeline-empty', '暂无佣金计提。'));
  panel.append(list);
  return panel;
}
