import { appRouteFromHash, type AppRoute } from '../shared/navigation';
import { upgradeGovernanceDashboard } from './dashboard-upgrade';
import type { GovernanceController, GovernanceView } from './controller';
import {
  GOVERNANCE_ROUTE_ORDER,
  governanceSurfacesForRoute,
  visibleGovernanceSurfaces,
  type GovernanceSurface,
} from './surfaces';

type RouteLoadingPorts = Readonly<{
  replaceRouteView: (current: HTMLElement, replacement: HTMLElement) => void;
  governanceWorkspace: (controller: GovernanceController) => HTMLElement;
  governanceSubpage: (controller: GovernanceController, route: AppRoute) => HTMLElement;
}>;

export const isGovernanceRoute = (route: AppRoute): boolean =>
  route === 'governance' || (GOVERNANCE_ROUTE_ORDER as readonly string[]).includes(route);

const surfacesForGovernanceRoute = (
  permissions: ReadonlySet<string>,
  route: AppRoute,
): readonly GovernanceSurface[] =>
  route === 'governance'
    ? visibleGovernanceSurfaces(permissions)
        .filter(
          (s) =>
            s.id === 'tasks' ||
            s.id === 'quote-approval-tasks' ||
            s.id === 'notifications',
        )
        .map((s) =>
          s.id === 'notifications' ? { ...s, paths: ['/api/v1/notifications/unread-count'] } : s,
        )
    : governanceSurfacesForRoute(visibleGovernanceSurfaces(permissions), route);

// A route is ready once every permission-filtered source has settled. Presence in views is the
// completion marker; failed reads are represented by a view with `error` and must reach the page
// so its existing error/retry UI can render instead of leaving an endless loading skeleton.
export const governanceRouteReadsComplete = (
  permissions: ReadonlySet<string>,
  route: AppRoute,
  views: readonly GovernanceView[],
): boolean => {
  const loadedPaths = new Set(views.map((view) => view.path));
  return surfacesForGovernanceRoute(permissions, route)
    .flatMap((surface) => surface.paths)
    .every((path) => loadedPaths.has(path));
};

// B1 初始加载范围：深链子路由只拉所需面；概览仅读取个人待办与通知计数。
export const governanceInitialSurfaces = (
  permissions: ReadonlySet<string>,
  hash: string,
): readonly GovernanceSurface[] => {
  const route = appRouteFromHash(hash);
  return isGovernanceRoute(route) ? surfacesForGovernanceRoute(permissions, route) : [];
};

// 进入治理路由时按需补拉未加载的 surface，并原位重建该路由的视图元素。
export function installGovernanceRouteLoading(
  controller: GovernanceController,
  ports: RouteLoadingPorts,
) {
  const inFlight = new Map<AppRoute, Promise<void>>();
  let disposed = false;
  const loaded = (surface: GovernanceSurface): boolean =>
    surface.paths.every((path) => controller.views.some((view) => view.path === path));
  const rebuild = (route: AppRoute): HTMLElement =>
    route === 'governance'
      ? ports.governanceWorkspace(controller)
      : ports.governanceSubpage(controller, route);
  const ensure = async (route: AppRoute): Promise<void> => {
    const missing = surfacesForGovernanceRoute(controller.permissions, route).filter(
      (surface) => !loaded(surface),
    );
    let pending = inFlight.get(route);
    if (!pending) {
      pending =
        route === 'governance'
          ? controller.load(surfacesForGovernanceRoute(controller.permissions, route))
          : missing.length
            ? controller.load(missing)
            : Promise.resolve();
      inFlight.set(route, pending);
    }
    try {
      await pending;
    } finally {
      if (inFlight.get(route) === pending) inFlight.delete(route);
    }
    if (disposed || appRouteFromHash(globalThis.location.hash) !== route) return;
    const host = globalThis.document.querySelector<HTMLElement>(`[data-route-view="${route}"]`);
    const stillMissing = surfacesForGovernanceRoute(controller.permissions, route).some(
      (surface) => !loaded(surface),
    );
    if (stillMissing) return;
    const forceRefresh = route === 'governance' || route === 'governance/notifications';
    // A prior concurrent ensure may already have replaced the loading host. Do not replace a
    // ready subpage again: the console owns transient state such as an in-progress search query.
    const hostMounted = host?.dataset.governanceMounted === 'true';
    const mountPending = host?.dataset.governanceMountState === 'loading';
    if (host && (forceRefresh || (!hostMounted && !mountPending))) {
      const replacement = rebuild(route);
      ports.replaceRouteView(host, replacement);
      if (route === 'governance') upgradeGovernanceDashboard(replacement, controller);
    }
  };
  const onHashChange = (): void => {
    const route = appRouteFromHash(globalThis.location.hash);
    if (isGovernanceRoute(route)) void ensure(route);
  };
  globalThis.addEventListener('hashchange', onHashChange);
  return {
    ensure,
    dispose: (): void => {
      disposed = true;
      globalThis.removeEventListener('hashchange', onHashChange);
    },
  };
}

// B1 挂载：概览 + 全部子路由元素一次入壳，并安装按需加载监听（随会话销毁）。
export function mountGovernanceViews(
  shell: HTMLElement,
  controller: GovernanceController | null,
  ports: RouteLoadingPorts & Readonly<{ onDispose: (dispose: () => void) => void }>,
): void {
  if (!controller) return;
  const workspace = ports.governanceWorkspace(controller);
  shell
    .querySelector<HTMLElement>('.workspace')
    ?.append(
      workspace,
      ...GOVERNANCE_ROUTE_ORDER.map((route) => ports.governanceSubpage(controller, route)),
    );
  upgradeGovernanceDashboard(workspace, controller);
  const loading = installGovernanceRouteLoading(controller, ports);
  ports.onDispose(loading.dispose);
  // A deep link can change while login is loading the shell, before its hash listener exists.
  const route = appRouteFromHash(globalThis.location.hash);
  if (
    isGovernanceRoute(route) &&
    !governanceRouteReadsComplete(controller.permissions, route, controller.views)
  )
    void loading.ensure(route);
}
