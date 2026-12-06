import { ObjectCommands, readDirectory } from './object-commands';
import { peopleDirectory, DirectoryToolbar, type Directory } from './people-directory';
import { signal, type Signal } from '@preact/signals';
import {
  ActionBar,
  ConfirmDialog,
  DataTable,
  DetailDrawer,
  FormSection,
  StatusBadge,
  type DataTableColumn,
  type FormSectionField,
} from '@kingturf/ui';
import { failureMessage } from '../../shared/api-error-message';
import { ConsoleNotice } from '../../shared/console-notice';
import { FocusAnchor } from '../../shared/focus-anchor';
import { recordOf, textOf, type ConsolePorts } from './ports';
import { OrgChart } from './org-chart';
import {
  buildOrgTree,
  headcountOf,
  orgHeadcountLoading,
  type OrgHeadcount,
  type OrgNode,
} from './org-chart-model';
import { loadCompleteDirectory, loadPagedSource } from './paged-source';

// UI-M2 组织与员工页：左树（organizations）右表（employees）；选中组织经
// GET /api/v1/employees?organization=<uuid> 服务端过滤（UI-M2 批 1 加性契约）。
// 行级/工具条操作保留 B1 员工流：新建（POST /api/v1/employees）与更新
//（PATCH 带 version 乐观锁，版本未知提示刷新——与 employee-actions 同语义）。
// GOV-UX ②：左侧 TreeSelect 升级为常显组织架构图（展开/收起 + 直属/含下级人数徽章）。
type Row = Readonly<Record<string, unknown>>;

// UI-M2（G5 拆分）：列定义与渲染视图为纯展示职责，独立于状态工厂。
type OrgState = Readonly<{
  orgCommands: preact.VNode;
  mayReadEmployee: boolean;
  directory: Directory;
  detail: Row | null;
  openDetail: (row: Row) => void;
  close: () => void;
  organizations: readonly Row[];
  tree: readonly OrgNode[];
  selectedOrg: string | undefined;
  employees: { readonly items: readonly unknown[]; readonly nextCursor: string | null };
  loadError: string;
  action: 'create' | 'update' | null;
  actionError: string;
  notice: string;
  disableConfirm: Readonly<{ settle: (accepted: boolean) => void; nextActive: boolean }> | null;
  updateTarget: Row | null;
  mayCreate: boolean;
  mayUpdate: boolean;
  orgHint: string | undefined;
  headcount: OrgHeadcount;
  collapsed: ReadonlySet<string>;
  collapseNode: (id: string, collapsed: boolean) => void;
  selectOrg: (id: string | undefined) => void;
  openCreate: () => void;
  openUpdate: (row: Row) => void;
  createSubmit: (
    path: string,
    payload: Record<string, unknown>,
    method: 'POST' | 'PATCH',
  ) => Promise<void>;
  updateSubmit: (target: Row, payload: Record<string, unknown>) => Promise<void>;
  dirty: () => void;
}>;

const orgColumns = (state: OrgState): readonly DataTableColumn<Row>[] => [
  {
    key: 'employeeNumber',
    header: '员工编号',
    field: (row) => textOf(row.employeeNumber),
  },
  { key: 'displayName', header: '姓名', field: (row) => textOf(row.displayName) },
  { key: 'email', header: '邮箱', field: (row) => textOf(row.email, '—') },
  {
    key: 'active',
    header: '状态',
    field: (row) => (row.active === true ? 'active' : 'inactive'),
    render: (row) => (
      <StatusBadge tone={row.active === true ? 'success' : 'neutral'}>
        {typeof row.active !== 'boolean' ? '不可见' : row.active ? '在职' : '停用'}
      </StatusBadge>
    ),
  },
  {
    key: 'organization',
    header: '所属组织',
    field: (row) =>
      textOf(state.organizations.find((org) => org.id === row.organizationId)?.name, '—'),
  },
  {
    key: 'detail',
    header: '档案',
    field: () => '员工详情',
    render: (row) => (
      <button
        type="button"
        class="secondary compact"
        onClick={() => {
          state.openDetail(row);
        }}
      >
        员工详情
      </button>
    ),
  },
  ...(state.mayUpdate
    ? [
        {
          key: 'actions',
          header: '操作',
          field: () => '更新',
          render: (row: Row) => (
            <>
              <button
                type="button"
                class="secondary compact"
                data-testid="kt-org-update"
                onClick={() => {
                  state.openUpdate(row);
                }}
              >
                编辑员工
              </button>
              <FocusAnchor
                token={String(state.action === 'update' && state.updateTarget?.id === row.id)}
              />
            </>
          ),
        } as DataTableColumn<Row>,
      ]
    : []),
];

