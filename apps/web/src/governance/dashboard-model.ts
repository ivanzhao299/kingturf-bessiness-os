import { recordText, recordValue } from '../shared/business-format';
import type { AppRoute } from '../shared/navigation';
import type { GovernanceView } from './controller';
import { governanceItems, governancePage } from './presentation';
import type { GovernanceSurface } from './surfaces';

// GOV-UX ⑤ 概览仪表盘模型（vanilla 基线与 Preact 仪表盘同源）：
// 最多四项指标；待办计数仅在 workflow:decide 可见时出现，按当前页和 cursor 表示下界，
// 读取异常不伪装成零。异常清单按受影响模块可点击钻取。
export type DashboardAlertLink = Readonly<{ label: string; route: AppRoute }>;
export type DashboardAlert = Readonly<{
  id: 'failed' | 'pending' | 'pending-unavailable' | 'unread';
  tone: 'danger' | 'warning' | 'info';
  text: string;
  links: readonly DashboardAlertLink[];
}>;
export type DashboardModel = Readonly<{
  modules: number;
  records: number;
  pending: number;
  pendingVisible: boolean;
  pendingHasMore: boolean;
  pendingUnavailable: boolean;
  unread: number;
  failed: number;
  alerts: readonly DashboardAlert[];
}>;
export type DashboardMetric = Readonly<{ label: string; value: string }>;

// 审批任务终态：不计入待审批。
const CLOSED_TASK_STATES = ['APPROVED', 'REJECTED', 'COMPLETED', 'CANCELLED'];
const WORKFLOW_TASKS = '/api/v1/workflow-tasks';
const UNREAD_COUNT = '/api/v1/notifications/unread-count';

const pendingApprovals = (
  views: readonly GovernanceView[],
): Readonly<{ count: number; hasMore: boolean; unavailable: boolean }> => {
  const view = views.find((item) => item.path === WORKFLOW_TASKS);
  if (!view || view.error) return { count: 0, hasMore: false, unavailable: true };
  const page = governancePage(view.value);
  return {
    count: page.items.filter((item) => {
      const state = recordText(recordValue(item), 'state', 'status');
      return !CLOSED_TASK_STATES.includes(state);
    }).length,
    hasMore: page.nextCursor !== null,
    unavailable: false,
  };
};

const unreadNotifications = (views: readonly GovernanceView[]): number => {
  const record = recordValue(views.find((view) => view.path === UNREAD_COUNT)?.value);
  return Number(record.unreadCount ?? record.count ?? record.unread ?? 0);
};

const routeVisible = (visible: readonly GovernanceSurface[], route: AppRoute): boolean =>
  visible.some((surface) => surface.route === route);

const failedAlert = (
  views: readonly GovernanceView[],
  visible: readonly GovernanceSurface[],
): DashboardAlert | null => {
  const failed = views.filter((view) => view.error !== undefined);
  if (failed.length === 0) return null;
  const failedPaths = new Set(failed.map((view) => view.path));
  const links = visible
    .filter((surface) => surface.paths.some((path) => failedPaths.has(path)))
    .map((surface) => ({ label: surface.title, route: surface.route }));
  return {
    id: 'failed',
    tone: 'danger',
    text: `${String(failed.length)} 个数据源读取异常`,
    links,
  };
};

const pendingAlert = (
  pending: number,
  hasMore: boolean,
  visible: readonly GovernanceSurface[],
): DashboardAlert | null =>
  pending > 0 && routeVisible(visible, 'governance/tasks')
    ? {
        id: 'pending',
        tone: 'warning',
        text: `${hasMore ? '至少 ' : ''}${String(pending)} 个待审批任务`,
        links: [{ label: '去处理', route: 'governance/tasks' }],
      }
    : null;

const pendingUnavailableAlert = (
  unavailable: boolean,
  visible: readonly GovernanceSurface[],
): DashboardAlert | null =>
  unavailable && routeVisible(visible, 'governance/tasks')
    ? {
        id: 'pending-unavailable',
        tone: 'danger',
        text: '待办数量暂不可用',
        links: [{ label: '查看待办', route: 'governance/tasks' }],
      }
    : null;

const unreadAlert = (
  unread: number,
  visible: readonly GovernanceSurface[],
): DashboardAlert | null =>
  unread > 0 && routeVisible(visible, 'governance/notifications')
    ? {
        id: 'unread',
        tone: 'info',
        text: `${String(unread)} 条未读通知`,
        links: [{ label: '查看', route: 'governance/notifications' }],
      }
    : null;

export const dashboardModel = (
  views: readonly GovernanceView[],
  visible: readonly GovernanceSurface[],
): DashboardModel => {
  const pending = pendingApprovals(views);
  const unread = unreadNotifications(views);
  const failed = views.filter((view) => view.error !== undefined).length;
  return {
    modules: visible.length,
    records: views.reduce(
      (sum, view) => sum + (view.error ? 0 : governanceItems(view.value).length),
      0,
    ),
    pending: pending.count,
    pendingVisible: routeVisible(visible, 'governance/tasks'),
    pendingHasMore: pending.hasMore,
    pendingUnavailable: pending.unavailable,
    unread,
    failed,
    alerts: [
      failedAlert(views, visible),
      pendingAlert(pending.count, pending.hasMore, visible),
      pendingUnavailableAlert(pending.unavailable, visible),
      unreadAlert(unread, visible),
    ].filter((alert): alert is DashboardAlert => alert !== null),
  };
};

// 四项指标（标签与取值格式与原 vanilla 标题逐字一致：第四项为「未读 / 异常」合并值）。
export const dashboardMetrics = (model: DashboardModel): readonly DashboardMetric[] => [
  { label: '治理模块', value: String(model.modules) },
  { label: '业务记录', value: String(model.records) },
  ...(model.pendingVisible
    ? [
        {
          label: '待审批任务',
          value: model.pendingUnavailable
            ? '—'
            : `${model.pendingHasMore ? '至少 ' : ''}${String(model.pending)}`,
        },
      ]
    : []),
  { label: '未读 / 异常', value: `${String(model.unread)} / ${String(model.failed)}` },
];
