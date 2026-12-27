import { signal } from '@preact/signals';
import {
  ActionBar,
  ConfirmDialog,
  DataTable,
  DetailDrawer,
  FormSection,
  type DataTableColumn,
  type FormSectionField,
} from '@kingturf/ui';
import { RequestError } from '../../http';
import { failureMessage } from '../../shared/api-error-message';
import { ConsoleNotice } from '../../shared/console-notice';
import { FocusAnchor } from '../../shared/focus-anchor';
import { recordOf, textOf, type ConsolePorts } from './ports';
import { VersionCompare } from './version-compare';
import { createVersionCompare } from './version-compare-state';
import type { VersionSpec } from './version-model';
import { createTaskReview, WorkflowTaskRebind } from './workflow-task-rebind';
import { WorkflowTaskHistory, workflowTaskHistoryFailure } from './workflow-task-history';

// UI-M2b：六配置页（master-data/numbering/rules/workflow/notifications/system）通用
// 控制台——配置页解剖=结构化表单（FormSection 弹层）+ 版本侧栏（选中行只读摘要）。
// 动作端点/权限/敏感词语义自 *-actions.ts 守恒迁移（resolve 描述符）。
// GOV-UX ④：版本侧栏内增加「版本对比」（上一版本 vs 当前版本并排差异高亮）；
// 页面 spec 声明 versions 来源，未声明的页面（通知/业务对象）不出现该区。
type Row = Readonly<Record<string, unknown>>;
const displayField = (v: unknown): string =>
  v == null ? '—' : typeof v === 'string' ? v : JSON.stringify(v);

type DecisionReceipt = Readonly<{
  taskId: string;
  detail: Row | null;
  loading: boolean;
  error: string;
}>;

const WorkflowDecisionReceipt = ({
  receipt,
  onRead,
}: Readonly<{ receipt: DecisionReceipt; onRead: (taskId: string) => void }>) => (
  <section data-testid="kt-workflow-decision-receipt">
    <p role="status">审批决定已提交；任务可能已从待办列表移出。</p>
    <button
      class="secondary compact"
      type="button"
      data-testid="kt-workflow-decision-receipt-open"
      disabled={receipt.loading}
      onClick={() => {
        onRead(receipt.taskId);
      }}
    >
      {receipt.loading ? '正在读取审批回执…' : '查看审批回执'}
    </button>
    {receipt.error ? (
      <p role="alert">
        {receipt.error}{' '}
        <button
          class="secondary compact"
          type="button"
          onClick={() => {
            onRead(receipt.taskId);
          }}
        >
          重试读取审批回执
        </button>
      </p>
    ) : null}
    {receipt.detail ? <WorkflowTaskHistory detail={receipt.detail} /> : null}
  </section>
);

export type ConfigActionSubmit = Readonly<{
  path: string;
  payload: Record<string, unknown>;
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  target?: string;
}>;

export type ConfigActionCtx = Readonly<{
  rowsOf: (path: string) => readonly Row[];
  hintFor: (path: string) => string | undefined;
  jsonField: (value: string | undefined, label: string) => Record<string, unknown>;
  versionOf: (path: string, id: string) => number | undefined;
}>;

export type ConfigActionSpec = Readonly<{
  id: string;
  label: string;
  permission: string;
  title: string;
  description: string;
  submitLabel: string;
  confirmation?: true | 'destructive';
  fields: (ctx: ConfigActionCtx) => readonly FormSectionField[];
  resolve: (values: Readonly<Record<string, string>>, ctx: ConfigActionCtx) => ConfigActionSubmit;
}>;

export type ConfigEntitySpec = Readonly<{
  path: string;
  caption: string;
  columns: readonly DataTableColumn<Row>[];
  rowId: (row: Row) => string;
  summaryKeys: readonly string[];
}>;

export type ConfigPageSpec = Readonly<{
  route: string;
  pageTestId: string;
  title: string;
  entity: ConfigEntitySpec;
  extraEntities?: readonly ConfigEntitySpec[];
  actions: readonly ConfigActionSpec[];
  appendix?: (ports: ConsolePorts) => preact.ComponentType;
  /** 版本对比来源（缺省=该页不提供版本对比）。 */
  versions?: VersionSpec;
}>;