const createEmployeeFields = (state: OrgState): readonly FormSectionField[] => [
  {
    name: 'organizationId',
    label: '所属组织',
    type: 'select',
    required: true,
    ...(state.orgHint ? { hint: state.orgHint } : {}),
    options: state.organizations.map((org) => ({
      value: String(org.id),
      label: `${textOf(org.code)} · ${textOf(org.name)}`,
    })),
  },
  { name: 'employeeNumber', label: '员工编号', required: true },
  { name: 'displayName', label: '员工姓名', required: true },
  { name: 'email', label: '登录邮箱', type: 'email', required: true },
];
const updateEmployeeFields = (state: OrgState, target: Row): readonly FormSectionField[] => [
  ...(typeof target.email === 'string'
    ? [{ name: 'email', label: '邮箱', type: 'email' as const, value: target.email }]
    : []),
  ...(typeof target.organizationId === 'string' && state.organizations.length
    ? [
        {
          name: 'organizationId',
          label: '所属组织',
          type: 'select' as const,
          value: target.organizationId,
          options: state.organizations.map((o) => ({
            value: textOf(o.id),
            label: textOf(o.name),
          })),
        },
      ]
    : []),
  {
    name: 'displayName',
    label: '显示名称',
    required: true,
    ...(typeof target.displayName === 'string' ? { value: target.displayName } : {}),
  },
  {
    name: 'active',
    label: '任职状态',
    value: String(target.active === true),
    type: 'select',
    required: true,
    options: [
      { value: 'true', label: '有效' },
      { value: 'false', label: '停用' },
    ],
  },
];
const OrgView = (state: OrgState) => {
  const target = state.updateTarget;
  const rows = state.employees.items.map(recordOf);
  return (
    <div class="console-page console-split" data-testid="kt-org-page">
      {state.organizations.length > 0 && (
        <aside class="console-split-tree" data-testid="kt-org-tree">
          <h3>组织架构</h3>
          <OrgChart
            tree={state.tree}
            counts={state.headcount.byOrg}
            total={state.headcount.total}
            selected={state.selectedOrg}
            collapsed={state.collapsed}
            onCollapse={state.collapseNode}
            onSelect={state.selectOrg}
          />
          <p class="console-hint" data-testid="kt-org-count-hint">
            {state.headcount.hint}
          </p>
          <p class="console-hint">
            {state.selectedOrg === undefined
              ? '未选择组织时展示全部有权限的员工'
              : '右侧列表已按选中组织过滤'}
          </p>
        </aside>
      )}
      <div class="console-split-main">
        {state.orgCommands}
        <ConsoleNotice message={state.notice} />
        {state.mayCreate ? (
          <ActionBar label="员工操作">
            <button
              type="button"
              class="secondary"
              data-testid="kt-org-create"
              onClick={state.openCreate}
            >
              新建员工
            </button>
            <FocusAnchor token={String(state.action === 'create')} />
          </ActionBar>
        ) : null}
        {state.mayReadEmployee && (
          <>
            <DirectoryToolbar directory={state.directory} />
            {state.orgHint && <p class="console-hint">{state.orgHint}</p>}
            <DataTable
              columns={orgColumns(state)}
              rows={rows}
              rowId={(row) => textOf(row.id, textOf(row.employeeNumber, 'row'))}
              caption={
                state.selectedOrg === undefined ? '员工清单（全部）' : '员工清单（按选中组织过滤）'
              }
              {...(state.loadError === '' ? {} : { error: state.loadError })}
              emptyTitle="该组织暂无员工"
              emptyDescription="调整组织筛选或先创建员工档案"
            />
          </>
        )}
        {state.detail && !state.action && (
          <DetailDrawer
            title={'员工详情 · ' + textOf(state.detail.displayName)}
            onClose={state.close}
          >
            <dl>
              {[
                ['工号', 'employeeNumber'],
                ['姓名', 'displayName'],
                ['邮箱', 'email'],
              ].map(([label, field]) => (
                <div>
                  <dt>{label}</dt>
                  <dd>{textOf(state.detail?.[field ?? ''], '—')}</dd>
                </div>
              ))}
              <dt>所属组织</dt>
              <dd>
                {textOf(
                  state.organizations.find((org) => org.id === state.detail?.organizationId)?.name,
                  '—',
                )}
              </dd>
              <dt>版本</dt>
              <dd>{typeof state.detail.version === 'number' ? state.detail.version : '—'}</dd>
              <dt>任职状态</dt>
              <dd>
                {typeof state.detail.active !== 'boolean'
                  ? '不可见'
                  : state.detail.active
                    ? '在职'
                    : '停用'}
              </dd>
            </dl>
            {state.mayUpdate && (
              <button
                class="secondary compact"
                type="button"
                onClick={() => {
                  if (state.detail) state.openUpdate(state.detail);
                }}
              >
                编辑员工
              </button>
            )}
          </DetailDrawer>
        )}
        {state.action === 'create' ? (
          <div data-testid="kt-org-form-create">
            <FormSection
              title="新建员工"
              description="员工必须归属当前公司下的有效组织；账号和角色在后续授权步骤配置。"
              fields={createEmployeeFields(state)}
              submitLabel="创建员工"
              error={state.actionError}
              onSubmit={(values) =>
                state.createSubmit(
                  '/api/v1/employees',
                  {
                    organizationId: values.organizationId,
                    employeeNumber: values.employeeNumber,
                    displayName: values.displayName,
                    email: values.email,
                  },
                  'POST',
                )
              }
            />
          </div>
        ) : null}
        {state.action === 'update' && target ? (
          <DetailDrawer
            key={String(target.id)}
            title={'编辑员工 · ' + textOf(target.displayName)}
            onClose={state.close}
          >
            <div data-testid="kt-org-form-update" onInputCapture={state.dirty}>
              <FormSection
                title={`更新员工 · ${textOf(target.employeeNumber, '')}`}
                description="更新显示名称或有效状态；字段权限和数据范围仍由服务器强制执行。"
                fields={updateEmployeeFields(state, target).filter((field) =>
                  Object.hasOwn(target, field.name),
                )}
                submitLabel="保存员工变更"
                error={state.actionError}
                onSubmit={(values) =>
                  state.updateSubmit(target, {
                    ...(values.displayName !== undefined &&
                    values.displayName !== target.displayName
                      ? { displayName: values.displayName }
                      : {}),
                    ...(values.active !== undefined && values.active !== String(target.active)
                      ? { active: values.active === 'true' }
                      : {}),
                    ...(values.email !== undefined && values.email !== target.email
                      ? { email: values.email }
                      : {}),
                    ...(values.organizationId && values.organizationId !== target.organizationId
                      ? { organizationId: values.organizationId }
                      : {}),
                  })
                }
              />
            </div>
          </DetailDrawer>
        ) : null}
        {state.disableConfirm ? (
          <ConfirmDialog
            title={`${state.disableConfirm.nextActive ? '确认复职员工' : '停用员工'} · ${textOf(target?.displayName)}`}
            message={
              state.disableConfirm.nextActive
                ? '员工恢复在职后仍需重新登录，过去的会话不会恢复。'
                : '停用会立即撤销该员工所有身份的有效会话。'
            }
            confirmLabel={
              state.disableConfirm.nextActive ? '确认复职并下线旧会话' : '确认停用并下线'
            }
            destructive={!state.disableConfirm.nextActive}
            onCancel={() => state.disableConfirm?.settle(false)}
            onConfirm={() => state.disableConfirm?.settle(true)}
          />
        ) : null}
      </div>
    </div>
  );
};

