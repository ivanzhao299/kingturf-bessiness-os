import { signal } from '@preact/signals';
import type { ComponentType } from 'preact';
import { failureMessage } from '../../shared/api-error-message';
import { recordOf, textOf, type ConsolePorts } from './ports';

export type WorkflowEmployeeSource = Readonly<{
  id: string;
  employeeNumber: string;
  displayName: string;
  organizationId: string;
  version: number;
}>;

const SOURCE_PATH = '/api/v1/workflow-sources/employees';
const sourceOf = (row: unknown): WorkflowEmployeeSource | null => {
  const value = recordOf(row);
  return typeof value.id === 'string' &&
    typeof value.version === 'number' &&
    Number.isInteger(value.version) &&
    value.version > 0
    ? {
        id: value.id,
        version: value.version,
        employeeNumber: textOf(value.employeeNumber),
        displayName: textOf(value.displayName),
        organizationId: textOf(value.organizationId),
      }
    : null;
};

export function workflowEmployeePicker(
  ports: ConsolePorts,
  onSelect: (source: WorkflowEmployeeSource | null) => void,
  options: Readonly<{
    refreshOnMount?: boolean;
    onRefreshReady?: (refresh: () => Promise<void>) => void;
  }> = {},
): ComponentType {
  const query = signal('');
  const initial = ports.initialView(SOURCE_PATH);
  const items = signal(
    initial.items.map(sourceOf).filter((item): item is WorkflowEmployeeSource => item !== null),
  );
  const cursor = signal<string | null>(initial.nextCursor);
  const busy = signal(false);
  const error = signal(ports.viewError(SOURCE_PATH) ?? '');
  const selected = signal('');
  let appliedQuery = '';
  let request = 0;

  async function load(more: boolean, requestedQuery = query.value.trim()): Promise<void> {
    if (busy.value || (more && !cursor.value)) return;
    const current = ++request;
    busy.value = true;
    error.value = '';
    try {
      const page = await ports.fetchPage(SOURCE_PATH, {
        limit: '50',
        ...(requestedQuery ? { q: requestedQuery } : {}),
        ...(more && cursor.value ? { cursor: cursor.value } : {}),
      });
      if (current !== request) return;
      const sources = page.items
        .map(sourceOf)
        .filter((item): item is WorkflowEmployeeSource => item !== null);
      const before = items.value.find((item) => item.id === selected.value);
      const nextItems = more ? [...items.value, ...sources] : sources;
      items.value = nextItems;
      cursor.value = page.nextCursor;
      appliedQuery = requestedQuery;
      const refreshed = nextItems.find((item) => item.id === selected.value);
      if (selected.value && (!refreshed || before?.version !== refreshed.version)) {
        selected.value = '';
        onSelect(null);
      }
    } catch (reason) {
      if (current === request) error.value = failureMessage(reason, '可发起审批的员工读取失败');
    } finally {
      if (current === request) busy.value = false;
    }
  }

  options.onRefreshReady?.(() => load(false, appliedQuery));
  if (options.refreshOnMount || !ports.loaded(SOURCE_PATH) || error.value) void load(false);
  return () => (
    <fieldset class="workflow-source-picker" data-testid="kt-workflow-source-picker">
      <legend>选择当前可访问的员工</legend>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          items.value = [];
          cursor.value = null;
          selected.value = '';
          onSelect(null);
          void load(false);
        }}
      >
        <label htmlFor="workflow-source-query">
          搜索员工
          <input
            id="workflow-source-query"
            name="sourceQuery"
            value={query.value}
            onInput={(event) => {
              query.value = event.currentTarget.value;
            }}
          />
        </label>
        <button class="secondary compact" type="submit" disabled={busy.value}>
          搜索
        </button>
      </form>
      {error.value ? <p role="alert">{error.value}</p> : null}
      <label htmlFor="workflow-source-employee">
        <span>员工</span>
        <select
          id="workflow-source-employee"
          name="sourceEmployee"
          value={selected.value}
          disabled={busy.value || items.value.length === 0}
          onChange={(event) => {
            selected.value = event.currentTarget.value;
            onSelect(items.value.find((item) => item.id === selected.value) ?? null);
          }}
        >
          <option value="">请选择员工</option>
          {items.value.map((item) => (
            <option value={item.id}>
              {item.displayName || item.employeeNumber}（{item.employeeNumber || item.id} · v
              {String(item.version)}）
            </option>
          ))}
        </select>
      </label>
      {items.value.length === 0 && !busy.value && !error.value ? (
        <p>没有匹配的可访问员工。</p>
      ) : null}
      {busy.value ? <p role="status">正在读取员工…</p> : null}
      {cursor.value ? (
        <button
          class="secondary compact"
          type="button"
          disabled={busy.value}
          onClick={() => {
            void load(true, appliedQuery);
          }}
        >
          加载更多员工
        </button>
      ) : null}
    </fieldset>
  );
}

export async function refreshWorkflowEmployeeSource(
  ports: ConsolePorts,
  selected: WorkflowEmployeeSource,
): Promise<WorkflowEmployeeSource> {
  const page = await ports.fetchPage(SOURCE_PATH, {
    limit: '100',
    q: selected.employeeNumber || selected.displayName,
  });
  const current = page.items.map(sourceOf).find((item) => item?.id === selected.id);
  if (!current) throw new Error('所选员工已不在当前可访问列表中，请重新选择。');
  if (current.version !== selected.version)
    throw new Error('员工信息已更新，请重新选择后再启动审批。');
  return current;
}
