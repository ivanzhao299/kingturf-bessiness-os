import { MINIMUM_PASSWORD_LENGTH } from '@kingturf/types';
import { ObjectCommands, readDirectory } from './object-commands';
import { useEffect, useState } from 'preact/hooks';
import { loadCompleteDirectory } from './paged-source';
import { peopleDirectory, DirectoryToolbar, type Directory } from './people-directory';
import { signal, type Signal } from '@preact/signals';
import {
  ActionBar,
  ConfirmDialog,
  DataTable,
  DetailDrawer,
  EmptyState,
  FormSection,
  StatusBadge,
  type DataTableColumn,
  type FormSectionField,
} from '@kingturf/ui';
import { failureMessage } from '../../shared/api-error-message';
import { ConsoleNotice } from '../../shared/console-notice';
import { FocusAnchor } from '../../shared/focus-anchor';
import { IdentityMatrix, type MatrixView } from './identity-matrix';
import { createMatrixState, type MatrixLens, type MatrixState } from './identity-matrix-state';
import {
  mayManageAssignments,
  mayManageIdentity,
  recordOf,
  textOf,
  type ConsolePorts,
} from './ports';

// UI-M2 身份与授权页：主列表（用户访问档案）+ 行级「查看」开用户 360 抽屉；
// 抽屉内聚合身份状态/角色/能力/数据范围/活跃会话，并提供启停、配置账号两类行级操作
//（端点与 identity-*-buttons/identity-state 既有流一致）。
// GOV-UX ①：原「分配角色/撤销角色」逐个弹窗表单由抽屉内「角色矩阵」替代——勾选即分配、
// 取消勾选经内联确认撤销，仍是同一条 /api/v1/assignments 写路径；授权角色度量降为
// 列表点行（查看）→ 勾选 = 2 步（少一次表单提交）。
type ProfileRow = Readonly<Record<string, unknown>>;

// UI-M2（G5 拆分）：列定义与渲染视图为纯展示职责，独立于状态工厂。
type IdentityState = Readonly<{
  ports: ConsolePorts;
  refresh: () => Promise<void>;
  profiles: { readonly items: readonly unknown[]; readonly nextCursor: string | null };
  directory: Directory;
  availableRoles: readonly ProfileRow[];
  loadError: string;
  rows: readonly ProfileRow[];
  selected: ProfileRow | null;
  activeForm: 'state' | 'provision' | null;
  actionError: string;
  notice: string;
  stateConfirm: Readonly<{ settle: (accepted: boolean) => void; nextActive: boolean }> | null;
  identityManage: boolean;
  matrix: MatrixView;
  open: (employeeId: string | null) => void;
  openForm: (form: 'state' | 'provision') => void;
  close: () => void;
  runAction: (
    path: string,
    payload: Record<string, unknown>,
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  ) => Promise<void>;
}>;

const identityColumns = (state: IdentityState): readonly DataTableColumn<ProfileRow>[] => [
  {
    key: 'employee',
    header: '员工',
    field: (row) => `${textOf(row.displayName)}（${textOf(row.employeeNumber)}）`,
  },
  { key: 'login', header: '登录名', field: (row) => textOf(row.loginName, '—') },
  {
    key: 'state',
    header: '账号状态',
    field: (row) => (row.identityActive === true ? 'active' : row.identityId ? 'disabled' : 'none'),
    render: (row) =>
      !Object.hasOwn(row, 'identityId') ? (
        '—'
      ) : row.identityId ? (
        <StatusBadge tone={row.identityActive === true ? 'success' : 'neutral'}>
          {row.identityActive === true ? '已启用' : '已停用'}
        </StatusBadge>
      ) : (
        <StatusBadge tone="info">未开通</StatusBadge>
      ),
  },
  {
    key: 'roles',
    header: '角色数',
    field: (row) => (Array.isArray(row.roles) ? row.roles.length : '—'),
  },
  {
    key: 'sessions',
    header: '未过期且未撤销的会话',
    field: (row) =>
      typeof row.activeSessionCount === 'number' ? String(row.activeSessionCount) : '—',
  },
  {
    key: 'actions',
    header: '操作',
    field: () => '访问详情',
    render: (row) => (
      <button
        type="button"
        class="secondary compact"
        disabled={typeof row.employeeId !== 'string'}
        data-testid="kt-identity-open"
        onClick={() => {
          state.open(typeof row.employeeId === 'string' ? row.employeeId : null);
        }}
      >
        访问详情
      </button>
    ),
  },
];

