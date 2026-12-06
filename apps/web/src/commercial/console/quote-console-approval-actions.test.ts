import { signal } from '@preact/signals';
import { describe, expect, it, vi } from 'vitest';
import { createQuoteApprovalActions } from './quote-console-approval-actions';
import type { QuoteConsolePorts } from './quote-ports';

const setup = (loadQuoteRevision: NonNullable<QuoteConsolePorts['loadQuoteRevision']>) => {
  const state = {
    selected: signal<Record<string, unknown> | null>(null),
    activeForm: signal<'create' | 'revise' | 'approve' | 'issue' | null>(null),
    submitError: signal(''),
    notice: signal(''),
    tasks: signal<readonly Record<string, unknown>[]>([]),
    total: signal(0),
    nextCursor: signal<string | null>(null),
    query: signal(''),
    error: signal(''),
    loading: signal(false),
  };
  const ports = {
    permissions: new Set(['quote:approve', 'quote:read']),
    loadQuoteRevision,
    textValue: (value: unknown, fallback = '') =>
      typeof value === 'string' || typeof value === 'number' ? String(value) : fallback,
    loadApprovalTasks: vi.fn(),
  } as unknown as QuoteConsolePorts;
  return { state, ...createQuoteApprovalActions(ports, state) };
};

describe('quote approval task detail handoff', () => {
  const summary = {
    id: 'revision-1',
    quoteNumber: 'Q-1',
    revision: 3,
    status: 'PENDING_APPROVAL',
  };

  it('loads exact quote:read detail and only then opens the original approval form', async () => {
    const read = vi.fn().mockResolvedValue({
      ...summary,
      quoteId: 'quote-1',
      approvalRequired: true,
      currency: 'CNY',
      total: '1000',
      lines: [{ description: 'Turf', total: '1000' }],
    });
    const { state, openApprovalTask } = setup(read);
    await openApprovalTask(summary);
    expect(read).toHaveBeenCalledExactlyOnceWith('revision-1');
    expect(state.selected.value).toMatchObject({ id: 'revision-1', total: '1000' });
    expect(state.activeForm.value).toBe('approve');
    expect(state.error.value).toBe('');
  });

  it('fails closed for stale/mismatched detail and never opens the approval form', async () => {
    const read = vi.fn().mockResolvedValue({ ...summary, id: 'another-revision' });
    const { state, openApprovalTask } = setup(read);
    await openApprovalTask(summary);
    expect(state.selected.value).toBeNull();
    expect(state.activeForm.value).toBeNull();
    expect(state.error.value).toContain('任务已变化');
  });

  it('reports authorized detail unavailable and does not open approval when read fails', async () => {
    const { state, openApprovalTask } = setup(vi.fn().mockRejectedValue(new Error('403')));
    await openApprovalTask(summary);
    expect(state.selected.value).toBeNull();
    expect(state.activeForm.value).toBeNull();
    expect(state.error.value).toContain('审批表单未打开');
  });

  it('does not open approval when quote:read omits the required decision context', async () => {
    const { state, openApprovalTask } = setup(
      vi.fn().mockResolvedValue({
        ...summary,
        approvalRequired: true,
        currency: 'CNY',
      }),
    );
    await openApprovalTask(summary);
    expect(state.selected.value).toBeNull();
    expect(state.activeForm.value).toBeNull();
    expect(state.error.value).toContain('授权字段不足');
  });
});
