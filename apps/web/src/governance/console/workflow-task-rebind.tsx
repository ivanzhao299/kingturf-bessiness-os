import { signal } from '@preact/signals';
import type { ComponentType } from 'preact';
import { failureMessage } from '../../shared/api-error-message';
import { recordOf, type ConsolePorts, type ConsoleRow } from './ports';

type Phase = 'sending' | 'confirmed' | 'unknown' | 'review';
type Check = { version: number; phase: Phase; snapshot: number };
const REVIEW = '待办版本已变化，请打开待办详情，核对最新任务历史后重新填写审批决定。';

// The decision belongs to the version selected in this form, not a later list response.
export function createTaskReview(
  rowOf: (id: string) => ConsoleRow | undefined,
  actionError: { value: string },
) {
  const pending = signal(new Map<string, Check>());
  const formKey = signal(0);
  let revision = 0;
  let editing: ConsoleRow | undefined;
  let messageFor: string | undefined;
  const unchanged = (row: ConsoleRow) => {
    const current = rowOf(String(row.id));
    return (
      current &&
      current.version === row.version &&
      current.sourceVersion === row.sourceVersion &&
      current.sourceCurrentVersion === row.sourceCurrentVersion &&
      current.sourceStale === row.sourceStale
    );
  };
  const reset = (id: string, message: string) => {
    if (editing?.id !== id) {
      if (!message && messageFor === id && !editing) actionError.value = '';
      return;
    }
    messageFor = message ? id : undefined;
    editing = undefined;
    formKey.value++;
    actionError.value = message;
  };
  const state = (id: string) => pending.value.get(id);
  const mark = (id: string, version: number, phase: Phase) => {
    pending.value = new Map(pending.value).set(id, {
      version,
      phase,
      snapshot: revision,
    });
    if (phase === 'unknown') reset(id, '重新确认结果待核实，请重试读取待办。');
  };
  const invalidate = (id: string, version: unknown) => {
    if (!state(id) && typeof version === 'number') mark(id, version, 'review');
    reset(id, REVIEW);
  };
  return {
    formKey,
    state,
    mark,
    invalidate,
    complete(id: string) {
      if (editing?.id === id) editing = undefined;
    },
    reloadableRow(id: string) {
      const check = state(id);
      const row = rowOf(id);
      if (
        check &&
        row &&
        typeof row.version === 'number' &&
        (row.version > check.version || check.phase === 'unknown')
      )
        return row;
      return undefined;
    },
    showRebind(row: ConsoleRow, detail: ConsoleRow) {
      const check = state(String(row.id));
      if (check && check.phase !== 'review' && check.version === row.taskVersion) return true;
      return (
        recordOf(detail.task).version === row.taskVersion &&
        (detail.sourceVersion === null || detail.sourceStale === true)
      );
    },
    onFieldChange: (name: string, value: string) => {
      if (name !== 'taskId' || value === editing?.id) return;
      editing = rowOf(value);
      if (messageFor && messageFor !== value) actionError.value = '';
      messageFor = undefined;
      return ['decision', 'comment'];
    },
    onRows: () => {
      revision++;
      if (editing && !unchanged(editing)) invalidate(String(editing.id), editing.version);
    },
    canConfirm(id: string, version: unknown) {
      return (
        !state(id) &&
        editing?.id === id &&
        typeof version === 'number' &&
        editing.version === version &&
        !!unchanged(editing)
      );
    },
    blockReason(id: string, version: unknown) {
      if (this.canConfirm(id, version)) return '';
      const check = state(id);
      if (
        !check ||
        check.phase === 'review' ||
        (typeof version === 'number' && version > check.version)
      )
        return REVIEW;
      return '请等待待办刷新后再提交审批决定。读取失败时请重试读取待办。';
    },
    observeHistory(row: ConsoleRow, history: ConsoleRow) {
      const id = String(row.id);
      const previous = state(id);
      const task = recordOf(history.task);
      if (
        !previous ||
        previous.phase === 'sending' ||
        rowOf(id) !== row ||
        typeof row.version !== 'number' ||
        row.version < previous.version ||
        task.id !== id ||
        task.version !== row.version ||
        task.subject_id !== row.subject_id ||
        history.sourceCurrentVersion !== row.sourceCurrentVersion ||
        history.sourceVersion !== row.sourceVersion
      )
        return;
      if (previous.phase === 'unknown' && row.version === previous.version) {
        // A fresh list and matching stale history allow a deliberate retry, never an automatic write.
        if (
          revision > previous.snapshot &&
          row.sourceStale === true &&
          history.sourceStale === true
        )
          mark(id, row.version, 'review');
        return;
      }
      if (previous.phase === 'confirmed' && row.version === previous.version) return;
      if (history.sourceStale !== false || row.sourceStale !== false) return;
      const next = new Map(pending.value);
      next.delete(id);
      pending.value = next;
      reset(id, '');
    },
  };
}