const IdentityView = (state: IdentityState) => (
  <div class="console-page" data-testid="kt-identity-page">
    <DirectoryToolbar directory={state.directory} identity roles={state.availableRoles} />
    <DataTable
      columns={identityColumns(state)}
      rows={state.rows}
      rowId={(row) => textOf(row.employeeId, textOf(row.employeeNumber, 'row'))}
      caption="账号与授权目录"
      {...(state.loadError === '' ? {} : { error: state.loadError })}
      emptyTitle="暂无用户档案"
      emptyDescription="开通身份后用户会出现在这里"
    />
    {state.selected === null ? <ConsoleNotice message={state.notice} /> : null}
    {state.selected ? (
      <DetailDrawer
        title={`用户 360 · ${textOf(state.selected.displayName, textOf(state.selected.employeeNumber, ''))}`}
        onClose={state.close}
        footer={
          <ActionBar label="用户行级操作">
            {state.identityManage &&
            typeof state.selected.identityId === 'string' &&
            typeof state.selected.identityVersion === 'number' ? (
              <button
                type="button"
                class="secondary"
                data-testid="kt-identity-action-state"
                onClick={() => {
                  state.openForm('state');
                }}
              >
                账号启停与下线
              </button>
            ) : null}
            {state.identityManage &&
            state.selected.identityId === null &&
            state.selected.employeeActive === true ? (
              <button
                type="button"
                class="secondary"
                data-testid="kt-identity-action-provision"
                onClick={() => {
                  state.openForm('provision');
                }}
              >
                配置登录账号
              </button>
            ) : null}
            <ConsoleNotice message={state.notice} />
          </ActionBar>
        }
      >
        <IdentitySummary row={state.selected} />
        <ObjectCommands
          key={textOf(state.selected.employeeId)}
          ports={state.ports}
          target={state.selected}
          kind="employee"
          refresh={state.refresh}
        />
        <p>
          已有能力：
          {Array.isArray(state.selected.capabilities)
            ? state.selected.capabilities.join('、') || '无'
            : '—'}
        </p>
        <p>
          直接数据范围：
          {Array.isArray(state.selected.directScopes)
            ? state.selected.directScopes
                .map(recordOf)
                .map((scope) =>
                  [scope.capability, scope.scope, scope.organizationId].filter(Boolean).join(' · '),
                )
                .join('、') || '无'
            : '—'}
        </p>
        <IdentityMatrix {...state.matrix} />
        {state.activeForm === 'state' && typeof state.selected.identityId === 'string' ? (
          <IdentityStateForm
            row={state.selected}
            onSubmit={state.runAction}
            error={state.actionError}
          />
        ) : null}
        {state.activeForm === 'provision' ? (
          <ProvisionForm
            row={state.selected}
            onSubmit={state.runAction}
            error={state.actionError}
          />
        ) : null}
        <FocusAnchor token={state.activeForm ?? ''} />
        {state.stateConfirm ? (
          <ConfirmDialog
            title={`${state.stateConfirm.nextActive ? '确认启用账号' : '确认停用账号'} · ${textOf(state.selected.displayName)}`}
            message={`此次变更会撤销该身份的全部未撤销会话。${typeof state.selected.activeSessionCount === 'number' ? `列表加载时显示 ${String(state.selected.activeSessionCount)} 个未过期且未撤销的会话。` : '会话数量不可见。'}实际撤销数以事务审计为准。${state.stateConfirm.nextActive ? '用户需重新登录，先前会话不会恢复。' : '用户将立即下线。'}`}
            confirmLabel={state.stateConfirm.nextActive ? '确认启用并下线旧会话' : '确认停用并下线'}
            destructive={!state.stateConfirm.nextActive}
            onCancel={() => state.stateConfirm?.settle(false)}
            onConfirm={() => state.stateConfirm?.settle(true)}
          />
        ) : null}
        {!state.activeForm &&
        Array.isArray(state.selected.roles) &&
        state.selected.roles.length === 0 ? (
          <EmptyState title="该用户暂无角色" description="在上方角色矩阵勾选角色后即可获得能力" />
        ) : null}
      </DetailDrawer>
    ) : null}
  </div>
);

