import { signal } from '@preact/signals';
import type { ComponentType } from 'preact';
import { failureMessage } from '../../shared/api-error-message';
import { ConsoleNotice } from '../../shared/console-notice';
import { recordOf, textOf, type ConsolePorts } from './ports';
import {
  refreshWorkflowEmployeeSource,
  workflowEmployeePicker,
  type WorkflowEmployeeSource,
} from './workflow-source-picker';

const START_DEFINITIONS_PATH = '/api/v1/workflow-sources/definitions';
const startDefinitionOf = (value: unknown) => {
  const row = recordOf(value);
  return typeof row.id === 'string' &&
    typeof row.version === 'number' &&
    Number.isInteger(row.version) &&
    row.version > 0
    ? { id: row.id, version: row.version, code: textOf(row.code, '工作流') }
    : null;
};

export function WorkflowStartPanel(ports: ConsolePorts): ComponentType {
  const choices = signal(
    ports
      .initialView(START_DEFINITIONS_PATH)
      .items.map(startDefinitionOf)
      .filter((item): item is NonNullable<typeof item> => item !== null),
  );
  const selectedDefinition = signal('');
  const selectedSource = signal<WorkflowEmployeeSource | null>(null);
  const pickerGeneration = signal(0);
  const refreshSources = signal<() => Promise<void>>(() => Promise.resolve());
  const busy = signal(false);
  const error = signal('');
  const notice = signal('');
  const Picker = workflowEmployeePicker(
    ports,
    (source) => {
      selectedSource.value = source;
    },
    {
      onRefreshReady: (refresh) => {
        refreshSources.value = refresh;
      },
    },
  );

  async function refreshDefinitions(): Promise<void> {
    const page = await ports.fetchPage(START_DEFINITIONS_PATH, { limit: '100' });
    choices.value = page.items
      .map(startDefinitionOf)
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }

  async function start(): Promise<void> {
    error.value = '';
    notice.value = '';
    const choice = choices.value.find(
      (item) => `${item.id}:${String(item.version)}` === selectedDefinition.value,
    );
    const source = selectedSource.value;
    if (!choice || !source) {
      error.value = '请选择已发布工作流版本和当前可访问的员工。';
      return;
    }
    busy.value = true;
    try {
      const currentSource = await refreshWorkflowEmployeeSource(ports, source);
      const currentDefinitions = await ports.fetchPage(START_DEFINITIONS_PATH, {
        limit: '100',
        q: choice.code,
      });
      const currentDefinition = currentDefinitions.items
        .map(startDefinitionOf)
        .find((item) => item?.id === choice.id);
      if (currentDefinition?.version !== choice.version) {
        await refreshDefinitions();
        selectedDefinition.value = '';
        throw new Error('所选工作流版本已不可用，请重新选择已发布版本。');
      }
      await ports.submit(
        `/api/v1/workflows/${choice.id}/instances`,
        {
          subjectType: 'employee',
          subjectId: currentSource.id,
          definitionVersion: choice.version,
          subjectVersion: currentSource.version,
        },
        'POST',
      );
      notice.value = `已启动「${choice.code} v${String(choice.version)}」员工审批流程。`;
      selectedDefinition.value = '';
      selectedSource.value = null;
      pickerGeneration.value += 1;
    } catch (reason) {
      const message = failureMessage(reason, '启动工作流失败，请核对当前选择后重试');
      error.value = message;
      if (
        message.includes('员工信息已更新') ||
        message.includes('不在当前可访问列表') ||
        /employee source changed/iu.test(message)
      ) {
        selectedSource.value = null;
        await refreshSources.value();
        error.value = '员工信息已变化，列表已刷新，请重新选择员工后启动。';
      } else if (
        error.value.includes('工作流版本已不可用') ||
        /published workflow version changed/iu.test(error.value)
      ) {
        await refreshDefinitions();
        selectedDefinition.value = '';
        error.value = '工作流版本列表已刷新，请重新选择已发布版本。';
      }
    } finally {
      busy.value = false;
    }
  }

  return () => (
    <section class="workflow-start-panel" data-testid="kt-workflow-start-panel">
      <h2>发起员工审批</h2>
      <p>仅能选择当前数据范围内可访问的在职员工；提交时会核对员工与已发布流程版本。</p>
      <label>
        已发布工作流版本
        <select
          name="definitionVersion"
          value={selectedDefinition.value}
          disabled={busy.value || choices.value.length === 0}
          onChange={(event) => {
            selectedDefinition.value = event.currentTarget.value;
          }}
        >
          <option value="">请选择工作流版本</option>
          {choices.value.map((item) => (
            <option value={`${item.id}:${String(item.version)}`}>
              {item.code} · v{String(item.version)}
            </option>
          ))}
        </select>
      </label>
      {choices.value.length === 0 ? <p>当前没有可启动的已发布工作流版本。</p> : null}
      <Picker key={pickerGeneration.value} />
      {error.value ? <p role="alert">{error.value}</p> : null}
      <ConsoleNotice message={notice.value} />
      <button
        class="primary"
        type="button"
        data-testid="kt-workflow-start-submit"
        disabled={busy.value || choices.value.length === 0 || !selectedSource.value}
        onClick={() => {
          void start();
        }}
      >
        {busy.value ? '正在启动…' : '启动员工审批'}
      </button>
    </section>
  );
}