const jsonParseField = (value: string | undefined, label: string): Record<string, unknown> => {
  if (value === undefined || value.trim() === '') throw new Error(`${label}必须填写结构化 JSON`);
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    throw new Error(`${label}不是合法 JSON`);
  }
};

// G2 压平：动作按钮渲染抽为模块级组件。
const ConfigActionBar = (
  props: Readonly<{
    allowed: readonly ConfigActionSpec[];
    active: string;
    onOpen: (item: ConfigActionSpec) => void;
  }>,
): preact.VNode => (
  <ActionBar label={props.allowed[0]?.label ?? '操作'}>
    {props.allowed.map((item) => (
      <button
        type="button"
        class="secondary"
        data-testid={`kt-cfg-action-${item.id}`}
        onClick={() => {
          props.onOpen(item);
        }}
      >
        {item.label}
      </button>
    ))}
    <FocusAnchor token={props.active} />
  </ActionBar>
);

function commandReceipt(action: string, submit: ConfigActionSubmit, result: Row): string {
  if (action === 'allocate') {
    if (typeof result.value !== 'string' || !result.value)
      throw new Error('签号回执缺少正式编号，请核对审计');
    return '已签发 ' + result.value + ' · ' + (submit.target ?? '');
  }
  if (typeof result.decision !== 'boolean' || !Array.isArray(result.trace))
    throw new Error('规则回执缺少判定或轨迹，请核对审计');
  const verdict = result.decision ? '通过' : '不通过';
  return `${submit.target ?? ''} · 判定${verdict} · 输入 ${JSON.stringify(submit.payload.input)} · 计算轨迹 ${JSON.stringify(result.trace)}`;
}
function createConfigState(spec: ConfigPageSpec, ports: ConsolePorts) {
  const activeAction = signal<ConfigActionSpec | null>(null);
  const actionError = signal('');
  const notice = signal('');
  const confirm = signal<{
    action: ConfigActionSpec;
    target: string;
    settle: (answer: boolean) => void;
  } | null>(null);
  const selectedId = signal<string | null>(null);
  const compare = createVersionCompare(spec.versions, ports);
  const detail = signal<Row | null>(null);
  const detailError = signal('');
  let detailRequest = 0;
  const review = createTaskReview(
    (id): Row | undefined => rowsOf(spec.entity.path).find((row) => row.id === id),
    actionError,
  );
  const decisionReceipt = signal<DecisionReceipt | null>(null);
  let decisionReceiptRequest = 0;
  const tables = new Map(
    [spec.entity, ...(spec.extraEntities ?? [])].map((entity) => [
      entity.path,
      createTable(entity.path, ports, review.onRows),
    ]),
  );
  const tableFor = (path: string) => {
    const table = tables.get(path);
    if (!table) throw new Error('数据源未注册');
    return table;
  };
  const rowsOf = (path: string) => tables.get(path)?.rows.value ?? [];
  const hintFor = (path: string): string | undefined =>
    ports.loaded(path) ? undefined : `该数据源未加载（通常缺少对应读取权限），无法提供选择项`;
  const ctx: ConfigActionCtx = {
    rowsOf,
    hintFor,
    jsonField: jsonParseField,
    versionOf: (path, id) => {
      const found = rowsOf(path).find((row) => String(row.id) === id);
      return typeof found?.version === 'number' ? found.version : undefined;
    },
  };

  const refresh = async (path?: string) => {
    await Promise.all(
      [...tables].filter(([key]) => !path || key === path).map(([, table]) => table.read(false)),
    );
  };
  async function openRow(row: Row) {
    selectedId.value = spec.entity.rowId(row);
    detail.value = null;
    detailError.value = '';
    notice.value = '';
    compare.open(row);
    const request = ++detailRequest;
    if (!['governance/system', 'governance/notifications', 'governance/tasks'].includes(spec.route))
      return;
    try {
      const path =
        spec.route === 'governance/tasks'
          ? `${spec.entity.path}/${textOf(row.id)}/history`
          : spec.entity.path + '/' + textOf(row.id);
      const result = await ports.fetchRecord(path);
      if (request !== detailRequest) return;
      detail.value = result;
      if (spec.route === 'governance/tasks') review.observeHistory(row, result);
    } catch (reason) {
      if (request === detailRequest) detailError.value = failureMessage(reason, '详情读取失败');
    }
  }
  function closeDetail() {
    ++detailRequest;
    detail.value = null;
    detailError.value = '';
    selectedId.value = null;
    compare.clear();
  }
  async function readDecisionReceipt(taskId: string | null | undefined): Promise<void> {
    if (!taskId || decisionReceipt.value?.loading) return;
    const request = ++decisionReceiptRequest;
    decisionReceipt.value = { taskId, detail: null, loading: true, error: '' };
    try {
      const history = await ports.fetchRecord(
        `/api/v1/workflow-tasks/${encodeURIComponent(taskId)}/history`,
      );
      if (request === decisionReceiptRequest)
        decisionReceipt.value = { taskId, detail: history, loading: false, error: '' };
    } catch (error) {
      if (request === decisionReceiptRequest)
        decisionReceipt.value = {
          taskId,
          detail: null,
          loading: false,
          error: workflowTaskHistoryFailure(error),
        };
    }
  }
  async function markNotification(row: Row) {
    const path = spec.entity.path + '/' + textOf(row.id) + '/' + (row.readAt ? 'unread' : 'read');
    try {
      await ports.submit(path, {}, 'PUT');
      closeDetail();
      notice.value = '已更新通知状态';
      await refresh(spec.entity.path);
    } catch (error) {
      detailError.value = failureMessage(error, '更新失败，请重试');
    }
  }
  const runAction = async (
    action: ConfigActionSpec,
    values: Readonly<Record<string, string>>,
  ): Promise<void> => {
    actionError.value = '';
    let submit: ConfigActionSubmit;
    try {
      submit = action.resolve(values, ctx);
    } catch (error) {
      actionError.value = failureMessage(error, '输入无法解析');
      return;
    }
    const decisionTaskId = action.id === 'decide' ? values.taskId : undefined;
    if (decisionTaskId) {
      actionError.value = review.blockReason(decisionTaskId, submit.payload.version);
      if (actionError.value) return;
    }
    if (action.confirmation) {
      const accepted = await new Promise<boolean>((settle) => {
        confirm.value = { action, target: submit.target ?? '', settle };
      });
      if (!accepted) return;
      if (decisionTaskId && !review.canConfirm(decisionTaskId, submit.payload.version)) {
        actionError.value = '待办版本已变化，请重新核对后提交。';
        return;
      }
    }
    try {
      if (action.id === 'allocate' || action.id === 'evaluate') {
        if (!ports.command) throw new Error('无法读取操作回执');
        const result = recordOf(await ports.command(submit.path, submit.payload, submit.method));
        notice.value = commandReceipt(action.id, submit, result);
      } else {
        await ports.submit(submit.path, submit.payload, submit.method);
        if (decisionTaskId) {
          review.complete(decisionTaskId);
          ++decisionReceiptRequest;
          decisionReceipt.value = {
            taskId: decisionTaskId,
            detail: null,
            loading: false,
            error: '',
          };
          notice.value = '审批决定已提交；任务可能已从待办列表移出。';
        } else notice.value = `${action.submitLabel}成功`;
      }
    } catch (error) {
      if (decisionTaskId && error instanceof RequestError && error.status === 409)
        review.invalidate(decisionTaskId, submit.payload.version);
      actionError.value = failureMessage(error, '配置操作失败');
      return;
    }
    if (activeAction.value === action) activeAction.value = null;
    await refresh(action.id === 'preference' ? '/api/v1/notification-preferences' : undefined);
  };
  const settleConfirm = (answer: boolean): void => {
    const request = confirm.value;
    confirm.value = null;
    request?.settle(answer);
  };

  return {
    selectedId,
    compare,
    detail,
    detailError,
    closeDetail,
    markNotification,
    decisionReceipt,
    readDecisionReceipt,
    notice,
    activeAction,
    actionError,
    confirm,
    runAction,
    settleConfirm,
    tableFor,
    rowsOf,
    ctx,
    openRow,
    review,
    reloadTask: async (taskId: string) => {
      await refresh(spec.entity.path);
      if (selectedId.value !== taskId || tableFor(spec.entity.path).error.value) return;
      const latest = review.reloadableRow(taskId);
      if (latest) await openRow(latest);
    },
  };
}

