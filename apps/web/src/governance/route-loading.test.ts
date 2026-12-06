import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GovernanceController, GovernanceView } from './controller';
import {
  governanceInitialSurfaces,
  governanceRouteReadsComplete,
  installGovernanceRouteLoading,
  mountGovernanceViews,
} from './route-loading';

afterEach(() => {
  vi.unstubAllGlobals();
});

type TestHost = { dataset: Record<string, string>; searchValue?: string };

describe('governance route read readiness', () => {
  it('loads only the authorized task source in the governance overview', () => {
    expect(
      governanceInitialSurfaces(new Set(['quote:approve']), '#/governance').flatMap(
        (surface) => surface.paths,
      ),
    ).toEqual(['/api/v1/quote-approval-tasks']);
    expect(
      governanceInitialSurfaces(new Set(['workflow:decide']), '#/governance').flatMap(
        (surface) => surface.paths,
      ),
    ).toEqual(['/api/v1/workflow-tasks']);
  });

  it('loads a governance hash that became active before the shell installed its listeners', async () => {
    const state = { permissions: new Set(['employee:read']), views: [] as GovernanceView[] };
    const load = vi.fn(() => {
      state.views.push({ path: '/api/v1/employees', value: [] });
      return Promise.resolve();
    });
    const controller = { ...state, load } as unknown as GovernanceController;
    const queryWorkspace = vi.fn(() => null);
    const host = {
      dataset: { governanceMountState: 'waiting' },
      querySelector: queryWorkspace,
    } as unknown as HTMLElement;
    const replaceRouteView = vi.fn();
    const shell = { querySelector: () => ({ append: vi.fn() }) } as unknown as HTMLElement;
    vi.stubGlobal('location', { hash: '#/governance/organization' });
    vi.stubGlobal('document', { querySelector: () => host });
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('removeEventListener', vi.fn());

    mountGovernanceViews(shell, controller, {
      replaceRouteView,
      governanceWorkspace: () => host,
      governanceSubpage: () => host,
      onDispose: vi.fn(),
    });

    await vi.waitFor(() => {
      expect(load).toHaveBeenCalledOnce();
      expect(replaceRouteView).toHaveBeenCalledWith(host, host);
    });
    await vi.waitFor(() => {
      expect(queryWorkspace).toHaveBeenCalledWith('.governance-metrics');
    });
  });

  it('waits only for permission-filtered route paths and treats read errors as settled', () => {
    const employeePermissions = new Set(['employee:read']);
    expect(governanceRouteReadsComplete(employeePermissions, 'governance/organization', [])).toBe(
      false,
    );
    expect(
      governanceRouteReadsComplete(employeePermissions, 'governance/organization', [
        { path: '/api/v1/employees', value: null, error: 'employee read denied' },
      ]),
    ).toBe(true);
    expect(
      governanceRouteReadsComplete(
        new Set(['employee:read', 'organization:read']),
        'governance/organization',
        [{ path: '/api/v1/employees', value: [] }],
      ),
    ).toBe(false);
  });

  it('coalesces concurrent route loads and does not replace a ready host with active search state', async () => {
    let resolveLoad: (() => void) | undefined;
    const waitingForLoad = new Promise<void>((resolve) => {
      resolveLoad = resolve;
    });
    const state: { permissions: Set<string>; views: GovernanceView[] } = {
      permissions: new Set(['employee:read']),
      views: [],
    };
    const load = vi.fn(async () => {
      await waitingForLoad;
      state.views = [{ path: '/api/v1/employees', value: [] }];
    });
    const controller = { ...state, load } as unknown as GovernanceController;
    Object.defineProperty(controller, 'views', {
      get: () => state.views,
      set: (views: GovernanceView[]) => {
        state.views = views;
      },
    });
    let host: TestHost = { dataset: { governanceReady: 'false' } };
    const replacement = {
      dataset: {
        governanceReady: 'true',
        governanceMounted: 'true',
        governanceMountState: 'mounted',
      },
    } as unknown as HTMLElement;
    const replaceRouteView = vi.fn(() => {
      host = replacement as unknown as TestHost;
    });
    vi.stubGlobal('location', { hash: '#/governance/organization' });
    vi.stubGlobal('document', {
      querySelector: () => host as unknown as HTMLElement,
    });
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('removeEventListener', vi.fn());

    const loading = installGovernanceRouteLoading(controller, {
      replaceRouteView,
      governanceWorkspace: () => ({}) as HTMLElement,
      governanceSubpage: () => replacement,
    });
    const first = loading.ensure('governance/organization');
    const second = loading.ensure('governance/organization');
    expect(load).toHaveBeenCalledTimes(1);
    resolveLoad?.();
    await Promise.all([first, second]);

    expect(replaceRouteView).toHaveBeenCalledTimes(1);
    host.searchValue = '员工编号';
    await loading.ensure('governance/organization');
    expect(replaceRouteView).toHaveBeenCalledTimes(1);
    expect(host.searchValue).toBe('员工编号');
    loading.dispose();
  });

  it('retries replacing a ready host whose console has not mounted', async () => {
    const state = {
      permissions: new Set(['employee:read']),
      views: [{ path: '/api/v1/employees', value: [] }] as GovernanceView[],
    };
    const load = vi.fn();
    const controller = { ...state, load } as unknown as GovernanceController;
    const currentHost = {
      dataset: { governanceReady: 'true', governanceMountState: 'error' },
    } as unknown as HTMLElement;
    const replacement = {
      dataset: { governanceReady: 'true', governanceMountState: 'loading' },
    } as unknown as HTMLElement;
    const replaceRouteView = vi.fn();
    vi.stubGlobal('location', { hash: '#/governance/organization' });
    vi.stubGlobal('document', { querySelector: () => currentHost });
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('removeEventListener', vi.fn());
    const loading = installGovernanceRouteLoading(controller, {
      replaceRouteView,
      governanceWorkspace: () => ({}) as HTMLElement,
      governanceSubpage: () => replacement,
    });

    await loading.ensure('governance/organization');

    expect(load).not.toHaveBeenCalled();
    expect(replaceRouteView).toHaveBeenCalledWith(currentHost, replacement);
    loading.dispose();
  });

  it('leaves an in-flight console mount alone but can retry it after mount failure', async () => {
    const state = {
      permissions: new Set(['employee:read']),
      views: [{ path: '/api/v1/employees', value: [] }] as GovernanceView[],
    };
    const load = vi.fn();
    const controller = { ...state, load } as unknown as GovernanceController;
    let host = {
      dataset: { governanceReady: 'true', governanceMountState: 'loading' },
    } as unknown as HTMLElement;
    const replacement = {
      dataset: { governanceReady: 'true', governanceMountState: 'loading' },
    } as unknown as HTMLElement;
    const replaceRouteView = vi.fn((_current: HTMLElement, next: HTMLElement) => {
      host = next;
    });
    vi.stubGlobal('location', { hash: '#/governance/organization' });
    vi.stubGlobal('document', { querySelector: () => host });
    vi.stubGlobal('addEventListener', vi.fn());
    vi.stubGlobal('removeEventListener', vi.fn());
    const loading = installGovernanceRouteLoading(controller, {
      replaceRouteView,
      governanceWorkspace: () => ({}) as HTMLElement,
      governanceSubpage: () => replacement,
    });

    await loading.ensure('governance/organization');
    expect(replaceRouteView).not.toHaveBeenCalled();
    const failedHost = {
      dataset: { governanceReady: 'true', governanceMountState: 'error' },
    } as unknown as HTMLElement;
    host = failedHost;
    await loading.ensure('governance/organization');

    expect(replaceRouteView).toHaveBeenCalledTimes(1);
    expect(replaceRouteView).toHaveBeenCalledWith(failedHost, replacement);
    loading.dispose();
  });
});