// UI-M2（G2 压平）：刷新后角色清单去重合并（纯函数，避免工厂内嵌套层级）。
const mergeRoles = (current: ProfileRow[], incoming: readonly unknown[]): void => {
  for (const item of incoming) {
    const record = recordOf(item);
    if (typeof record.id === 'string' && !current.some((role) => role.id === record.id))
      current.push(record);
  }
};

// 矩阵视图Props：信号当前值 + 事件转发（视图保持纯展示）。
const matrixView = (
  matrix: MatrixState,
  mayManage: boolean,
  currentId: string | null,
): MatrixView => ({
  model: matrix.model(),
  lens: matrix.lens.value,
  onLens: (lens: MatrixLens) => {
    matrix.lens.value = lens;
  },
  query: matrix.query.value,
  onQuery: (value) => {
    matrix.query.value = value;
  },
  focusOnly: matrix.focusOnly.value,
  onFocusOnly: (value) => {
    matrix.focusOnly.value = value;
  },
  currentId,
  mayManage,
  busy: matrix.busy.value,
  pending: matrix.pending.value,
  onConfirm: matrix.confirmRevoke,
  onCancel: matrix.cancelRevoke,
  error: matrix.error.value,
  hint: matrix.hint.value,
  onToggleRole: matrix.toggleRole,
  onTogglePermission: matrix.togglePermission,
});

function RoleDirectory({
  rows,
  error,
  ports,
  refreshRoles,
}: Readonly<{
  refreshRoles: () => Promise<void>;
  rows: readonly ProfileRow[];
  error: string;
  ports: ConsolePorts;
}>) {
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<ProfileRow | null>(null);
  const [items, setItems] = useState<readonly ProfileRow[]>([]);
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!selected) return;
    let current = true;
    async function load(path: string) {
      if (revision) return readDirectory(ports, path);
      const message = ports.viewError(path);
      if (message) throw new Error(message);
      const source = await loadCompleteDirectory(ports.fetchPage, path, ports.initialView(path));
      if (!source.complete) throw new Error(source.error);
      return source.rows;
    }
    setItems([]);
    if (!ports.loaded('/api/v1/grants')) {
      setStatus('当前岗位无法查看角色授权');
      return;
    }
    setStatus('正在读取授权');
    void Promise.all([
      load('/api/v1/grants'),
      ports.loaded('/api/v1/permissions') ? load('/api/v1/permissions') : Promise.resolve([]),
    ])
      .then(([grants, permissions]) => {
        if (!current) return;
        const matches = grants
          .filter((grant) => grant.roleId === selected.id)
          .map((grant) => ({
            ...grant,
            capability:
              permissions.find((p) => p.id === grant.permissionId)?.capability ??
              grant.permissionId,
          }));
        setItems(matches);
        setStatus(matches.length ? '' : '此角色暂无授权');
      })
      .catch((reason: unknown) => {
        if (current) setStatus(failureMessage(reason, '授权读取失败'));
      });
    return () => {
      current = false;
    };
  }, [ports, selected, revision]);
  if (!ports.loaded('/api/v1/roles'))
    return (
      <section>
        <ObjectCommands kind="role" ports={ports} refresh={refreshRoles} />
        <p>此岗位需要角色读取权限才能查看或维护已创建的角色。</p>
      </section>
    );
  return (
    <section>
      <ObjectCommands kind="role" ports={ports} refresh={refreshRoles} />
      <label>
        查询角色{' '}
        <input
          type="search"
          value={query}
          onInput={(e) => {
            setQuery(e.currentTarget.value);
          }}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <DataTable
        caption="角色目录"
        rows={rows.filter((row) =>
          [row.name, row.code].some((v) =>
            textOf(v).toLowerCase().includes(query.trim().toLowerCase()),
          ),
        )}
        rowId={(row) => textOf(row.id)}
        columns={[
          { key: 'code', header: '角色编码', field: (row) => textOf(row.code) },
          { key: 'name', header: '角色名称', field: (row) => textOf(row.name) },
          {
            key: 'access',
            header: '操作',
            field: () => '角色权限',
            render: (row) => (
              <button
                class="secondary compact"
                type="button"
                onClick={() => {
                  setSelected(row);
                }}
              >
                角色权限
              </button>
            ),
          },
        ]}
      />
      {selected && (
        <DetailDrawer
          title={'角色权限 · ' + textOf(selected.name)}
          onClose={() => {
            setSelected(null);
          }}
        >
          {status && <p role="status">{status}</p>}
          <ObjectCommands
            key={textOf(selected.id)}
            kind="role"
            ports={ports}
            target={selected}
            refresh={() => {
              setRevision((v) => v + 1);
              return Promise.resolve();
            }}
          />
          {items.map((grant) => (
            <p>
              {textOf(grant.capability)} ·{' '}
              {Array.isArray(grant.scopes) ? grant.scopes.join('、') : '—'} ·{' '}
              {Array.isArray(grant.fields) ? '可读字段：' + grant.fields.join('、') : '全部字段'}
            </p>
          ))}
        </DetailDrawer>
      )}
    </section>
  );
}

