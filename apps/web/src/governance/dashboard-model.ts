import { recordText, recordValue } from '../shared/business-format';
import type { AppRoute } from '../shared/navigation';
import type { GovernanceView } from './controller';
import { governanceItems, governancePage } from './presentation';
import type { GovernanceSurface } from './surfaces';

export type DashboardAlertLink = Readonly<{ label: string; route: AppRoute }>;
export type DashboardAlert = Readonly<{
  id:
    | 'failed'
    | 'pending'
    | 'pending-unavailable'
    | 'quote-pending'
    | 'quote-pending-unavailable'
    | 'unread';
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
  quotePending: number;
  quotePendingVisible: boolean;
  quotePendingHasMore: boolean;
  quotePendingUnavailable: boolean;
  unread: number;
  failed: number;
  alerts: readonly DashboardAlert[];
}>;
export type DashboardMetric = Readonly<{ label: string; value: string }>;

const CLOSED_TASK_STATES = ['APPROVED', 'REJECTED', 'COMPLETED', 'CANCELLED'];
const WORKFLOW_TASKS = '/api/v1/workflow-tasks';
const QUOTE_TASKS = '/api/v1/quote-approval-tasks';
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

const pendingQuoteApprovals = (
  views: readonly GovernanceView[],
): Readonly<{ count: number; hasMore: boolean; unavailable: boolean }> => {
  const view = views.find((item) => item.path === QUOTE_TASKS);
  if (!view || view.error) return { count: 0, hasMore: false, unavailable: true };
  const page = governancePage(view.value);
  const total = recordValue(view.value).total;
  return {
    count: typeof total === 'number' ? total : page.items.length,
    hasMore: typeof total === 'number' ? false : page.nextCursor !== null,
    unavailable: false,
  };
};

const unreadNotifications = (views: readonly GovernanceView[]): number => {
  const record = recordValue(views.find((view) => view.path === UNREAD_COUNT)?.value);
  return Number(record.unreadCount ?? record.count ?? record.unread ?? 0);
};

const routeVisible = (visible: readonly GovernanceSurface[], route: AppRoute): boolean =>
  visible.some((surface) => surface.route === route);
const sourceVisible = (visible: readonly GovernanceSurface[], id: string): boolean =>
  visible.some((surface) => surface.id === id);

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

const workflowPendingAlerts = (
  pending: ReturnType<typeof pendingApprovals>,
  visible: readonly GovernanceSurface[],
): readonly DashboardAlert[] => {
  if (!sourceVisible(visible, 'tasks')) return [];
  if (pending.unavailable)
    return [
      {
        id: 'pending-unavailable',
        tone: 'danger',
        text: '待办数量暂不可用',
        links: [{ label: '查看待办', route: 'governance/tasks' }],
      },
    ];
  if (pending.count === 0) return [];
  return [
    {
      id: 'pending',
      tone: 'warning',
      text: `${pending.hasMore ? '至少 ' : ''}${String(pending.count)} 个待审批任务`,
      links: [{ label: '去处理', route: 'governance/tasks' }],
    },
  ];
};

const quotePendingAlerts = (
  pending: ReturnType<typeof pendingQuoteApprovals>,
  visible: readonly GovernanceSurface[],
): readonly DashboardAlert[] => {
  if (!sourceVisible(visible, 'quote-approval-tasks')) return [];
  if (pending.unavailable)
    return [
      {
        id: 'quote-pending-unavailable',
        tone: 'danger',
        text: '报价审批待办数量暂不可用',
        links: [{ label: '查看报价审批', route: 'governance/tasks' }],
      },
    ];
  if (pending.count === 0) return [];
  return [
    {
      id: 'quote-pending',
      tone: 'warning',
      text: `${String(pending.count)} 个报价审批待办`,
      links: [{ label: '查看报价审批', route: 'governance/tasks' }],
    },
  ];
};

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
  const quotePending = pendingQuoteApprovals(views);
  const workflowVisible = sourceVisible(visible, 'tasks');
  const quoteVisible = sourceVisible(visible, 'quote-approval-tasks');
  const unread = unreadNotifications(views);
  const failed = views.filter((view) => view.error !== undefined).length;
  return {
    modules: visible.length,
    records: views.reduce(
      (sum, view) => sum + (view.error ? 0 : governanceItems(view.value).length),
      0,
    ),
    pending: pending.count,
    pendingVisible: workflowVisible,
    pendingHasMore: pending.hasMore,
    pendingUnavailable: workflowVisible && pending.unavailable,
    quotePending: quotePending.count,
    quotePendingVisible: quoteVisible,
    quotePendingHasMore: quotePending.hasMore,
    quotePendingUnavailable: quoteVisible && quotePending.unavailable,
    unread,
    failed,
    alerts: [
      failedAlert(views, visible),
      ...workflowPendingAlerts(pending, visible),
      ...quotePendingAlerts(quotePending, visible),
      unreadAlert(unread, visible),
    ].filter((alert): alert is DashboardAlert => alert !== null),
  };
};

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
  ...(model.quotePendingVisible
    ? [
        {
          label: '报价审批待办',
          value: model.quotePendingUnavailable ? '—' : String(model.quotePending),
        },
      ]
    : []),
  { label: '未读 / 异常', value: `${String(model.unread)} / ${String(model.failed)}` },
];