type CachedWorkflowRebind = Readonly<{
  taskId: string;
  panel: ReturnType<typeof WorkflowTaskRebind>;
}>;

function workflowTaskRebindFor(
  input: Readonly<{
    spec: ConfigPageSpec;
    ports: ConsolePorts;
    selected: Row | null;
    detail: Row | null;
    cached: CachedWorkflowRebind | null;
    review: ReturnType<typeof createTaskReview>;
    reloadTask: (taskId: string) => Promise<void>;
  }>,
): Readonly<{
  cached: CachedWorkflowRebind | null;
  component: preact.ComponentType | null;
}> {
  const { spec, ports, selected, detail, cached } = input;
  if (
    spec.route !== 'governance/tasks' ||
    selected === null ||
    detail === null ||
    !input.review.showRebind(selected, detail) ||
    !['OPEN', 'CLAIMED'].includes(textOf(selected.status)) ||
    typeof selected.taskVersion !== 'number' ||
    typeof selected.instanceVersion !== 'number'
  )
    return { cached, component: null };

  const taskId = textOf(selected.id);
  const taskVersion = selected.taskVersion;
  const rebindProps = {
    ports,
    taskId,
    taskVersion,
    instanceVersion: selected.instanceVersion,
    sourceVersion: typeof detail.sourceVersion === 'number' ? detail.sourceVersion : null,
    sourceCurrentVersion:
      typeof detail.sourceCurrentVersion === 'number' ? detail.sourceCurrentVersion : 0,
    sourceId: textOf(selected.subject_id),
    review: input.review,
    onComplete: () => input.reloadTask(taskId),
  };
  const next =
    cached?.taskId === taskId ? cached : { taskId, panel: WorkflowTaskRebind(rebindProps) };
  if (next === cached) next.panel.update(rebindProps);
  return { cached: next, component: next.panel.component };
}

