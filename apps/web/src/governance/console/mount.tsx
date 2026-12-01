import { signal } from '@preact/signals';
import { TenantSettingsAppendix } from './tenant-settings-appendix';
import { h, render } from 'preact';
import '@kingturf/ui/tokens.css';
import '@kingturf/ui/components.css';
import './console.css';
import { IdentityConsolePage } from './identity-page';
import { OrganizationConsolePage } from './organization-page';
import { AuditConsolePage } from './audit-page';
import { configConsoleFor } from './config-specs';
import type { ConsolePorts } from './ports';

// UI-M2：按宿主路由选择控制台页面并挂载（页面工厂闭包持有各自 signal 状态）。
const PAGE_BY_ROUTE: Readonly<Record<string, (ports: ConsolePorts) => preact.ComponentType>> = {
  'governance/settings': TenantSettingsAppendix,
  'governance/events': (ports) => {
    const path = '/api/v1/operations/events';
    const counts = signal(
      ports.views().find((v) => v.path === path)?.value as Record<string, number> | undefined,
    );
    const error = signal(ports.viewError(path) ?? '');
    async function refresh() {
      try {
        counts.value = (await ports.fetchRecord(path)) as Record<string, number>;
        error.value = '';
      } catch {
        error.value = '事件计数读取失败，请重试';
      }
    }
    return () => (
      <section>
        <h2>事件投递状态</h2>
        {error.value ? (
          <p role="alert">{error.value}</p>
        ) : (
          <dl>
            {Object.entries(counts.value ?? {}).map(([state, n]) => (
              <div>
                <dt>{state}</dt>
                <dd>{n}</dd>
              </div>
            ))}
            {Object.keys(counts.value ?? {}).length === 0 && '暂无事件'}
          </dl>
        )}
        <button
          class="secondary compact"
          type="button"
          onClick={() => {
            void refresh();
          }}
        >
          重新读取
        </button>
      </section>
    );
  },
  'governance/identity': IdentityConsolePage,
  'governance/organization': OrganizationConsolePage,
  'governance/audit': AuditConsolePage,
};

export function mountGovernanceConsole(host: HTMLElement, ports: ConsolePorts): void {
  const configFactory = configConsoleFor(ports.route);
  if (configFactory) {
    const Page = configFactory(ports);
    render(<Page />, host);
    return;
  }
  const factory = PAGE_BY_ROUTE[ports.route];
  if (!factory) return;
  const Page = factory(ports);
  render(h(Page, {}), host);
}
