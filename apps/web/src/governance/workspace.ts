import { el } from '../dom';
import { APP_ROUTE_LABELS, type AppRoute } from '../shared/navigation';
import type { GovernanceController, GovernanceView } from './controller';
import { governanceRoutes, visibleGovernanceSurfaces } from './surfaces';
import { managementGroups } from './menu';
import type { GovernanceWorkspacePorts } from './workspace-types';
import { governancePage } from './presentation';
import { dashboardMetrics, dashboardModel } from './dashboard-model';
import { upgradeGovernanceDashboard } from './dashboard-upgrade';

function routeLink(route: AppRoute, label: string, suffix = '') {
  const link = el('a', 'gov-card-link', label);
  link.setAttribute('href', '#/' + route + suffix);
  link.setAttribute('aria-label', '进入' + label);
  return link;
}
function taskSummary(view: GovernanceView | undefined) {
  if (!view || view.error) return '待办数量暂不可用';
  const page = governancePage(view.value);
  return '我的待办 ' + String(page.items.length) + (page.nextCursor ? ' 条以上' : ' 条');
}

export function createGovernanceWorkspace(
  _ports: Pick<GovernanceWorkspacePorts, 'replaceRouteView'>,
) {
  void _ports;
  return (controller: GovernanceController): HTMLElement => {
    const workspace = el('section', 'governance-workspace');
    workspace.setAttribute('data-route-view', 'governance');
    const available = new Set(governanceRoutes(controller.permissions));
    const grid = el('section', 'governance-grid');
    workspace.append(el('h2', '', '治理工作台'));
    const metricHost = el('section', 'governance-metrics');
    for (const { label, value } of dashboardMetrics(
      dashboardModel(controller.views, visibleGovernanceSurfaces(controller.permissions)),
    )) {
      const metric = el('article', 'metric');
      metric.append(el('span', '', label), el('strong', '', value));
      metricHost.append(metric);
    }
    workspace.append(metricHost);
    // Let the route host attach this element before the lazy Preact chunk checks isConnected.
    queueMicrotask(() => {
      upgradeGovernanceDashboard(workspace, controller);
    });
    const summary = el('div', 'action-bar');
    if (available.has('governance/tasks'))
      summary.append(
        routeLink(
          'governance/tasks',
          taskSummary(controller.views.find((v) => v.path === '/api/v1/workflow-tasks')),
        ),
      );
    if (available.has('governance/notifications')) {
      const source = controller.views.find((v) => v.path === '/api/v1/notifications/unread-count');
      const value = (source?.value as { count?: number } | null)?.count;
      summary.append(
        routeLink(
          'governance/notifications',
          typeof value === 'number' ? '未读通知 ' + String(value) + ' 条' : '未读数暂不可用',
          '?unread=true',
        ),
      );
    }
    workspace.append(summary);
    for (const group of managementGroups) {
      const routes = group.routes.filter((r) => available.has(r));
      if (!routes.length) continue;
      const card = el('article', 'governance-card');
      card.append(el('h3', '', group.title));
      for (const route of routes) {
        card.append(routeLink(route, APP_ROUTE_LABELS[route]));
        const paths = visibleGovernanceSurfaces(controller.permissions)
          .filter((s) => s.route === route)
          .flatMap((s) => s.paths);
        const failed = controller.views.filter((v) => v.error && paths.includes(v.path));
        if (failed.length)
          card.append(
            el(
              'p',
              'risk-note',
              APP_ROUTE_LABELS[route] + '有 ' + String(failed.length) + ' 个读取异常',
            ),
          );
      }
      grid.append(card);
    }
    workspace.append(grid);
    return workspace;
  };
}
