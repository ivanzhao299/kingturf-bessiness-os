import { el } from '../dom';
import { APP_ROUTE_LABELS, type AppRoute } from '../shared/navigation';
import type { GovernanceController } from './controller';
import { governanceRoutes, visibleGovernanceSurfaces } from './surfaces';
import { managementGroups } from './menu';
import type { GovernanceWorkspacePorts } from './workspace-types';
import { createGovernanceHeading } from './workspace-heading';
import { upgradeGovernanceDashboard } from './dashboard-upgrade';

function routeLink(route: AppRoute, label: string, suffix = '') {
  const link = el('a', 'gov-card-link', label);
  link.setAttribute('href', '#/' + route + suffix);
  link.setAttribute('aria-label', '进入' + label);
  return link;
}

function taskSourceSummary(controller: GovernanceController, quoteSource: boolean): string {
  const label = quoteSource ? '报价审批待办' : '工作流待办';
  const path = quoteSource ? '/api/v1/quote-approval-tasks' : '/api/v1/workflow-tasks';
  const view = controller.views.find((item) => item.path === path);
  if (!view || view.error) return `${label}数量暂不可用`;
  const record =
    typeof view.value === 'object' && view.value !== null
      ? (view.value as { items?: unknown[]; nextCursor?: string | null; total?: number })
      : {};
  const count =
    quoteSource && typeof record.total === 'number'
      ? record.total
      : Array.isArray(record.items)
        ? record.items.length
        : 0;
  const more = !quoteSource && record.nextCursor !== null && record.nextCursor !== undefined;
  return `${label} ${more ? '至少 ' : ''}${String(count)} 条`;
}

export function createGovernanceWorkspace(
  _ports: Pick<GovernanceWorkspacePorts, 'replaceRouteView'>,
): (controller: GovernanceController) => HTMLElement;
export function createGovernanceWorkspace() {
  return (controller: GovernanceController): HTMLElement => {
    const { workspace, visible } = createGovernanceHeading(controller);
    // Defer until the route host attaches the workspace; the lazy upgrade checks isConnected.
    queueMicrotask(() => {
      upgradeGovernanceDashboard(workspace, controller);
    });
    const available = new Set(governanceRoutes(controller.permissions));
    const grid = el('section', 'governance-grid');
    const summary = el('div', 'action-bar');
    for (const source of visible.filter(
      (surface) => surface.id === 'tasks' || surface.id === 'quote-approval-tasks',
    )) {
      const quoteSource = source.id === 'quote-approval-tasks';
      summary.append(routeLink('governance/tasks', taskSourceSummary(controller, quoteSource)));
    }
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