export function IdentityConsolePage(ports: ConsolePorts) {
  const profilePath = '/api/v1/user-access-profiles';
  const rawView = recordOf(ports.views().find((view) => view.path === profilePath)?.value);
  const roles = ports.initialView('/api/v1/roles').items.map(recordOf);
  const readable = rawView.readableFields;
  const directory = peopleDirectory(
    ports,
    '/api/v1/user-access-profiles',
    Array.isArray(readable) && !readable.includes('identityId') ? '' : 'accounts',
  );
  const profiles = directory.page;
  const mayReadProfiles =
    ports.permissions.has('authorization:read') || ports.permissions.has('identity:read');
  const roleTab = signal(!mayReadProfiles);
  const roleCatalog = signal<readonly ProfileRow[]>(roles);
  const roleError = signal(ports.viewError('/api/v1/roles') ?? '');
  if (ports.loaded('/api/v1/roles') && ports.initialView('/api/v1/roles').nextCursor) {
    void loadCompleteDirectory(
      ports.fetchPage,
      '/api/v1/roles',
      ports.initialView('/api/v1/roles'),
    ).then((result) => {
      roleCatalog.value = result.rows;
      roleError.value = result.error;
    });
  }
  const loadError = signal('');
  const selectedId = signal<string | null>(null);
  const activeForm = signal<null | 'state' | 'provision'>(null);
  const actionError = signal('');
  const notice = signal('');
  const stateConfirm = signal<IdentityState['stateConfirm']>(null);

  const identityManage = mayManageIdentity(ports.permissions);
  const assignmentManage = mayManageAssignments(ports.permissions);

  const rows = () => profiles.value.items.map(recordOf);
  const detail = signal<ProfileRow | null>(null);
  let readGeneration = 0;
  const selected = () =>
    detail.value ?? rows().find((row) => row.employeeId === selectedId.value) ?? null;
  const readDetail = async (id: string) => {
    const generation = ++readGeneration;
    try {
      const result = await ports.fetchPage(profilePath, { employeeId: id, limit: '1' });
      if (generation !== readGeneration || selectedId.value !== id) return;
      const row = result.items.map(recordOf).find((item) => item.employeeId === id);
      if (row) detail.value = row;
      else {
        selectedId.value = null;
        detail.value = null;
        loadError.value = '此账号已不可见，请重新查询';
      }
    } catch (reason) {
      if (generation === readGeneration && selectedId.value === id)
        loadError.value = failureMessage(reason, '访问详情读取失败');
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      await directory.refresh();
      if (selectedId.value) await readDetail(selectedId.value);
      if (ports.loaded('/api/v1/roles')) {
        const fresh = await ports.fetchPage('/api/v1/roles');
        mergeRoles(roles, fresh.items);
      }
      loadError.value = '';
    } catch (error) {
      loadError.value = error instanceof Error ? error.message : '用户访问档案加载失败';
    }
  };
  const matrix = createMatrixState(
    ports,
    () => {
      const row = selected();
      return row ? [row] : [];
    },
    () => roles,
    refresh,
    notice,
  );

  const runAction: ActionSubmit = async (path, payload, method) => {
    const form = activeForm.value;
    const employeeId = selectedId.value;
    actionError.value = '';
    notice.value = '';
    const current = selected();
    if (
      form === 'state' &&
      typeof payload.active === 'boolean' &&
      payload.active === current?.identityActive
    ) {
      notice.value = '账号状态未变，无需提交';
      return;
    }
    if (
      form === 'state' &&
      typeof payload.active === 'boolean' &&
      payload.active !== current?.identityActive
    ) {
      const accepted = await new Promise<boolean>((settle) => {
        stateConfirm.value = { settle, nextActive: payload.active === true };
      });
      stateConfirm.value = null;
      if (!accepted) return;
    }
    if (selectedId.value !== employeeId || activeForm.value !== form) return;
    const failure = form === 'state' ? '账号状态更新失败' : '开通登录账号失败';
    try {
      await ports.submit(path, payload, method);
    } catch (error) {
      if (activeForm.value === form && selectedId.value === employeeId)
        actionError.value = failureMessage(error, failure);
      return;
    }
    if (activeForm.value === form && selectedId.value === employeeId) activeForm.value = null;
    notice.value = form === 'state' ? '已更新账号状态' : '已开通登录账号';
    await refresh();
  };

  const AccountView = () =>
    IdentityView({
      ports,
      refresh,
      profiles: profiles.value,
      directory,
      availableRoles: roleCatalog.value,
      loadError: loadError.value,
      rows: rows(),
      selected: selected(),
      activeForm: activeForm.value,
      actionError: actionError.value,
      notice: notice.value,
      stateConfirm: stateConfirm.value,
      identityManage,
      matrix: matrixView(matrix, assignmentManage, selectedId.value),
      open: (employeeId) => {
        ++readGeneration;
        detail.value = null;
        selectedId.value = employeeId;
        if (employeeId) void readDetail(employeeId);
        activeForm.value = null;
        actionError.value = '';
        notice.value = '';
        matrix.error.value = '';
        matrix.cancelRevoke();
      },
      openForm: (form) => {
        activeForm.value = form;
        actionError.value = '';
        notice.value = '';
        matrix.error.value = '';
      },
      close: () => {
        ++readGeneration;
        detail.value = null;
        stateConfirm.value?.settle(false);
        selectedId.value = null;
      },
      runAction,
    });
  return () => (
    <IdentityDirectoryTabs
      ports={ports}
      mayReadProfiles={mayReadProfiles}
      roleTab={roleTab}
      roleCatalog={roleCatalog}
      roleError={roleError}
      roles={roles}
      AccountView={AccountView}
    />
  );
}

