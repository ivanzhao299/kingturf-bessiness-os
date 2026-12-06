import { signal } from '@preact/signals';
import { describe, expect, it, vi } from 'vitest';
import { createQuoteApprovalActions } from './quote-console-approval-actions';
import type { QuoteConsolePorts } from './quote-ports';

const setup = (
  loadQuoteRevision: NonNullable<QuoteConsolePorts['loadQuoteRevision']>,
  loadTasks: NonNullable<QuoteConsolePorts['loadApprovalTasks']> = vi.fn(),
) => {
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
    loadApprovalTasks: loadTasks,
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

  it('keeps the latest exact-detail intent when older reads finish afterward', async () => {
    let resolveOld!: (value: Record<string, unknown>) => void;
    let resolveLatest!: (value: Record<string, unknown>) => void;
    const read = vi.fn(
      (revisionId: string) =>
        new Promise<Record<string, unknown>>((resolve) => {
          if (revisionId === 'revision-old') resolveOld = resolve;
          else resolveLatest = resolve;
        }),
    );
    const { state, openApprovalTask } = setup(read);
    const oldRead = openApprovalTask({ ...summary, id: 'revision-old' });
    const latestRead = openApprovalTask({ ...summary, id: 'revision-latest' });
    resolveLatest({
      ...summary,
      id: 'revision-latest',
      quoteId: 'quote-latest',
      approvalRequired: true,
      currency: 'CNY',
      total: '2000',
      lines: [{ description: 'Latest turf', total: '2000' }],
    });
    await latestRead;
    resolveOld({
      ...summary,
      id: 'revision-old',
      quoteId: 'quote-old',
      approvalRequired: true,
      currency: 'CNY',
      total: '1000',
      lines: [{ description: 'Old turf', total: '1000' }],
    });
    await oldRead;
    expect(state.selected.value).toMatchObject({ id: 'revision-latest', quoteId: 'quote-latest' });
    expect(state.activeForm.value).toBe('approve');
    expect(state.error.value).toBe('');
  });

  it('ignores an older deep-link task page after a newer requested revision wins', async () => {
    let resolveOld!: (value: {
      items: Record<string, unknown>[];
      total: number;
      nextCursor: null;
    }) => void;
    let resolveLatest!: (value: {
      items: Record<string, unknown>[];
      total: number;
      nextCursor: null;
    }) => void;
    const loadTasks = vi.fn(
      ({ query }: Readonly<{ query?: string }>) =>
        new Promise<{ items: Record<string, unknown>[]; total: number; nextCursor: null }>(
          (resolve) => {
            if (query === 'revision-old') resolveOld = resolve;
            else resolveLatest = resolve;
          },
        ),
    );
    const read = vi.fn((revisionId: string) =>
      Promise.resolve({
        ...summary,
        id: revisionId,
        quoteNumber: revisionId,
        quoteId: `quote-${revisionId}`,
        approvalRequired: true,
        currency: 'CNY',
        total: '1000',
        lines: [{ description: 'Turf', total: '1000' }],
      }),
    );
    const { state, loadApprovalTasks } = setup(read, loadTasks);
    const oldPage = loadApprovalTasks(false, 'revision-old');
    const latestPage = loadApprovalTasks(false, 'revision-latest');
    resolveLatest({
      items: [{ ...summary, id: 'revision-latest', quoteNumber: 'revision-latest' }],
      total: 1,
      nextCursor: null,
    });
    await latestPage;
    resolveOld({
      items: [{ ...summary, id: 'revision-old', quoteNumber: 'revision-old' }],
      total: 1,
      nextCursor: null,
    });
    await oldPage;
    expect(read).toHaveBeenCalledExactlyOnceWith('revision-latest');
    expect(state.tasks.value.map((task) => task.id)).toEqual(['revision-latest']);
    expect(state.selected.value).toMatchObject({ id: 'revision-latest' });
    expect(state.error.value).toBe('');
  });
});
