import { h, render } from 'preact';
import { useState } from 'preact/hooks';
import type { AppRoute } from '../../shared/navigation';
import type { GovernanceController } from '../controller';
import { dashboardMetrics, dashboardModel } from '../dashboard-model';
import { visibleGovernanceSurfaces } from '../surfaces';
import { consolePorts, type ConsolePorts } from './ports';

const WORKFLOW_TASKS = '/api/v1/workflow-tasks';
const QUOTE_TASKS = '/api/v1/quote-approval-tasks';

const noteFor = (label: string, model: ReturnType<typeof dashboardModel>): string => {
  if (label === '治理模块') return '个对当前账号可见的治理模块';
  if (label === '业务记录') return '条已读取的业务记录';
  if (label === '工作流待办') {
    if (model.pendingUnavailable) return '待办数量暂不可用';
    if (model.pendingHasMore) return '当前账号至少有这些工作流待办';
    return model.pending > 0 ? '有工作流待办需要处理' : '当前没有工作流待办';
  }
  if (label === '报价审批待办') {
    if (model.quotePendingUnavailable) return '报价审批待办数量暂不可用';
    return model.quotePending > 0 ? '有报价审批待你处理' : '当前没有报价审批待办';
  }
  return `${String(model.unread)} 条未读 · ${String(model.failed)} 个数据源读取异常`;
};

const routeFor = (label: string): AppRoute | null => {
  if (label === '工作流待办' || label === '报价审批待办') return 'governance/tasks';
  if (label === '未读 / 异常') return 'governance/notifications';
  return null;
};

const toneFor = (label: string, model: ReturnType<typeof dashboardModel>): string | null => {
  if (label === '工作流待办')
    return model.pendingUnavailable ? 'danger' : model.pending > 0 ? 'warning' : null;
  if (label === '报价审批待办')
    return model.quotePendingUnavailable
      ? 'danger'
      : model.quotePending > 0
        ? 'warning'
        : null;
  if (label === '未读 / 异常')
    return model.failed > 0 ? 'danger' : model.unread > 0 ? 'warning' : null;
  return null;
};

const KpiCard = ({
  label,
  value,
  note,
  route,
  tone,
}: Readonly<{
  label: string;
  value: string;
  note: string;
  route: AppRoute | null;
  tone: string | null;
}>) => {
  const toneAttrs = tone === null ? {} : { 'data-tone': tone };
  const testId = { 'data-testid': 'kt-gov-kpi' };
  if (route !== null)
    return (
      <a class="metric gov-kpi" href={`#/${route}`} {...testId} {...toneAttrs}>
        <span>{label}</span>
        <strong>{value}</strong>
        <small class="gov-kpi-note">{note}</small>
      </a>
    );
  return (
    <article class="metric gov-kpi" {...testId} {...toneAttrs}>
      <span>{label}</span>
      <strong>{value}</strong>
      <small class="gov-kpi-note">{note}</small>
    </article>
  );
};

type RetryableAlert = 'pending-unavailable' | 'quote-pending-unavailable';
const AlertBar = ({
  alerts,
  retrying,
  retryError,
  onRetry,
}: Readonly<{
  alerts: ReturnType<typeof dashboardModel>['alerts'];
  retrying: boolean;
  retryError: string;
  onRetry: (id: RetryableAlert) => void;
}>) => {
  if (alerts.length === 0)
    return (
      <p class="gov-alerts is-clear" role="status" data-testid="kt-gov-alerts">
        概览未发现已读取的待办或未读通知提醒
      </p>
    );
  return (
    <div class="gov-alerts" role="status" data-testid="kt-gov-alerts">
      <strong>需要关注</strong>
      {alerts.map((alert) => (
        <span class="gov-alert" data-alert={alert.id} data-tone={alert.tone}>
          {alert.text}
          {alert.links.map((link) => (
            <a href={`#/${link.route}`} data-testid="kt-gov-alert-link">
              {link.label}
            </a>
          ))}
          {(alert.id === 'pending-unavailable' || alert.id === 'quote-pending-unavailable') && (
            <button
              type="button"
              class="secondary compact"
              disabled={retrying}
              onClick={() =>
                onRetry(
                  alert.id === 'quote-pending-unavailable'
                    ? alert.id
                    : 'pending-unavailable',
                )
              }
              data-testid={
                alert.id === 'pending-unavailable'
                  ? 'kt-gov-pending-retry'
                  : 'kt-gov-quote-pending-retry'
              }
            >
              {retrying ? '正在重试' : '重试'}
            </button>
          )}
        </span>
      ))}
      {retryError && <span role="alert">{retryError}</span>}
    </div>
  );
};

export function OverviewDashboard(ports: ConsolePorts) {
  const Page = () => {
    const [retrying, setRetrying] = useState(false);
    const [retryError, setRetryError] = useState('');
    const visible = visibleGovernanceSurfaces(ports.permissions);
    const model = dashboardModel(ports.views(), visible);
    const metrics = dashboardMetrics(model);
    const routeOf = (label: string): AppRoute | null => {
      const target = routeFor(label);
      return target !== null && visible.some((surface) => surface.route === target) ? target : null;
    };
    const retry = async (id: RetryableAlert) => {
      setRetrying(true);
      setRetryError('');
      const path = id === 'quote-pending-unavailable' ? QUOTE_TASKS : WORKFLOW_TASKS;
      try {
        await ports.refresh(path);
      } catch {
        setRetryError(
          id === 'quote-pending-unavailable'
            ? '报价审批待办读取仍失败，请稍后重试'
            : '待办读取仍失败，请稍后重试',
        );
      } finally {
        setRetrying(false);
      }
    };
    return (
      <>
        <AlertBar
          alerts={model.alerts}
          retrying={retrying}
          retryError={retryError}
          onRetry={(id) => {
            void retry(id);
          }}
        />
        {metrics.map((metric) => (
          <KpiCard
            key={metric.label}
            label={metric.label}
            value={metric.value}
            note={noteFor(metric.label, model)}
            route={routeOf(metric.label)}
            tone={toneFor(metric.label, model)}
          />
        ))}
      </>
    );
  };
  return Page;
}

export function mountGovernanceDashboard(
  host: HTMLElement,
  controller: GovernanceController,
): void {
  host.textContent = '';
  const Page = OverviewDashboard(consolePorts(controller, 'governance'));
  render(h(Page, {}), host);
}
