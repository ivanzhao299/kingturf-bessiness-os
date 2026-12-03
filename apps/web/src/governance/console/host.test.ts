import { afterEach, describe, expect, it, vi } from 'vitest';
import { installGlobalTestDom } from '../../../test/fixtures/preact-dom';
import type { GovernanceController } from '../controller';
import { createGovernanceConsoleHost } from './host';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('governance console host readiness', () => {
  it('shows a loading status without interactive controls until route surfaces settle', () => {
    installGlobalTestDom();
    const controller = {
      permissions: new Set(['employee:read']),
      views: [],
    } as unknown as GovernanceController;

    const host = createGovernanceConsoleHost('governance/organization', controller);

    expect(host.getAttribute('data-governance-ready')).toBe('false');
    expect(host.getAttribute('data-governance-mount-state')).toBe('loading');
    expect(host.querySelector('[role="status"]')?.textContent).toBe('正在读取页面数据…');
    expect(host.querySelector('input[type="search"]')).toBeNull();
  });
});
