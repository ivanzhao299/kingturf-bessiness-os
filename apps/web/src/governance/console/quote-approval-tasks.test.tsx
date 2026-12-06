import { describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import type { ComponentType } from 'preact';
import { installGlobalTestDom, type TestElement } from '../../../test/fixtures/preact-dom';
import { configConsoleFor } from './config-specs';
import type { ConsolePorts } from './ports';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const mount = (permissions: readonly string[], fetchPage = vi.fn()) => {
  const ports: ConsolePorts = {
    route: 'governance/tasks',
    permissions: new Set(permissions),
    views: () => [],
    loaded: () => false,
    viewError: () => undefined,
    initialView: () => ({ items: [], nextCursor: null }),
    fetchPage: fetchPage as ConsolePorts['fetchPage'],
    fetchRecord: vi.fn().mockResolvedValue({}),
    refresh: vi.fn().mockResolvedValue(undefined),
    submit: vi.fn().mockResolvedValue(undefined),
  };
  const page = configConsoleFor('governance/tasks');
  if (!page) throw new Error('task console should exist');
  const host = installGlobalTestDom().document.createElement('div');
  render(h(page(ports) as ComponentType, {}), host);
  return { host, fetchPage };
};

describe('unified quote approval task entry', () => {
  it('shows exact revision deep links and keeps quote detail fields out of the task summary', async () => {
    const fetchPage = vi.fn().mockResolvedValue({
      items: [
        {
          id: 'revision/1',
          quoteNumber: 'Q-1',
          revision: 4,
          status: 'PENDING_APPROVAL',
          customerName: 'should not render',
          total: '9999',
        },
      ],
      nextCursor: null,
      total: 1,
    });
    const { host } = mount(['quote:approve', 'quote:read'], fetchPage);
    await flush();
    expect(host.textContent).toContain('Q-1 · 第 4 版 · PENDING_APPROVAL');
    expect(host.textContent).not.toContain('should not render');
    expect(
      (host.querySelector('[data-testid="kt-my-work-open-quote"]') as TestElement).getAttribute(
        'href',
      ),
    ).toBe('#/quotes?approval=revision%2F1');
    expect(fetchPage).toHaveBeenCalledWith(
      '/api/v1/quote-approval-tasks',
      expect.objectContaining({ limit: '20', view: 'summary' }),
    );
  });

  it('shows a minimal task but no quote link when the approver lacks quote:read', async () => {
    const fetchPage = vi.fn().mockResolvedValue({
      items: [{ id: 'revision-2', quoteNumber: 'Q-2', revision: 2, status: 'DRAFT' }],
      nextCursor: null,
      total: 1,
    });
    const { host } = mount(['quote:approve'], fetchPage);
    await flush();
    expect(host.textContent).toContain('没有报价详情读取权限');
    expect(host.textContent).toContain('Q-2 · 第 2 版 · DRAFT');
    expect(host.querySelector('[data-testid="kt-my-work-open-quote"]')).toBeNull();
  });

  it('keeps workflow-only tasks isolated from the quote source', async () => {
    const fetchPage = vi.fn().mockResolvedValue({ items: [], nextCursor: null });
    const { host } = mount(['workflow:decide'], fetchPage);
    await flush();
    expect(host.textContent).not.toContain('报价审批');
    expect(host.querySelector('.console-filters')).not.toBeNull();
    expect(fetchPage).not.toHaveBeenCalledWith('/api/v1/quote-approval-tasks', expect.anything());
  });

  it('shows both task sources separately without requiring workflow permission for quote tasks', async () => {
    const fetchPage = vi.fn().mockResolvedValue({
      items: [{ id: 'r1', quoteNumber: 'Q-1', revision: 1, status: 'DRAFT' }],
      nextCursor: null,
      total: 1,
    });
    const { host } = mount(['workflow:decide', 'quote:approve', 'quote:read'], fetchPage);
    await flush();
    expect(host.querySelector('.console-filters')).not.toBeNull();
    expect(host.querySelector('[data-testid="kt-my-work-quotes"]')).not.toBeNull();
    expect(fetchPage).toHaveBeenCalledWith(
      '/api/v1/quote-approval-tasks',
      expect.objectContaining({ limit: '20', view: 'summary' }),
    );
  });

  it('supports cursor paging, total and an isolated source read failure', async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({
        items: [{ id: 'r1', quoteNumber: 'Q-1', revision: 1 }],
        nextCursor: 'r1',
        total: 2,
      })
      .mockResolvedValueOnce({
        items: [{ id: 'r2', quoteNumber: 'Q-2', revision: 1 }],
        nextCursor: null,
        total: 2,
      });
    const { host } = mount(['quote:approve', 'quote:read'], fetchPage);
    await flush();
    expect(host.textContent).toContain('2 条');
    const more = host.querySelector('[data-testid="kt-my-work-quotes-more"]') as TestElement;
    more.click();
    await flush();
    expect(host.textContent).toContain('Q-2');
    expect(fetchPage).toHaveBeenLastCalledWith(
      '/api/v1/quote-approval-tasks',
      expect.objectContaining({ cursor: 'r1', view: 'summary' }),
    );

    const failed = mount(['quote:approve'], vi.fn().mockRejectedValue(new Error('source denied')));
    await flush();
    expect(failed.host.querySelector('[role="alert"]')?.textContent).toContain('source denied');
    expect(failed.host.textContent).toContain('重试');
  });
});