type IdentityDirectoryTabsProps = Readonly<{
  ports: ConsolePorts;
  mayReadProfiles: boolean;
  roleTab: Signal<boolean>;
  roleCatalog: Signal<readonly ProfileRow[]>;
  roleError: Signal<string>;
  roles: ProfileRow[];
  AccountView: () => ReturnType<typeof IdentityView>;
}>;

const IdentityDirectoryTabs = ({
  ports,
  mayReadProfiles,
  roleTab,
  roleCatalog,
  roleError,
  roles,
  AccountView,
}: IdentityDirectoryTabsProps) => (
  <>
    {ports.loaded('/api/v1/roles') && (
      <nav class="action-bar" aria-label="访问管理目录">
        {mayReadProfiles && (
          <button
            class="secondary compact"
            type="button"
            aria-pressed={!roleTab.value}
            onClick={() => {
              roleTab.value = false;
            }}
          >
            登录账号
          </button>
        )}
        <button
          class="secondary compact"
          type="button"
          aria-pressed={roleTab.value}
          onClick={() => {
            roleTab.value = true;
          }}
        >
          角色与权限
        </button>
      </nav>
    )}
    {roleTab.value ? (
      <RoleDirectory
        ports={ports}
        rows={roleCatalog.value}
        error={roleError.value}
        refreshRoles={async () => {
          if (ports.loaded('/api/v1/roles')) {
            roleCatalog.value = await readDirectory(ports, '/api/v1/roles');
            mergeRoles(roles, roleCatalog.value);
          }
        }}
      />
    ) : (
      <AccountView />
    )}
  </>
);