function createTable(path: string, ports: ConsolePorts, onRows: () => void) {
  const initial = ports.initialView(path);
  const rows = signal(initial.items.map(recordOf));
  const cursor = signal(initial.nextCursor);
  const error = signal(ports.viewError(path) ?? '');
  const busy = signal(false);
  const query = signal('');
  const at = signal('');
  const unread = signal(false);
  let applied: Record<string, string> = {};
  let generation = 0;
  let retryMore = false;
  async function read(more: boolean) {
    if (more && (!cursor.value || busy.value)) return;
    const request = ++generation;
    const filters = more
      ? applied
      : {
          ...(query.value.trim() ? { q: query.value.trim() } : {}),
          ...(at.value ? { at: new Date(at.value).toISOString() } : {}),
          ...(unread.value ? { unread: 'true' } : {}),
        };
    busy.value = true;
    try {
      const page = await ports.fetchPage(path, {
        ...filters,
        ...(more && cursor.value ? { cursor: cursor.value } : {}),
      });
      if (request !== generation) return;
      if (!more) applied = filters;
      rows.value = [...(more ? rows.value : []), ...page.items.map(recordOf)];
      if (path === '/api/v1/workflow-tasks') onRows();
      cursor.value = page.nextCursor;
      error.value = '';
    } catch (reason) {
      if (request === generation) {
        error.value = failureMessage(reason, '读取失败，请重试');
        retryMore = more;
      }
    } finally {
      if (request === generation) busy.value = false;
    }
  }
  const environment: { location?: Pick<Location, 'hash'> } = globalThis;
  if (
    path === '/api/v1/notifications' &&
    environment.location?.hash === '#/governance/notifications?unread=true'
  ) {
    unread.value = true;
    rows.value = [];
    void read(false);
  }
  return { rows, cursor, error, busy, query, unread, at, read, retry: () => read(retryMore) };
}