export type WorkflowTaskRebindProps = Readonly<{
  ports: ConsolePorts;
  taskId: string;
  taskVersion: number;
  instanceVersion: number;
  sourceVersion: number | null;
  sourceCurrentVersion: number;
  sourceId: string;
  review: ReturnType<typeof createTaskReview>;
  onComplete: () => Promise<void>;
}>;

export function WorkflowTaskRebind(
  initial: WorkflowTaskRebindProps,
): Readonly<{ component: ComponentType; update: (props: WorkflowTaskRebindProps) => void }> {
  const props = signal(initial);
  const busy = signal(false);
  const error = signal('');

  async function rebind(): Promise<void> {
    const current = props.value;
    error.value = '';
    if (busy.value) return;
    if (!Number.isInteger(current.sourceCurrentVersion) || current.sourceCurrentVersion <= 0) {
      error.value = '无法读取原员工的当前版本或访问权限，请刷新任务历史后重试。';
      return;
    }
    busy.value = true;
    try {
      const prior = current.review.state(current.taskId);
      if (prior?.phase === 'sending') return;
      if (!prior || prior.phase === 'review' || prior.version !== current.taskVersion) {
        current.review.mark(current.taskId, current.taskVersion, 'sending');
        await current.ports.submit(
          `/api/v1/workflow-tasks/${current.taskId}/source-rebind`,
          {
            subjectType: 'employee',
            subjectId: current.sourceId,
            subjectVersion: current.sourceCurrentVersion,
            taskVersion: current.taskVersion,
            instanceVersion: current.instanceVersion,
          },
          'POST',
        );
        current.review.mark(current.taskId, current.taskVersion, 'confirmed');
      }
      await current.onComplete();
    } catch (reason) {
      if (current.review.state(current.taskId)?.phase === 'sending')
        current.review.mark(current.taskId, current.taskVersion, 'unknown');
      error.value = failureMessage(reason, '重新确认失败，请重新读取任务历史后重试');
    } finally {
      busy.value = false;
    }
  }

  const component = () => {
    const current = props.value;
    const legacy = current.sourceVersion === null;
    const state = current.review.state(current.taskId);
    const readOnly =
      state?.version === current.taskVersion &&
      (state.phase === 'confirmed' || state.phase === 'unknown');
    return (
      <section data-testid="kt-workflow-task-rebind">
        <h3>{legacy ? '为旧待办绑定业务对象' : '重新确认已变化的业务对象'}</h3>
        <p>
          {legacy
            ? `此任务没有保存来源版本。系统已按当前权限核对原员工 ${current.sourceId}，当前版本为 v${String(current.sourceCurrentVersion)}。`
            : `原员工 ${current.sourceId} 的版本已从 v${String(current.sourceVersion)} 变化到 v${String(current.sourceCurrentVersion)}。`}{' '}
          绑定后请重新读取任务历史再处理审批。
        </p>
        {error.value ? <p role="alert">{error.value}</p> : null}
        {readOnly ? (
          <p role="status">
            {state.phase === 'unknown'
              ? '重新确认结果待核实，请重试读取待办。'
              : '已确认原员工，正在等待最新待办版本。'}
          </p>
        ) : null}
        <button
          class="secondary"
          type="button"
          disabled={
            busy.value ||
            state?.phase === 'sending' ||
            !Number.isInteger(current.sourceCurrentVersion) ||
            current.sourceCurrentVersion <= 0
          }
          onClick={() => {
            void rebind();
          }}
        >
          {busy.value
            ? readOnly
              ? '正在刷新待办…'
              : '正在重新绑定…'
            : readOnly
              ? '重试读取待办'
              : legacy
                ? '确认原员工并记录审计'
                : '确认原员工的新版本并记录审计'}
        </button>
      </section>
    );
  };
  return {
    component,
    update: (value) => {
      props.value = value;
    },
  };
}