const IdentitySummary = ({ row }: Readonly<{ row: ProfileRow }>) => (
  <div class="console-summary" data-testid="kt-identity-summary">
    <p>
      <span class="console-label">登录名</span> {textOf(row.loginName, '—')}
      <span class="console-label">员工状态</span>
      <StatusBadge tone={row.employeeActive === true ? 'success' : 'neutral'}>
        {typeof row.employeeActive !== 'boolean' ? '不可见' : row.employeeActive ? '在职' : '停用'}
      </StatusBadge>
    </p>
    <p>
      <span class="console-label">未过期且未撤销的会话</span>{' '}
      {typeof row.activeSessionCount === 'number' ? String(row.activeSessionCount) : '—'}
      <span class="console-label">能力</span>
      {Array.isArray(row.capabilities) ? String(row.capabilities.length) : '—'} 项
      <span class="console-label">数据范围</span>
      {Array.isArray(row.directScopes) ? String(row.directScopes.length) : '—'} 项
    </p>
    <div class="console-chips" data-testid="kt-identity-roles">
      {(Array.isArray(row.roles) ? row.roles : []).map((role) => {
        const record = recordOf(role);
        return (
          <span class="console-chip" data-testid="kt-identity-role-chip">
            <StatusBadge tone="info">{textOf(record.code)}</StatusBadge> {textOf(record.name)}
          </span>
        );
      })}
    </div>
  </div>
);

type ActionSubmit = (
  path: string,
  payload: Record<string, unknown>,
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
) => Promise<void>;

const IdentityStateForm = ({
  row,
  onSubmit,
  error,
}: Readonly<{ row: ProfileRow; onSubmit: ActionSubmit; error: string }>) => {
  const fields: readonly FormSectionField[] = [
    {
      name: 'active',
      label: '账号状态',
      value: String(row.identityActive === true),
      type: 'select',
      required: true,
      options: [
        { value: 'true', label: '启用' },
        { value: 'false', label: '停用并强制下线' },
      ],
    },
  ];
  return (
    <div data-testid="kt-identity-form-state">
      <FormSection
        title="账号启停与会话管理"
        description={`停用或启用都会撤销该身份的全部未撤销会话。${typeof row.activeSessionCount === 'number' ? `列表加载时显示 ${String(row.activeSessionCount)} 个未过期且未撤销的会话。` : '会话数量不可见。'}启用后用户需要重新登录，先前会话不会恢复。`}
        fields={fields}
        submitLabel="停用或启用账号"
        error={error}
        onSubmit={(values) =>
          onSubmit(
            `/api/v1/identities/${String(row.identityId)}/state`,
            {
              expectedVersion: row.identityVersion,
              active: values.active === 'true',
              revokeSessions: true,
            },
            'PATCH',
          )
        }
      />
    </div>
  );
};

const ProvisionForm = ({
  row,
  onSubmit,
  error,
}: Readonly<{ row: ProfileRow; onSubmit: ActionSubmit; error: string }>) => {
  const fields: readonly FormSectionField[] = [
    { name: 'login', label: '登录名', required: true, minLength: 3, maxLength: 120 },
    {
      name: 'password',
      label: '临时密码',
      type: 'password',
      required: true,
      minLength: MINIMUM_PASSWORD_LENGTH,
      hint: `至少 ${String(MINIMUM_PASSWORD_LENGTH)} 个字符（按 Unicode 码点计数）。账号首次登录将被强制修改密码。`,
    },
  ];
  return (
    <div data-testid="kt-identity-form-provision">
      <FormSection
        title="配置登录账号"
        description="登录名必须唯一；密码只在本次提交中发送，不会在页面回显。"
        fields={fields}
        submitLabel="开通登录账号"
        error={error}
        onSubmit={(values) =>
          onSubmit(
            `/api/v1/employees/${String(row.employeeId)}/identity`,
            { login: values.login, password: values.password, createOnly: true },
            'PUT',
          )
        }
      />
    </div>
  );
};
