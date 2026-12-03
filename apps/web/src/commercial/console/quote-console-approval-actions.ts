import type { Signal } from '@preact/signals';
import type { QuoteConsolePorts, QuoteRow } from './quote-ports';
import { failureMessage } from '../../shared/api-error-message';

type ApprovalSignals = Readonly<{
  selected: Signal<QuoteRow | null>;
  activeForm: Signal<'create' | 'revise' | 'approve' | 'issue' | null>;
  submitError: Signal<string>;
  notice: Signal<string>;
  tasks: Signal<readonly QuoteRow[]>;
  total: Signal<number>;
  nextCursor: Signal<string | null>;
  query: Signal<string>;
  error: Signal<string>;
  loading: Signal<boolean>;
}>;

export function createQuoteApprovalActions(ports: QuoteConsolePorts, state: ApprovalSignals) {
  const openApprovalTask = (task: QuoteRow): void => {
    state.selected.value = task;
    state.activeForm.value = 'approve';
    state.submitError.value = '';
    state.notice.value = '';
  };

  const loadApprovalTasks = async (more = false, focusId?: string): Promise<void> => {
    if (!ports.permissions.has('quote:approve') || !ports.loadApprovalTasks) return;
    state.loading.value = true;
    state.error.value = '';
    try {
      const page = await ports.loadApprovalTasks({
        ...(focusId || state.query.value.trim()
          ? { query: focusId ?? state.query.value.trim() }
          : {}),
        ...(more && state.nextCursor.value ? { cursor: state.nextCursor.value } : {}),
      });
      state.tasks.value = [...(more ? state.tasks.value : []), ...page.items];
      state.total.value = page.total;
      state.nextCursor.value = page.nextCursor;
      if (focusId) {
        const task = page.items.find((item) => ports.textValue(item.id, '') === focusId);
        if (task) openApprovalTask(task);
        else state.error.value = '该报价审批已处理或当前账号无权查看来源。';
      }
    } catch (error: unknown) {
      state.error.value = failureMessage(error, '待审批报价读取失败，请重试');
    } finally {
      state.loading.value = false;
    }
  };

  return { openApprovalTask, loadApprovalTasks } as const;
}
