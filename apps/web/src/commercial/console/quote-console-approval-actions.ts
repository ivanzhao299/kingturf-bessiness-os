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
  let latestIntent = 0;
  const openApprovalTask = async (task: QuoteRow): Promise<void> => {
    const intent = ++latestIntent;
    state.selected.value = null;
    state.activeForm.value = null;
    state.submitError.value = '';
    state.notice.value = '';
    if (!ports.permissions.has('quote:read') || !ports.loadQuoteRevision) {
      state.error.value = '当前账号没有报价详情读取权限，无法打开审批表单。';
      state.loading.value = false;
      return;
    }
    state.loading.value = true;
    state.error.value = '';
    try {
      const revisionId = ports.textValue(task.id, '');
      const revision = await ports.loadQuoteRevision(revisionId);
      if (intent !== latestIntent) return;
      const expectedRevision = ports.textValue(task.revision, '');
      const actualRevision = ports.textValue(revision.revision, '');
      if (
        ports.textValue(revision.id, '') !== revisionId ||
        expectedRevision !== actualRevision ||
        ports.textValue(task.status, '') !== ports.textValue(revision.status, '') ||
        (task.quoteNumber !== undefined &&
          ports.textValue(task.quoteNumber, '') !== ports.textValue(revision.quoteNumber, ''))
      ) {
        state.error.value = '报价审批任务已变化，请刷新后重试。';
        return;
      }
      const hasApprovalContext =
        revision.approvalRequired === true &&
        ports.textValue(revision.currency, '').trim() !== '' &&
        ports.textValue(revision.total, '').trim() !== '' &&
        Array.isArray(revision.lines) &&
        revision.lines.length > 0;
      if (!hasApprovalContext) {
        state.error.value =
          '报价详情的授权字段不足，审批表单未打开。请联系管理员调整 quote:read 字段范围。';
        return;
      }
      state.selected.value = revision;
      state.activeForm.value = 'approve';
      state.submitError.value = '';
      state.notice.value = '';
    } catch {
      if (intent === latestIntent)
        state.error.value =
          '无法读取该报价的授权详情，审批表单未打开。请刷新或联系管理员核对权限。';
    } finally {
      if (intent === latestIntent) state.loading.value = false;
    }
  };

  const loadApprovalTasks = async (more = false, focusId?: string): Promise<void> => {
    if (!ports.permissions.has('quote:approve') || !ports.loadApprovalTasks) return;
    const intent = ++latestIntent;
    state.loading.value = true;
    state.error.value = '';
    try {
      const page = await ports.loadApprovalTasks({
        ...(focusId || state.query.value.trim()
          ? { query: focusId ?? state.query.value.trim() }
          : {}),
        ...(more && state.nextCursor.value ? { cursor: state.nextCursor.value } : {}),
      });
      if (intent !== latestIntent) return;
      state.tasks.value = [...(more ? state.tasks.value : []), ...page.items];
      state.total.value = page.total;
      state.nextCursor.value = page.nextCursor;
      if (focusId) {
        const task = page.items.find((item) => ports.textValue(item.id, '') === focusId);
        if (task) await openApprovalTask(task);
        else state.error.value = '该报价审批已处理或当前账号无权查看来源。';
      }
    } catch (error: unknown) {
      if (intent === latestIntent)
        state.error.value = failureMessage(error, '待审批报价读取失败，请重试');
    } finally {
      if (intent === latestIntent) state.loading.value = false;
    }
  };

  return { openApprovalTask, loadApprovalTasks } as const;
}