function ConfigTable({
  entity,
  table,
  open,
}: Readonly<{
  entity: ConfigEntitySpec;
  table: ReturnType<typeof createTable>;
  open?: (row: Row) => void;
}>) {
  const searchable = !entity.path.endsWith('notification-preferences');
  return (
    <section>
      {searchable && (
        <form
          class="console-filters"
          onSubmit={(e) => {
            e.preventDefault();
            void table.read(false);
          }}
        >
          <label>
            搜索{entity.caption.split('（')[0]}
            <input
              type="search"
              maxLength={200}
              value={table.query.value}
              onInput={(e) => {
                table.query.value = e.currentTarget.value;
              }}
            />
          </label>
          {entity.path.includes('/master-data/') && (
            <label>
              生效时点
              <input
                type="datetime-local"
                value={table.at.value}
                onInput={(e) => {
                  table.at.value = e.currentTarget.value;
                }}
              />
            </label>
          )}
          {entity.path.endsWith('/notifications') && (
            <label>
              <input
                type="checkbox"
                checked={table.unread.value}
                onChange={(e) => {
                  table.unread.value = e.currentTarget.checked;
                  void table.read(false);
                }}
              />
              仅未读
            </label>
          )}
          <button class="secondary compact" type="submit">
            查询
          </button>
        </form>
      )}
      {table.error.value && (
        <button
          class="secondary compact"
          type="button"
          onClick={() => {
            void table.retry();
          }}
        >
          重试读取
        </button>
      )}
      <DataTable
        columns={open ? [...entity.columns, openColumn(open)] : entity.columns}
        rows={table.rows.value}
        rowId={entity.rowId}
        caption={entity.caption}
        emptyTitle="无匹配记录"
        emptyDescription="调整查询条件后重试"
        {...(table.error.value ? { error: table.error.value } : {})}
        pagination={{
          loadedCount: table.rows.value.length,
          hasMore: Boolean(table.cursor.value),
          loading: table.busy.value,
          onLoadMore: () => {
            void table.read(true);
          },
        }}
      />
    </section>
  );
}

