import { h, render } from 'preact';
import { useState } from 'preact/hooks';
import type { AppRoute } from '../../shared/navigation';
import type { GovernanceController } from '../controller';
import { dashboardMetrics, dashboardModel } from '../dashboard-model';
import { visibleGovernanceSurfaces } from '../surfaces';
import { consolePorts, type ConsolePorts } from './ports';

// GOV-UX ⑤ 概览仪表盘（Preact 组件，ADR-0014「仪表盘页 = 指标卡 + 钻取」）：
// · 异常提示条：数据源读取异常 / 待审批任务 / 未读通知 的醒目计数，逐项可点击钻取；
// · 指标卡：待办仅向 workflow:decide 展示并进入「我的待办」，未读/异常进入通知中心；
//   无权限的待办指标不渲染。
// 由 dashboard-upgrade 在真实浏览器挂载，替换 vanilla 指标区内容。
const kpiNote = (model: ReturnType<typeof dashboardModel>, label: string): string => {
  if (label === '治理模块') return '个对当前账号可见的治理模块';
  if (label === '业务记录') return '条已读取的业务记录';
  if (label === '待审批任务') {
    if (model.pendingUnavailable) return '待办数量暂不可用';
    if (model.pendingHasMore) return '当前账号至少有这些待办';
    return model.pending > 0 ? '有待办需要处理' : '当前没有待办';
  }
  return `${String(model.unread)} 条未读 · ${String(model.failed)} 个数据源读取异常`;
};

const kpiTone = (model: ReturnType<typeof dashboardModel>, label: string): string | null => {
  if (label === '待审批任务') return model.pending > 0 ? 'warning' : null;
  if (label === '未读 / 异常')
    return model.failed > 0 ? 'danger' : model.unread > 0 ? 'warning' : null;
  return null;
};

const kpiRoute = (label: string): AppRoute | null => {
  if (label === '待审批任务') return 'governance/tasks';
  if (label === '未读 / 异常') return 'governance/notifications';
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

const AlertBar = ({
  alerts,
  retrying,
  retryError,
  onRetry,
}: Readonly<{
  alerts: ReturnType<typeof dashboardModel>['alerts'];
  retrying: boolean;
  retryError: string;
  onRetry: () => void;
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
          {alert.id === 'pending-unavailable' && (
            <button
              type="button"
              class="secondary compact"
              disabled={retrying}
              onClick={onRetry}
              data-testid="kt-gov-pending-retry"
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
    // 仅当该子页对当前账号可见时才渲染为链接（不产生无权限路由链接）。
    const routeOf = (label: string): AppRoute | null => {
      const target = kpiRoute(label);
      return target !== null && visible.some((surface) => surface.route === target) ? target : null;
    };
    const retry = async () => {
      setRetrying(true);
      setRetryError('');
      try {
        await ports.refresh('/api/v1/workflow-tasks');
      } catch {
        setRetryError('待办读取仍失败，请稍后重试');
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
          onRetry={() => {
            void retry();
          }}
        />
        {metrics.map((metric) => (
          <KpiCard
            key={metric.label}
            label={metric.label}
            value={metric.value}
            note={kpiNote(model, metric.label)}
            route={routeOf(metric.label)}
            tone={kpiTone(model, metric.label)}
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
  // 宿主内是 vanilla 指标基线：先清空再挂载，避免两套指标并存。
  host.textContent = '';
  const Page = OverviewDashboard(consolePorts(controller, 'governance'));
  render(h(Page, {}), host);
}