function organizationCommands(
  ports: ConsolePorts,
  rows: Signal<readonly Row[]>,
  id: string | undefined,
) {
  const target = rows.value.find((row) => row.id === id);
  return (
    <>
      {!ports.permissions.has('organization:read') &&
        ports.permissions.has('organization:create') && (
          <p>此岗位需要组织读取权限才能查看或维护已创建的组织。</p>
        )}
      <ObjectCommands
        key={id ?? 'root'}
        ports={ports}
        kind="organization"
        {...(target ? { target } : {})}
        refresh={async () => {
          if (ports.loaded('/api/v1/organizations'))
            rows.value = await readDirectory(ports, '/api/v1/organizations');
        }}
      />
    </>
  );
}

export function OrganizationConsolePage(ports: ConsolePorts) {
  const firstOrgPage = ports.initialView('/api/v1/organizations');
  const organizations = signal<readonly Row[]>(firstOrgPage.items.map(recordOf));
  const directory = peopleDirectory(ports, '/api/v1/employees');
  const detail = signal<Row | null>(null);
  let detailRequest = 0;
  const employees = directory.page;
  const selectedOrg = signal<string | undefined>(undefined);
  const loadError = signal('');
  const action = signal<null | 'create' | 'update'>(null);
  const actionError = signal('');
  const notice = signal('');
  const disableConfirm = signal<OrgState['disableConfirm']>(null);
  const updateTarget = signal<Row | null>(null);
  const collapsed = signal<ReadonlySet<string>>(new Set());
  const headcount = signal<OrgHeadcount>(orgHeadcountLoading());
  const tree = () => buildOrgTree(organizations.value);
  const mayCreate = ports.permissions.has('employee:create');
  const mayUpdate = ports.permissions.has('employee:update');
  const orgHint = signal(
    ports.viewError('/api/v1/organizations') ??
      (ports.loaded('/api/v1/organizations') ? '' : '组织目录不可见，仍可查询员工'),
  );
  // GOV-UX ②：人数徽章按 cursor 分页读尽可见员工后统计（首屏已拉的第一页直接复用）。
  let countRequest = 0;
  const refreshHeadcount = async (firstPage: typeof employees.value): Promise<void> => {
    const request = ++countRequest;
    const source = await loadPagedSource(ports.fetchPage, '/api/v1/employees', firstPage);
    if (request === countRequest) headcount.value = headcountOf(tree(), source);
  };
  async function loadTree() {
    if (firstOrgPage.nextCursor) {
      const source = await loadCompleteDirectory(
        ports.fetchPage,
        '/api/v1/organizations',
        firstOrgPage,
      );
      organizations.value = source.rows;
      if (!source.complete) orgHint.value = source.error || '组织目录未读尽';
    }
    if (ports.permissions.has('employee:read'))
      await refreshHeadcount(ports.initialView('/api/v1/employees'));
  }
  if (ports.loaded('/api/v1/organizations')) void loadTree();
  const collapseNode = (id: string, next: boolean): void => {
    const current = new Set(collapsed.value);
    if (next) current.add(id);
    else current.delete(id);
    collapsed.value = current;
  };

  const fetchByOrg = async (organization: string | undefined) => {
    if (!ports.permissions.has('employee:read')) {
      selectedOrg.value = organization;
      return;
    }
    await directory.apply({ organization: organization ?? '' });
    selectedOrg.value = directory.criteria.value.organization;
  };

  const runEmployeeAction = async (
    path: string,
    payload: Record<string, unknown>,
    method: 'POST' | 'PATCH',
  ): Promise<void> => {
    const current = action.value;
    const target = updateTarget.value;
    actionError.value = '';
    try {
      await ports.submit(path, payload, method);
    } catch (error) {
      if (action.value === current && updateTarget.value === target)
        actionError.value = failureMessage(error, '员工资料保存失败');
      return;
    }
    if (action.value === current && updateTarget.value === target) action.value = null;
    const name = textOf(payload.displayName);
    notice.value = method === 'POST' ? `已创建员工「${name}」` : `已更新员工「${name}」`;
    detail.value = null;
    await directory.refresh();
    if (ports.loaded('/api/v1/organizations')) {
      try {
        await refreshHeadcount(await ports.fetchPage('/api/v1/employees'));
      } catch (reason) {
        loadError.value = failureMessage(reason, '员工人数刷新失败');
      }
    }
  };

  let dirty = false;
  const discard = () => !dirty || globalThis.confirm('放弃当前员工尚未保存的修改？');
  const updateSubmit = async (target: Row, payload: Record<string, unknown>): Promise<void> => {
    if (target !== updateTarget.value) return;
    if (!Object.keys(payload).length) {
      notice.value = '员工资料没有变更';
      dirty = false;
      action.value = null;
      return;
    }
    const version = target.version;
    if (typeof version !== 'number') {
      actionError.value = '记录版本未知，请刷新后重试';
      return;
    }
    if (typeof payload.active === 'boolean' && payload.active !== target.active) {
      const accepted = await new Promise<boolean>((settle) => {
        disableConfirm.value = { settle, nextActive: payload.active === true };
      });
      disableConfirm.value = null;
      if (!accepted || target !== updateTarget.value) return;
    }
    await runEmployeeAction(
      '/api/v1/employees/' + textOf(target.id),
      { ...payload, version },
      'PATCH',
    );
    if (action.value === null) dirty = false;
  };

  const Page = () =>
    OrgView({
      directory,
      detail: detail.value,
      mayReadEmployee: ports.permissions.has('employee:read'),
      orgCommands: organizationCommands(ports, organizations, selectedOrg.value),
      dirty: () => {
        dirty = true;
      },
      close: () => {
        if (!discard()) return;
        dirty = false;
        ++detailRequest;
        detail.value = null;
        action.value = null;
        updateTarget.value = null;
        disableConfirm.value?.settle(false);
      },
      openDetail: (row) => {
        if (!discard()) return;
        dirty = false;
        const request = ++detailRequest;
        detail.value = null;
        action.value = null;
        void ports
          .fetchRecord('/api/v1/employees/' + textOf(row.id))
          .then((result) => {
            if (request === detailRequest) detail.value = result;
          })
          .catch((reason: unknown) => {
            if (request === detailRequest)
              loadError.value = failureMessage(reason, '员工详情读取失败');
          });
      },
      organizations: organizations.value,
      tree: tree(),
      selectedOrg: selectedOrg.value,
      employees: employees.value,
      loadError: loadError.value,
      action: action.value,
      actionError: actionError.value,
      notice: notice.value,
      disableConfirm: disableConfirm.value,
      updateTarget: updateTarget.value,
      mayCreate,
      mayUpdate,
      orgHint: orgHint.value || undefined,
      headcount: headcount.value,
      collapsed: collapsed.value,
      collapseNode,
      selectOrg: (id) => {
        void fetchByOrg(id);
      },
      openCreate: () => {
        if (!discard()) return;
        dirty = false;
        updateTarget.value = null;
        action.value = 'create';
        actionError.value = '';
        notice.value = '';
      },
      openUpdate: (row) => {
        if (!discard()) return;
        dirty = false;
        ++detailRequest;
        detail.value = null;
        disableConfirm.value?.settle(false);
        updateTarget.value = row;
        action.value = 'update';
        actionError.value = '';
        notice.value = '';
      },
      createSubmit: (path, payload, method) => runEmployeeAction(path, payload, method),
      updateSubmit,
    });
  return Page;
}