export function ConfigConsolePage(spec: ConfigPageSpec) {
  return (ports: ConsolePorts): preact.ComponentType => {
    const {
      selectedId,
      compare,
      detail,
      detailError,
      closeDetail,
      markNotification,
      decisionReceipt,
      readDecisionReceipt,
      notice,
      activeAction,
      actionError,
      confirm,
      runAction,
      settleConfirm,
      tableFor,
      rowsOf,
      ctx,
      openRow,
      review,
      reloadTask,
    } = createConfigState(spec, ports);
    const Appendix = spec.appendix?.(ports);
    let cachedRebind: CachedWorkflowRebind | null = null;
    const View = () => {
      const rows = rowsOf(spec.entity.path);
      const selected = rows.find((row) => spec.entity.rowId(row) === selectedId.value) ?? null;
      const receipt = decisionReceipt.value;
      const action = activeAction.value;
      const confirmation = confirm.value;
      const comparison = compare.current();
      const allowed = spec.actions.filter((item) => ports.permissions.has(item.permission));
      const showGenericTaskQueue =
        spec.route !== 'governance/tasks' || ports.permissions.has('workflow:decide');
      const mayReadEntity =
        spec.route !== 'governance/workflow' || ports.permissions.has('workflow:read');
      const rebind = workflowTaskRebindFor({
        spec,
        ports,
        selected,
        detail: detail.value,
        cached: cachedRebind,
        review,
        reloadTask,
      });
      cachedRebind = rebind.cached;
      const RebindTask = rebind.component;
      return (
        <div class="console-page" data-testid={spec.pageTestId}>
          {selected === null ? <ConsoleNotice message={notice.value} /> : null}
          {allowed.length > 0 ? (
            <ConfigActionBar
              allowed={allowed}
              active={action?.id ?? ''}
              onOpen={(item) => {
                activeAction.value = item;
                actionError.value = '';
                notice.value = '';
              }}
            />
          ) : null}
          {spec.route === 'governance/tasks' && showGenericTaskQueue && receipt ? (
            <WorkflowDecisionReceipt
              receipt={receipt}
              onRead={(taskId) => {
                void readDecisionReceipt(taskId);
              }}
            />
          ) : null}
          {showGenericTaskQueue && mayReadEntity ? (
            <ConfigTable
              entity={spec.entity}
              table={tableFor(spec.entity.path)}
              open={(row) => {
                void openRow(row);
              }}
            />
          ) : null}
          {selected ? (
            <DetailDrawer
              title={`${spec.title} · ${textOf(selected.code, textOf(selected.title, textOf(selected.step_key, '详情')))}`}
              footer={<ConsoleNotice message={notice.value} />}
              onClose={closeDetail}
            >
              {detailError.value && (
                <p role="alert">
                  {detailError.value}{' '}
                  <button
                    class="secondary compact"
                    type="button"
                    onClick={() => {
                      void openRow(selected);
                    }}
                  >
                    重试详情
                  </button>
                </p>
              )}
              <div class="console-summary" data-testid="kt-cfg-version-sidebar">
                {spec.entity.summaryKeys.map((key) => (
                  <p>
                    <span class="console-label">{key}</span>{' '}
                    {displayField((detail.value ?? selected)[key])}
                  </p>
                ))}
                <p>
                  <span class="console-label">版本</span>{' '}
                  {typeof selected.version === 'number' ? `v${String(selected.version)}` : '—'}
                </p>
              </div>
              {detail.value && spec.route === 'governance/system' && (
                <pre>{JSON.stringify(detail.value, null, 2)}</pre>
              )}
              {detail.value && spec.route === 'governance/tasks' ? (
                <WorkflowTaskHistory detail={detail.value} />
              ) : null}
              {detail.value && RebindTask ? <RebindTask /> : null}
              {spec.route === 'governance/notifications' && (
                <>
                  {ports.permissions.has('quote:approve') &&
                    ['quote-revision', 'quote_revision'].includes(textOf(selected.subjectType)) &&
                    textOf(selected.subjectId) && (
                      <a
                        class="button secondary compact"
                        href={`#/quotes?approval=${encodeURIComponent(textOf(selected.subjectId))}`}
                        data-testid="kt-notification-open-quote-approval"
                      >
                        查看报价审批
                      </a>
                    )}
                  <button
                    class="secondary compact"
                    type="button"
                    onClick={() => {
                      void markNotification(selected);
                    }}
                  >
                    {selected.readAt ? '标为未读' : '标为已读'}
                  </button>
                </>
              )}
              {spec.route === 'governance/numbering' && <NumberPreview row={selected} />}
              {comparison ? <VersionCompare view={comparison} /> : null}
            </DetailDrawer>
          ) : null}
          {action ? (
            <div data-testid={`kt-cfg-form-${action.id}`}>
              <FormSection
                key={review.formKey.value}
                {...(action.id === 'decide' ? { onFieldChange: review.onFieldChange } : {})}
                title={action.title}
                description={action.description}
                fields={action.fields(ctx)}
                submitLabel={action.submitLabel}
                error={actionError.value}
                onSubmit={(values) => runAction(action, values)}
              />
            </div>
          ) : null}
          {confirmation ? (
            <ConfirmDialog
              title={confirmation.action.title}
              message={[confirmation.target, confirmation.action.description]
                .filter(Boolean)
                .join(' · ')}
              confirmLabel={confirmation.action.submitLabel}
              destructive={confirmation.action.confirmation === 'destructive'}
              onCancel={() => {
                settleConfirm(false);
              }}
              onConfirm={() => {
                settleConfirm(true);
              }}
            />
          ) : null}
          {(spec.extraEntities ?? []).map((entity) => (
            <ConfigTable key={entity.path} entity={entity} table={tableFor(entity.path)} />
          ))}
          {Appendix ? <Appendix /> : null}
        </div>
      );
    };
    return View;
  };
}

function NumberPreview({ row }: Readonly<{ row: Row }>) {
  const version = Array.isArray(row.versions)
    ? row.versions
        .map(recordOf)
        .filter((v) => v.status === 'PUBLISHED')
        .at(-1)
    : undefined;
  if (!version) return <p>尚无已发布编号格式</p>;
  const initial =
    typeof version.starting_value === 'number'
      ? String(version.starting_value)
      : textOf(version.starting_value, '1');
  const sample =
    textOf(version.prefix) +
    initial.padStart(Number(version.padding), '0') +
    textOf(version.suffix);
  return (
    <p data-testid="kt-number-preview">
      格式示例（不占号） <strong>{sample}</strong>
    </p>
  );
}

// 行级「查看」列（版本侧栏入口；六页共用）。
export const openColumn = <T extends Row>(onOpen: (row: T) => void): DataTableColumn<T> => ({
  key: 'actions',
  header: '操作',
  field: () => '查看',
  render: (row) => (
    <button
      type="button"
      class="secondary compact"
      data-testid="kt-cfg-open"
      onClick={() => {
        onOpen(row);
      }}
    >
      查看
    </button>
  ),
});
