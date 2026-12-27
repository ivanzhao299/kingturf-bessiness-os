import { signal } from '@preact/signals';
import type { ComponentType } from 'preact';
import { failureMessage } from '../../shared/api-error-message';
import { recordOf, type ConsolePorts, type ConsoleRow } from './ports';

// Keep the approval form and the detail drawer in sync even when the user changes rows.
export function createTaskReview(onReset: () => void) {
  const pending = signal(new Map<string, { version: number; confirmed: boolean }>());
  const formKey = signal(0);
  let editing = '';
  return {
    formKey,
    onFieldChange: (name: string, value: string) => {
      if (name !== 'taskId' || value === editing) return;
      editing = value;
      return ['decision', 'comment'];
    },
    state: (id: string) => pending.value.get(id),
    mark(id: string, version: number, confirmed: boolean) {
      pending.value = new Map(pending.value).set(id, { version, confirmed });
    },
    clear(id: string) {
      const next = new Map(pending.value);
      next.delete(id);
      pending.value = next;
    },
    blockReason(id: string, version: unknown) {
      const state = pending.value.get(id);
      if (!state) return '';
      return typeof version === 'number' && version > state.version
        ? '请打开待办详情，核对最新任务历史后重新填写审批决定。'
        : '请等待待办刷新后再提交审批决定。读取失败时请重试读取待办。';
    },
    observeHistory(row: ConsoleRow, history: ConsoleRow) {
      const id = String(row.id);
      const previous = pending.value.get(id);
      const task = recordOf(history.task);
      if (
        !previous?.confirmed ||
        typeof row.version !== 'number' ||
        row.version <= previous.version ||
        task.id !== id ||
        task.version !== row.version ||
        history.sourceStale !== false ||
        history.sourceVersion !== row.sourceVersion
      )
        return;
      this.clear(id);
      if (editing === id) {
        editing = '';
        formKey.value++;
        onReset();
      }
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
      if (current.review.state(current.taskId)?.version !== current.taskVersion) {
        current.review.mark(current.taskId, current.taskVersion, false);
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
        current.review.mark(current.taskId, current.taskVersion, true);
      }
      await current.onComplete();
    } catch (reason) {
      if (!current.review.state(current.taskId)?.confirmed) current.review.clear(current.taskId);
      error.value = failureMessage(reason, '重新确认失败，请重新读取任务历史后重试');
    } finally {
      busy.value = false;
    }
  }

  const component = () => {
    const current = props.value;
    const legacy = current.sourceVersion === null;
    const state = current.review.state(current.taskId);
    const confirmed = state?.version === current.taskVersion && state.confirmed;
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
        {confirmed ? <p role="status">已确认原员工，正在等待最新待办版本。</p> : null}
        <button
          class="secondary"
          type="button"
          disabled={
            busy.value ||
            state?.confirmed === false ||
            !Number.isInteger(current.sourceCurrentVersion) ||
            current.sourceCurrentVersion <= 0
          }
          onClick={() => {
            void rebind();
          }}
        >
          {busy.value
            ? confirmed
              ? '正在刷新待办…'
              : '正在重新绑定…'
            : confirmed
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
