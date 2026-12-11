import { describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import {
  installGlobalTestDom,
  type TestElement,
  expectTestElements,
} from '../../../test/fixtures/preact-dom';
import { QuoteApprovalQueue } from './quote-approval-queue';
import type { QuoteRow } from './quote-ports';

const mount = (props: Parameters<typeof QuoteApprovalQueue>[0]): TestElement => {
  const host = installGlobalTestDom().document.createElement('div');
  render(h(QuoteApprovalQueue, props), host);
  return host;
};

describe('QuoteApprovalQueue', () => {
  const task: QuoteRow = {
    id: 'revision-1',
    quoteNumber: 'Q-1',
    revision: 3,
    status: 'PENDING_APPROVAL',
    customerName: 'Demo customer',
    currency: 'CNY',
    total: '1000',
  };

  it('is absent without permission and opens the exact quote revision for approvers', () => {
    const onOpen = vi.fn();
    const base = {
      tasks: [task],
      total: 1,
      nextCursor: null,
      query: '',
      error: '',
      loading: false,
      textValue: (value: unknown, fallback = '') =>
        typeof value === 'string' || typeof value === 'number' ? String(value) : fallback,
      onQuery: vi.fn(),
      onSearch: vi.fn(),
      onMore: vi.fn(),
      onOpen,
    };
    expect(
      mount({ ...base, canApprove: false }).querySelector(
        '[data-testid="kt-quote-approval-queue"]',
      ),
    ).toBeNull();
    const host = mount({ ...base, canApprove: true });
    expect(host.textContent).toContain('Q-1 · 第 3 版');
    expect(host.textContent).toContain('Demo customer');
    (host.querySelector('[data-testid="kt-quote-approval-open"]') as TestElement).click();
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(task);
  });

  it('shows source failures distinctly and keeps retry/search and cursor actions explicit', () => {
    const onSearch = vi.fn();
    const onMore = vi.fn();
    const props = {
      canApprove: true,
      tasks: [task],
      total: 2,
      nextCursor: 'revision-1',
      query: '',
      error: '该报价审批已处理或当前账号无权查看来源。',
      loading: false,
      textValue: (value: unknown, fallback = '') =>
        typeof value === 'string' || typeof value === 'number' ? String(value) : fallback,
      onQuery: vi.fn(),
      onSearch,
      onMore,
      onOpen: vi.fn(),
    };
    const host = mount(props);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('当前账号无权查看来源');
    const buttons = expectTestElements(host.querySelectorAll('button'));
    buttons.find((button) => button.textContent === '查询')?.click();
    buttons.find((button) => button.textContent === '加载更多待办')?.click();
    expect(onSearch).toHaveBeenCalledOnce();
    expect(onMore).toHaveBeenCalledOnce();
    expect(mount({ ...props, tasks: [], nextCursor: null, error: '' }).textContent).toContain(
      '当前没有待我处理的报价审批',
    );
  });
});
