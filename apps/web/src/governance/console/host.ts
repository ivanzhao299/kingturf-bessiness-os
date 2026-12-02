import { el } from '../../dom';
import { appRouteFromHash, type AppRoute } from '../../shared/navigation';
import type { GovernanceController } from '../controller';
import { governanceRouteReadsComplete } from '../route-loading';
import { consolePorts } from './ports';

// UI-M2：governance 三页（identity/organization/audit）由 Preact 控制台渲染；
// 宿主为轻壳，渲染体经动态 import 独立 chunk（登录入口预算不受影响），浏览器 DOM
// 可用时挂载；node 行为测试经宿主直挂 double 渲染。
export const createGovernanceConsoleHost = (
  route: AppRoute,
  controller: GovernanceController,
): HTMLElement => {
  const section = el('section', 'governance-workspace governance-console');
  section.setAttribute('data-route-view', route);
  section.setAttribute('data-testid', `kt-console-${route.split('/')[1] ?? ''}`);
  const updateReadiness = (): boolean => {
    const ready = governanceRouteReadsComplete(controller.permissions, route, controller.views);
    section.setAttribute('data-governance-ready', String(ready));
    const loading = section.querySelector<HTMLElement>('[data-governance-loading]');
    if (ready) loading?.remove();
    else if (!loading) {
      const status = el('p', 'route-loading-status', '正在读取页面数据…');
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      status.dataset.governanceLoading = 'true';
      section.append(status);
    }
    return ready;
  };
  updateReadiness();
  const startMount = (): void => {
    section.setAttribute('data-governance-mount-state', 'loading');
    void import('./mount')
      .then(({ mountGovernanceConsole }) => {
        if (!section.isConnected) return;
        if (appRouteFromHash(globalThis.location.hash) !== route) {
          section.setAttribute('data-governance-mount-state', 'waiting');
          return;
        }
        if (!updateReadiness()) {
          section.setAttribute('data-governance-mount-state', 'waiting');
          return;
        }
        mountGovernanceConsole(section, consolePorts(controller, route));
        section.setAttribute('data-governance-mounted', 'true');
        section.setAttribute('data-governance-mount-state', 'mounted');
      })
      .catch(() => {
        if (!section.isConnected || appRouteFromHash(globalThis.location.hash) !== route) {
          section.setAttribute('data-governance-mount-state', 'waiting');
          return;
        }
        const error = el('p', 'console-error', '页面加载失败，请重试。');
        error.setAttribute('role', 'alert');
        const retry = el('button', 'secondary compact', '重试');
        retry.type = 'button';
        retry.addEventListener('click', startMount);
        section.replaceChildren(error, retry);
        section.setAttribute('data-governance-mount-state', 'error');
      });
  };
  startMount();
  return section;
};
