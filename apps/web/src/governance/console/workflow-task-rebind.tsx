import { signal } from '@preact/signals';
import type { ComponentType } from 'preact';
import { failureMessage } from '../../shared/api-error-message';
import { type ConsolePorts } from './ports';

export type WorkflowTaskRebindProps = Readonly<{
  ports: ConsolePorts;
  taskId: string;
  taskVersion: number;
  instanceVersion: number;
  sourceVersion: number | null;
  sourceCurrentVersion: number;
  sourceId: string;
  onComplete: () => void;
}>;

export function WorkflowTaskRebind(
  initial: WorkflowTaskRebindProps,
): Readonly<{ component: ComponentType; update: (props: WorkflowTaskRebindProps) => void }> {
  const props = signal(initial);
  const busy = signal(false);
  const error = signal('');
  const notice = signal('');

  async function rebind(): Promise<void> {
    const current = props.value;
    error.value = '';
    notice.value = '';
    if (!Number.isInteger(current.sourceCurrentVersion) || current.sourceCurrentVersion <= 0) {
      error.value = '无法读取原员工的当前版本或访问权限，请刷新任务历史后重试。';
      return;
    }
    busy.value = true;
    try {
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
      notice.value = '已确认原员工的当前版本并记录审计；请重新读取任务历史后再处理审批。';
      current.onComplete();
    } catch (reason) {
      error.value = failureMessage(reason, '重新确认失败，请重新读取任务历史后重试');
    } finally {
      busy.value = false;
    }
  }

  const component = () => {
    const current = props.value;
    const legacy = current.sourceVersion === null;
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
        {notice.value ? <p role="status">{notice.value}</p> : null}
        <button
          class="secondary"
          type="button"
          disabled={
            busy.value ||
            !Number.isInteger(current.sourceCurrentVersion) ||
            current.sourceCurrentVersion <= 0
          }
          onClick={() => {
            void rebind();
          }}
        >
          {busy.value
            ? '正在重新绑定…'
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
