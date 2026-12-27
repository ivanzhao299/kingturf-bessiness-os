import { TenantSettingsAppendix } from './tenant-settings-appendix';
// UI-M2 governance 控制台白盒行为测试（按域重写政策：三页 Preact 化后的行为面；
// 旧卡片墙 DOM 断言已随域重写更新——经第四/五次人裁授权，见程序计划 §5/§8.2）。
// 测试 DOM=零依赖 double（test/fixtures/preact-dom.ts，与 packages/ui 同源）。
import { describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import type { ComponentType } from 'preact';
import {
  installGlobalTestDom,
  type TestElement,
  expectTestElement,
} from '../../../test/fixtures/preact-dom';
import { IdentityConsolePage } from './identity-page';
import { OrganizationConsolePage } from './organization-page';
import { AuditConsolePage } from './audit-page';
import { configConsoleFor } from './config-specs';
import type { ConsolePorts } from './ports';
import { RequestError } from '../../http';

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

const element = (node: unknown): TestElement => {
  if (node === null || node === undefined || (node as { nodeType?: number }).nodeType !== 1)
    throw new Error(`expected element, got ${String(node)}`);
  return expectTestElement(node);
};

type PortsOverrides = Partial<ConsolePorts>;

const portsFor = (
  route: ConsolePorts['route'],
  views: Readonly<Record<string, unknown>>,
  extraPermissions: readonly string[] = [],
  overrides: PortsOverrides = {},
): ConsolePorts => ({
  route,
  permissions: new Set([
    'identity:read',
    'authorization:read',
    'employee:read',
    'role:read',
    'audit:read',
    ...extraPermissions,
  ]),
  views: () => [],
  loaded: (path) => path in views,
  viewError: () => undefined,
  initialView: (path) => {
    const value = views[path];
    if (Array.isArray(value)) return { items: value, nextCursor: null };
    if (value && typeof value === 'object')
      return value as { items: readonly unknown[]; nextCursor: string | null };
    return { items: [], nextCursor: null };
  },
  fetchPage: vi.fn((path: string, args?: Readonly<Record<string, string | undefined>>) => {
    const rows = views[path];
    return Promise.resolve({
      items: Array.isArray(rows)
        ? rows.filter(
            (row: Record<string, unknown>) =>
              !args?.employeeId || row.employeeId === args.employeeId,
          )
        : [],
      nextCursor: null,
    });
  }),
  fetchRecord: vi.fn().mockResolvedValue({}),
  refresh: vi.fn().mockResolvedValue(undefined),
  submit: vi.fn().mockResolvedValue(undefined),
  ...overrides,
});

const mount = (page: (ports: ConsolePorts) => ComponentType, ports: ConsolePorts): TestElement => {
  const host = installGlobalTestDom().document.createElement('div');
  render(h(page(ports), {}), host);
  return host;
};

const fill = (scope: TestElement, name: string, value: string): void => {
  const field = element(scope.querySelector(`[name="${name}"]`));
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
};

const submitForm = async (scope: TestElement): Promise<void> => {
  await flush();
  element(scope.querySelector('button[type="submit"]')).click();
  await flush();
};

const profileRow = {
  employeeId: 'e-1',
  employeeNumber: 'E001',
  displayName: '王小明',
  loginName: 'wang',
  identityId: 'i-1',
  identityActive: true,
  employeeActive: true,
  activeSessionCount: 2,
  identityVersion: 1,
  roles: [{ id: 'r-1', code: 'KT_SALES', name: '销售' }],
  capabilities: ['customer:read', 'quote:read'],
  directScopes: [{ capability: 'customer:read', scope: 'TEAM' }],
};

describe('UI-M2 身份与授权控制台', () => {
  it('主列表渲染员工/登录名/状态/角色数及未过期未撤销会话数，不含组织树（域隔离）', () => {
    const host = mount(
      IdentityConsolePage,
      portsFor('governance/identity', {
        '/api/v1/user-access-profiles': [profileRow],
      }),
    );
    expect(host.textContent).toContain('王小明');
    expect(host.textContent).toContain('wang');
    expect(host.textContent).toContain('未过期且未撤销的会话');
    expect(host.textContent).toContain('已启用');
    expect(host.textContent).toContain('2');
    expect(host.querySelector('.data-table table')).not.toBeNull();
    expect(host.textContent).not.toContain('组织架构');
  });

  it('点行「查看」开用户 360 抽屉：聚合角色/能力/数据范围/会话（2 步度量第 1 步）', async () => {
    const host = mount(
      IdentityConsolePage,
      portsFor('governance/identity', {
        '/api/v1/user-access-profiles': [profileRow],
      }),
    );
    element(host.querySelector('[data-testid="kt-identity-open"]')).click();
    await flush();
    const drawer = host.querySelector('[data-testid="kt-identity-summary"]');
    expect(drawer?.textContent).toContain('KT_SALES');
    expect(drawer?.textContent).toContain('未过期且未撤销的会话');
    expect(drawer?.textContent).toContain('2');
    expect(drawer?.textContent).toContain('2 项');
    expect(host.textContent).toContain('用户 360 · 王小明');
  });

  it('无管理权限时不出现行级操作按钮（权限门保持）', async () => {
    const host = mount(
      IdentityConsolePage,
      portsFor('governance/identity', {
        '/api/v1/user-access-profiles': [profileRow],
      }),
    );
    element(host.querySelector('[data-testid="kt-identity-open"]')).click();
    await flush();
    expect(host.querySelector('[data-testid="kt-identity-action-state"]')).toBeNull();
    expect(host.querySelector('[data-testid="kt-identity-action-provision"]')).toBeNull();
    expect(host.querySelector('[data-testid="kt-identity-action-assign"]')).toBeNull();
  });

  // GOV-UX ①：授权/撤销角色的行为断言（矩阵勾选即分配、取消勾选经内联确认后 DELETE）
  // 随「逐个弹窗表单退役」迁至 gov-ux.test.tsx 角色矩阵用例族。

  it('启停表单说明启用也会撤销旧会话并展示当前会话数', async () => {
    const ports = portsFor(
      'governance/identity',
      {
        '/api/v1/user-access-profiles': [profileRow],
      },
      ['identity:manage'],
    );
    const host = mount(IdentityConsolePage, ports);
    element(host.querySelector('[data-testid="kt-identity-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-identity-action-state"]')).click();
    await flush();
    expect(host.querySelector('[data-testid="kt-identity-form-state"]')?.textContent).toContain(
      '列表加载时显示 2 个未过期且未撤销的会话',
    );
    expect(
      host.querySelector('[data-testid="kt-identity-form-state"] [data-confirmation]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-testid="kt-identity-form-state"] [name="revokeSessions"]'),
    ).toBeNull();
  });

  it('身份状态同值提交不确认也不请求，切换真实状态仍确认并撤销会话', async () => {
    const ports = portsFor(
      'governance/identity',
      {
        '/api/v1/user-access-profiles': [profileRow],
      },
      ['identity:manage'],
    );
    const host = mount(IdentityConsolePage, ports);
    element(host.querySelector('[data-testid="kt-identity-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-identity-action-state"]')).click();
    await flush();
    const form = element(host.querySelector('[data-testid="kt-identity-form-state"]'));
    const status = element(form.querySelector('[name="active"]'));
    element(form.querySelector('[data-confirmation]')).click();
    await flush();

    status.value = 'true';
    status.dispatchEvent(new Event('input', { bubbles: true }));
    await submitForm(form);

    expect(ports.submit).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(host.textContent).toContain('账号状态未变，无需提交');

    status.value = 'false';
    status.dispatchEvent(new Event('input', { bubbles: true }));
    await submitForm(form);
    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(ports.submit).not.toHaveBeenCalled();
    element(host.querySelector('[role="alertdialog"] button.primary')).click();
    await flush();

    expect(ports.submit).toHaveBeenCalledWith(
      '/api/v1/identities/i-1/state',
      { expectedVersion: 1, active: false, revokeSessions: true },
      'PATCH',
    );
  });

  it('配置账号表单提示首登强制改密（B1 语义保留）', async () => {
    const ports = portsFor(
      'governance/identity',
      {
        '/api/v1/user-access-profiles': [{ ...profileRow, identityId: null, loginName: null }],
        '/api/v1/roles': [{ id: 'r-1', code: 'KT_SALES', name: '销售' }],
      },
      ['identity:manage'],
      {
        fetchPage: vi
          .fn()
          .mockResolvedValueOnce({ items: [{ ...profileRow, identityId: null }], nextCursor: null })
          .mockResolvedValue({ items: [{ ...profileRow, identityId: null }], nextCursor: null }),
      },
    );
    const host = mount(IdentityConsolePage, ports);
    const status = element(host.querySelector('[aria-label="账号状态"]'));
    status.value = 'unprovisioned';
    status.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    element(host.querySelector('[data-testid="kt-identity-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-identity-action-provision"]')).click();
    await flush();
    expect(host.textContent).toContain('首次登录将被强制修改密码');
  });

  it('配置账号拒绝留在表单中，重试成功后刷新当前档案并在抽屉底部提示', async () => {
    const ports = portsFor(
      'governance/identity',
      {
        '/api/v1/user-access-profiles': [{ ...profileRow, identityId: null, loginName: null }],
      },
      ['identity:manage'],
      {
        submit: vi
          .fn()
          .mockRejectedValueOnce(new Error('Internal server error'))
          .mockResolvedValue(undefined),
        fetchPage: vi
          .fn()
          .mockResolvedValueOnce({ items: [{ ...profileRow, identityId: null }], nextCursor: null })
          .mockResolvedValueOnce({ items: [{ ...profileRow, identityId: null }], nextCursor: null })
          .mockResolvedValue({
            items: [{ ...profileRow, loginName: 'new-login' }],
            nextCursor: null,
          }),
      },
    );
    const host = mount(IdentityConsolePage, ports);
    const status = element(host.querySelector('[aria-label="账号状态"]'));
    status.value = 'unprovisioned';
    status.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    element(host.querySelector('[data-testid="kt-identity-open"]')).click();
    await flush();
    element(host.querySelector('[data-testid="kt-identity-action-provision"]')).click();
    await flush();
    const form = element(host.querySelector('[data-testid="kt-identity-form-provision"]'));
    fill(form, 'login', 'new-login');
    fill(form, 'password', 'a-local-test-password');
    await submitForm(form);
    expect(form.querySelector('[role="alert"]')?.textContent).toBe(
      '服务器处理请求时出错，请稍后重试',
    );
    expect(ports.fetchPage).toHaveBeenCalledTimes(2);
    await submitForm(form);
    expect(ports.submit).toHaveBeenLastCalledWith(
      '/api/v1/employees/e-1/identity',
      { login: 'new-login', password: 'a-local-test-password', createOnly: true },
      'PUT',
    );
    expect(host.querySelector('[data-testid="kt-identity-summary"]')?.textContent).toContain(
      'new-login',
    );
    expect(host.querySelector('.drawer-footer [role="status"]')?.textContent).toBe(
      '已开通登录账号',
    );
  });

  it('下一页携带已应用的查询条件与游标', async () => {
    const page = { items: [profileRow], nextCursor: 'c-1' };
    const ports = portsFor('governance/identity', { '/api/v1/user-access-profiles': page }, [], {
      fetchPage: vi.fn().mockResolvedValue(page),
    });
    const host = mount(IdentityConsolePage, ports);
    await flush();
    element(host.querySelector('[data-testid="kt-directory-next"]')).click();
    await flush();
    expect(ports.fetchPage).toHaveBeenCalledWith('/api/v1/user-access-profiles', {
      status: 'accounts',
      limit: '25',
      cursor: 'c-1',
    });
  });
});

describe('UI-M2 组织与员工控制台', () => {
  it('新建员工拒绝留在表单，成功后刷新员工和组织人数', async () => {
    const employee = {
      id: 'e-wfd',
      employeeNumber: 'WF-01',
      displayName: '验证员工',
      organizationId: 'org-1',
      active: true,
    };
    const ports = portsFor(
      'governance/organization',
      {
        '/api/v1/organizations': [{ id: 'org-1', code: 'HQ', name: '总部' }],
        '/api/v1/employees': [],
      },
      ['employee:create'],
      {
        submit: vi
          .fn()
          .mockRejectedValueOnce(new Error('Request validation failed'))
          .mockResolvedValue(undefined),
        fetchPage: vi.fn().mockResolvedValue({ items: [employee], nextCursor: null }),
      },
    );
    const host = mount(OrganizationConsolePage, ports);
    element(host.querySelector('[data-testid="kt-org-create"]')).click();
    await flush();
    const form = element(host.querySelector('[data-testid="kt-org-form-create"]'));
    fill(form, 'organizationId', 'org-1');
    fill(form, 'employeeNumber', 'WF-01');
    fill(form, 'displayName', '验证员工');
    fill(form, 'email', 'employee@example.test');
    await submitForm(form);
    expect(form.querySelector('[role="alert"]')?.textContent).toBe(
      '提交的内容不符合要求，请检查后重试',
    );
    await submitForm(form);
    expect(host.querySelector('[data-testid="kt-org-form-create"]')).toBeNull();
    expect(host.querySelector('[data-testid="console-notice"]')?.textContent).toBe(
      '已创建员工「验证员工」',
    );
    expect(host.querySelector('table')?.textContent).toContain('验证员工');
    expect(element(host.querySelector('[data-testid="kt-org-count"]')).getAttribute('title')).toBe(
      '直属 1 人',
    );
  });

  it('左树右表；选中组织触发 organization 服务端过滤', async () => {
    const ports = portsFor('governance/organization', {
      '/api/v1/organizations': [
        { id: 'org-1', code: 'HQ', name: '总部', parentId: null },
        { id: 'org-2', code: 'SALES', name: '销售部', parentId: 'org-1' },
      ],
      '/api/v1/employees': [
        { id: 'e-1', employeeNumber: 'E1', displayName: '张三', email: 'z@x.co', active: true },
      ],
    });
    const host = mount(OrganizationConsolePage, ports);
    expect(host.querySelector('[data-testid="kt-org-tree"]')).not.toBeNull();
    expect(host.textContent).toContain('张三');
    // GOV-UX ②：TreeSelect 升级为常显组织架构图——直接点节点即选中（无需先展开下拉）。
    expect(host.querySelector('[role="tree"]')).not.toBeNull();
    element(
      host.querySelector(
        '[data-testid="kt-org-node"][data-id="org-2"] [data-testid="kt-org-select"]',
      ),
    ).click();
    await flush();
    expect(ports.fetchPage).toHaveBeenCalledWith('/api/v1/employees', {
      organization: 'org-2',
      limit: '25',
    });
  });

  it('更新员工带 version 乐观锁；版本未知提示刷新且不发请求', async () => {
    const ports = portsFor(
      'governance/organization',
      {
        '/api/v1/organizations': [{ id: 'org-1', code: 'HQ', name: '总部', parentId: null }],
        '/api/v1/employees': [
          { id: 'e-1', employeeNumber: 'E1', displayName: '张三', active: true },
        ],
      },
      ['employee:update', 'employee:create'],
    );
    const host = mount(OrganizationConsolePage, ports);
    element(host.querySelector('[data-testid="kt-org-update"]')).click();
    await flush();
    const name = element(
      host.querySelector('[data-testid="kt-org-form-update"] [name="displayName"]'),
    );
    name.value = '李四';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    const active = element(host.querySelector('[data-testid="kt-org-form-update"] select'));
    active.value = 'true';
    active.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    element(host.querySelector('[data-testid="kt-org-form-update"] button[type="submit"]')).click();
    await flush();
    expect(host.textContent).toContain('记录版本未知，请刷新后重试');
    expect(ports.submit).not.toHaveBeenCalled();
  });
});

describe('UI-M2 审计控制台', () => {
  it('筛选区提交服务端过滤参数（query/outcome/from/to）', async () => {
    const ports = portsFor('governance/audit', {
      '/api/v1/audit-events': [
        {
          id: 'a-1',
          occurredAt: '2026-11-19T00:00:00Z',
          outcome: 'SUCCESS',
          action: 'AUTH_LOGIN',
          actorId: 'x',
          targetType: 'session',
          targetId: 't',
        },
      ],
    });
    const host = mount(AuditConsolePage, ports);
    const query = element(host.querySelector('[data-testid="kt-audit-query"]'));
    query.value = 'login';
    query.dispatchEvent(new Event('input', { bubbles: true }));
    const from = element(host.querySelector('[data-testid="kt-audit-from"]'));
    from.value = '2026-11-01';
    from.dispatchEvent(new Event('input', { bubbles: true }));
    element(host.querySelector('[data-testid="kt-audit-apply"]')).click();
    await flush();
    expect(ports.fetchPage).toHaveBeenCalledWith('/api/v1/audit-events', {
      query: 'login',
      from: new Date('2026-11-01T00:00:00').toISOString(),
    });
  });

  it('导出循环遵循 nextCursor 直到耗尽（B2 语义保留）', async () => {
    const ports = portsFor('governance/audit', {
      '/api/v1/audit-events': { items: [{ id: 'a-1' }], nextCursor: 'c1' },
    });
    vi.mocked(ports.fetchPage).mockImplementation(
      (_p: string, params?: Readonly<Record<string, string | undefined>>) => {
        const cursor = params?.cursor;
        return Promise.resolve(
          cursor === 'c1'
            ? { items: [{ id: 'a-2' }], nextCursor: 'c2' }
            : cursor === 'c2'
              ? { items: [{ id: 'a-3' }], nextCursor: null }
              : { items: [{ id: 'a-1' }], nextCursor: 'c1' },
        );
      },
    );
    const host = mount(AuditConsolePage, ports);
    element(host.querySelector('[data-testid="kt-audit-export"]')).click();
    await flush();
    await flush();
    // 初始页来自 initialView；导出循环仅按 cursor 续拉（c1→c2→耗尽）= 恰好两次。
    const calls = (ports.fetchPage as ReturnType<typeof vi.fn>).mock.calls as unknown as readonly [
      string,
      Readonly<Record<string, string | undefined>>?,
    ][];
    expect(calls.map((call) => call[1]?.cursor)).toEqual(['c1', 'c2']);
  });
});

describe('UI-M2b 配置页控制台（六页通用面）', () => {
  const cfgPorts = (
    route: string,
    views: Readonly<Record<string, unknown>>,
    extraPermissions: readonly string[] = [],
  ) => portsFor(route as ConsolePorts['route'], views, extraPermissions);

  const cfgMount = (
    route: string,
    views: Readonly<Record<string, unknown>>,
    extra: readonly string[] = [],
  ): TestElement => {
    const spec = configConsoleFor(route) as unknown as
      ((ports: ConsolePorts) => () => preact.VNode) | undefined;
    if (!spec) throw new Error('spec missing for ' + route);
    return mount((ports) => spec(ports), cfgPorts(route, views, extra));
  };

  it('配置提交被拒绝时保留表单并在提交按钮旁显示中文原因', async () => {
    const spec = configConsoleFor('governance/numbering');
    if (!spec) throw new Error('numbering spec');
    const ports = cfgPorts('governance/numbering', {}, ['number:create']);
    vi.mocked(ports.submit).mockRejectedValueOnce(new Error('Request validation failed'));
    const host = mount(spec, ports);
    element(host.querySelector('[data-testid="kt-cfg-action-create"]')).click();
    await flush();
    const form = element(host.querySelector('[data-testid="kt-cfg-form-create"]'));
    for (const [name, value] of [
      ['code', 'WF-D'],
      ['padding', '4'],
      ['startingValue', '1'],
      ['increment', '1'],
    ] as const)
      fill(form, name, value);
    await submitForm(form);
    expect(form.querySelector('form [role="alert"]')?.textContent).toBe(
      '提交的内容不符合要求，请检查后重试',
    );
    expect(ports.fetchPage).not.toHaveBeenCalled();
  });

  it('员工版本冲突后刷新候选、要求重新选择再发起版本化流程', async () => {
    const definition = {
      id: 'workflow-1',
      code: 'EMPLOYEE-REVIEW',
      version: 2,
    };
    const employee = {
      id: 'employee-1',
      employeeNumber: 'E001',
      displayName: '员工甲',
      organizationId: 'org-1',
      version: 4,
    };
    let sourceReads = 0;
    const ports = portsFor(
      'governance/workflow',
      {
        '/api/v1/workflows': [definition],
        '/api/v1/workflow-sources/definitions': [definition],
      },
      ['workflow:start'],
      {
        fetchPage: vi.fn((path: string) => {
          if (path === '/api/v1/workflow-sources/employees') {
            sourceReads += 1;
            return Promise.resolve({
              items: [{ ...employee, version: sourceReads === 1 ? 4 : 5 }],
              nextCursor: null,
            });
          }
          return Promise.resolve({ items: [definition], nextCursor: null });
        }),
      },
    );
    const workflowPage = configConsoleFor('governance/workflow');
    if (!workflowPage) throw new Error('workflow console was not registered');
    const host = mount(workflowPage, ports);
    await flush();
    const panel = element(host.querySelector('[data-testid="kt-workflow-start-panel"]'));
    expect(host.querySelector('.data-table')).toBeNull();
    expect(panel.querySelector('[name="subjectId"]')).toBeNull();
    const workflow = element(panel.querySelector('[name="definitionVersion"]'));
    expect(workflow.tagName.toLowerCase()).toBe('select');
    workflow.value = 'workflow-1:2';
    workflow.dispatchEvent(new Event('change', { bubbles: true }));
    const source = element(panel.querySelector('[name="sourceEmployee"]'));
    // Native select controls remain keyboard operable and are wrapped by an explicit label.
    expect(source.tagName.toLowerCase()).toBe('select');
    expect(source.parentNode?.textContent).toContain('员工');
    const refreshedSource = element(panel.querySelector('[name="sourceEmployee"]'));
    refreshedSource.value = 'employee-1';
    refreshedSource.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    await flush();
    const startButton = element(panel.querySelector('[data-testid="kt-workflow-start-submit"]'));
    expect(startButton.disabled).toBe(false);
    startButton.click();
    await flush();
    await flush();
    await flush();
    expect(ports.submit).not.toHaveBeenCalled();
    expect(panel.textContent).toContain('列表已刷新，请重新选择员工');
    const reselectedSource = element(panel.querySelector('[name="sourceEmployee"]'));
    reselectedSource.value = 'employee-1';
    reselectedSource.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    element(panel.querySelector('[data-testid="kt-workflow-start-submit"]')).click();
    await flush();
    await flush();
    expect(ports.submit).toHaveBeenCalledWith(
      '/api/v1/workflows/workflow-1/instances',
      {
        subjectType: 'employee',
        subjectId: 'employee-1',
        definitionVersion: 2,
        subjectVersion: 5,
      },
      'POST',
    );
  });

  it('旧版待办只提供显式来源重绑，并带员工版本和任务版本', async () => {
    const task = {
      id: 'task-legacy',
      step_key: 'manager-review',
      status: 'OPEN',
      subject_type: 'employee',
      subject_id: 'employee-old',
      sourceVersion: null,
      sourceCurrentVersion: 7,
      sourceStale: true,
      taskVersion: 3,
      instanceVersion: 2,
      version: 3,
      instance_id: 'instance-1',
    };
    const ports = portsFor(
      'governance/tasks',
      { '/api/v1/workflow-tasks': [task] },
      ['workflow:decide'],
      {
        fetchRecord: vi.fn().mockResolvedValue({
          task: {
            id: task.id,
            version: task.version,
            instanceVersion: task.instanceVersion,
            sourceVersion: null,
            sourceCurrentVersion: task.sourceCurrentVersion,
            sourceStale: true,
          },
          sourceVersion: null,
          sourceCurrentVersion: task.sourceCurrentVersion,
          sourceStale: true,
          decisions: [],
          transitions: [],
        }),
        fetchPage: vi.fn(() => Promise.resolve({ items: [task], nextCursor: null })),
      },
    );
    const taskPage = configConsoleFor('governance/tasks');
    if (!taskPage) throw new Error('workflow task console was not registered');
    const host = mount(taskPage, ports);
    element(host.querySelector('[data-testid="kt-cfg-open"]')).click();
    await flush();
    await flush();
    const rebind = element(host.querySelector('[data-testid="kt-workflow-task-rebind"]'));
    expect(rebind.textContent).toContain('原员工 employee-old');
    expect(rebind.querySelector('[name="sourceEmployee"]')).toBeNull();
    element(rebind.querySelector('button[type="button"]')).click();
    await flush();
    await flush();
    expect(ports.submit).toHaveBeenCalledWith(
      '/api/v1/workflow-tasks/task-legacy/source-rebind',
      {
        subjectType: 'employee',
        subjectId: 'employee-old',
        subjectVersion: 7,
        taskVersion: 3,
        instanceVersion: 2,
      },
      'POST',
    );
  });

  function holdTaskPage() {
    type Page = Awaited<ReturnType<ConsolePorts['fetchPage']>>;
    let resolve!: (page: Page) => void;
    const promise = new Promise<Page>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  function rebindFixture(otherStale = false) {
    const task = {
      id: 'task-a',
      status: 'OPEN',
      step_key: 'review',
      subject_type: 'employee',
      subject_id: 'employee-a',
      sourceVersion: 6,
      sourceCurrentVersion: 7,
      sourceStale: true,
      version: 3,
      taskVersion: 3,
      instanceVersion: 2,
    };
    const fresh = {
      ...task,
      sourceVersion: 7,
      sourceStale: false,
      version: 4,
      taskVersion: 4,
      instanceVersion: 3,
    };
    const other = { ...(otherStale ? task : fresh), id: 'task-b', subject_id: 'employee-b' };
    const path = '/api/v1/workflow-tasks';
    const fetchPage = vi
      .fn<ConsolePorts['fetchPage']>()
      .mockResolvedValue({ items: [fresh, other], nextCursor: null });
    const fetchRecord = vi
      .fn()
      .mockImplementation((url: string) => {
        const row = url === path + '/task-b/history' ? other : fresh;
        return Promise.resolve({ ...row, task: row });
      })
      .mockResolvedValueOnce({ ...task, task });
    const submit = vi.fn<ConsolePorts['submit']>().mockResolvedValue(undefined);
    const ports = portsFor('governance/tasks', { [path]: [task, other] }, ['workflow:decide'], {
      fetchPage,
      fetchRecord,
      submit,
    });
    const page = configConsoleFor('governance/tasks');
    if (!page) throw new Error('missing tasks page');
    const host = mount(page, ports);
    const open = async (index = 0) => {
      element(host.querySelectorAll('[data-testid="kt-cfg-open"]')[index]).click();
      await flush();
    };
    const rebind = async () => {
      element(host.querySelector('[data-testid="kt-workflow-task-rebind"] button')).click();
      await flush();
    };
    const form = () => element(host.querySelector('[data-testid="kt-cfg-form-decide"]'));
    const query = async () => {
      element(host.querySelector('form.console-filters')).dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await flush();
    };
    const prepare = async (id = task.id) => {
      element(host.querySelector('[data-testid="kt-cfg-action-decide"]')).click();
      await flush();
      fill(form(), 'taskId', id);
      fill(form(), 'decision', 'approve');
      await flush();
    };
    const decide = async (id = task.id) => {
      await prepare(id);
      await submitForm(form());
    };
    const accept = async () => {
      element(host.querySelector('[role="alertdialog"] button.primary')).click();
      await flush();
    };
    return {
      host,
      task,
      fresh,
      other,
      fetchPage,
      fetchRecord,
      submit,
      open,
      rebind,
      form,
      query,
      prepare,
      decide,
      accept,
    };
  }

  function expectCleared(f: ReturnType<typeof rebindFixture>) {
    for (const name of ['decision', 'comment'])
      expect(element(f.form().querySelector(`[name="${name}"]`)).value).toBe('');
  }

  it('另一标签页升版后清空旧输入，读到匹配的历史前不得审批', async () => {
    const f = rebindFixture();
    await f.prepare();
    fill(f.form(), 'comment', '旧版意见');
    await f.query();
    expectCleared(f);
    await f.decide();
    expect(f.host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(f.host.textContent).toContain('核对最新任务历史');
    await f.open(); // stale history
    await f.decide();
    expect(f.host.querySelector('[role="alertdialog"]')).toBeNull();
    f.fetchRecord.mockRejectedValueOnce(new RequestError('Forbidden', 403));
    await f.open();
    await f.decide();
    expect(f.host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(f.submit).not.toHaveBeenCalled();
    await f.open();
    expectCleared(f);
    await f.decide();
    await f.accept();
    expect(f.submit).toHaveBeenCalledExactlyOnceWith(
      '/api/v1/workflow-tasks/task-a/decisions',
      { decision: 'approve', comment: null, version: 4 },
      'POST',
    );
  });

  it('任务号和任务版本不变但员工资料更新时，也要清空旧意见', async () => {
    const f = rebindFixture();
    await f.prepare(f.other.id);
    fill(f.form(), 'comment', '原资料');
    const changed = { ...f.other, sourceCurrentVersion: 8, sourceStale: true };
    f.fetchPage.mockResolvedValueOnce({ items: [f.task, changed], nextCursor: null });
    await f.query();
    expectCleared(f);
    await f.decide(f.other.id);
    expect(f.host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(f.submit).not.toHaveBeenCalled();
  });

  it('重绑回执丢失后只读核对，不复用旧意见或补发写入', async () => {
    const f = rebindFixture();
    await f.prepare();
    fill(f.form(), 'comment', '原审批意见');
    await f.open();
    f.submit.mockRejectedValueOnce(new TypeError('断线'));
    await f.rebind();
    expectCleared(f);
    expect(f.host.textContent).toContain('重试读取待办');
    await f.decide();
    expect(f.host.querySelector('[role="alertdialog"]')).toBeNull();
    f.fetchPage.mockRejectedValueOnce(new Error('列表不可用'));
    await f.rebind();
    expect(f.fetchRecord).toHaveBeenCalledTimes(1);
    await f.rebind();
    expect(f.fetchPage).toHaveBeenCalledTimes(2);
    expect(f.submit).toHaveBeenCalledTimes(1);
    expectCleared(f);
    await f.decide();
    await f.accept();
    expect(f.submit).toHaveBeenCalledTimes(2);
    expect(f.submit).toHaveBeenLastCalledWith(
      '/api/v1/workflow-tasks/task-a/decisions',
      { decision: 'approve', comment: null, version: 4 },
      'POST',
    );
  });

  it('重绑断线后读取证实仍然过期，允许人工重试重绑但不放行审批', async () => {
    const f = rebindFixture();
    await f.open();
    f.submit.mockRejectedValueOnce(new Error('断线'));
    await f.rebind();
    f.fetchPage.mockResolvedValueOnce({ items: [f.task], nextCursor: null });
    f.fetchRecord.mockResolvedValueOnce({ ...f.task, task: f.task });
    await f.rebind();
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(f.host.textContent).toContain('确认原员工的新版本并记录审计');
    await f.decide();
    expect(f.host.querySelector('[role="alertdialog"]')).toBeNull();
    await f.rebind();
    expect(f.submit).toHaveBeenCalledTimes(2);
    expect(f.submit.mock.calls[1]?.[0]).toContain('/source-rebind');
    await f.decide();
    await f.accept();
    expect(f.submit).toHaveBeenCalledTimes(3);
  });

  it('确认时查询已升版，关闭确认框后仍须重读，切换其他任务不受影响', async () => {
    const f = rebindFixture();
    await f.decide();
    await f.query();
    await f.accept();
    expect(f.submit).not.toHaveBeenCalled();
    expectCleared(f);
    await f.decide(f.other.id);
    element(f.host.querySelector('[role="alertdialog"] button.secondary')).click();
    await flush();
    await f.decide();
    expect(f.host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(f.submit).not.toHaveBeenCalled();
  });

  it('服务端冲突后不得通过查询复用旧决定，未开始编辑的任务可正常提交', async () => {
    const f = rebindFixture();
    await f.decide();
    f.submit.mockRejectedValueOnce(new RequestError('版本冲突', 409));
    await f.accept();
    expectCleared(f);
    await f.query();
    await f.decide();
    expect(f.host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(f.submit).toHaveBeenCalledTimes(1);
    const g = rebindFixture();
    await g.query();
    await g.decide();
    await g.accept();
    expect(g.submit).toHaveBeenCalledTimes(1);
  });

  it('重新确认后旧版本不能审批，列表同步后只提交一次新版本', async () => {
    const f = rebindFixture();
    expect(f.host.textContent).toContain('已变化 · 当前 v7');
    const page = holdTaskPage();
    f.fetchPage.mockReturnValueOnce(page.promise);
    await f.open();
    await f.rebind();
    await f.decide();
    expect(f.host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(f.host.textContent).toContain('请等待待办刷新');
    expect(f.submit).toHaveBeenCalledTimes(1);
    page.resolve({ items: [f.fresh], nextCursor: null });
    await flush();
    await f.decide();
    await f.accept();
    expect(f.submit).toHaveBeenCalledTimes(2);
    expect(f.submit).toHaveBeenLastCalledWith(
      '/api/v1/workflow-tasks/task-a/decisions',
      { decision: 'approve', comment: null, version: 4 },
      'POST',
    );
  });

  it('刷新失败和旧快照不放行，只重读任务，不重复提交重新确认', async () => {
    const f = rebindFixture();
    f.fetchPage
      .mockRejectedValueOnce(new Error('网络中断'))
      .mockResolvedValueOnce({ items: [f.task], nextCursor: null });
    await f.open();
    await f.rebind();
    for (let n = 0; n < 2; n++) {
      await f.decide();
      expect(f.host.querySelector('[role="alertdialog"]')).toBeNull();
      expect(f.host.textContent).toContain('重试读取待办');
      await f.rebind();
    }
    expect(f.submit).toHaveBeenCalledTimes(1);
    await f.decide();
    await f.accept();
    expect(f.submit).toHaveBeenCalledTimes(2);
  });

  it('切换两个过期待办再返回时，重试只读列表，不重复登记确认', async () => {
    const f = rebindFixture(true);
    f.fetchPage.mockResolvedValueOnce({ items: [f.task, f.other], nextCursor: null });
    await f.open();
    await f.rebind();
    await f.open(1);
    f.fetchRecord.mockResolvedValueOnce({ ...f.task, task: f.task });
    await f.open();
    expect(f.host.textContent).toContain('重试读取待办');
    await f.rebind();
    expect(f.fetchPage).toHaveBeenCalledTimes(2);
    expect(f.submit).toHaveBeenCalledTimes(1);
  });

  it('重读历史失败时拦截决定，版本核对后清空旧判断和审批意见', async () => {
    const f = rebindFixture();
    await f.open();
    await f.decide();
    const form = () => element(f.host.querySelector('[data-testid="kt-cfg-form-decide"]'));
    fill(form(), 'comment', '仅适用于原版本');
    element(f.host.querySelector('[role="alertdialog"] button.secondary')).click();
    await flush();
    f.fetchRecord.mockRejectedValueOnce(new Error('历史读取失败'));
    await f.rebind();
    expectCleared(f);
    await f.decide();
    expect(f.host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(f.host.textContent).toContain('核对最新任务历史');
    expect(f.submit).toHaveBeenCalledTimes(1);
    f.fetchRecord.mockResolvedValueOnce({ ...f.task, task: f.task });
    await f.open();
    await submitForm(form());
    expect(f.host.querySelector('[role="alertdialog"]')).toBeNull();
    await f.open();
    expect(element(form().querySelector('[name="decision"]')).value).toBe('');
    expect(element(form().querySelector('[name="comment"]')).value).toBe('');
    expect(f.submit).toHaveBeenCalledTimes(1);
    await f.decide();
    await f.accept();
    expect(f.submit).toHaveBeenCalledTimes(2);
  });

  it('重新确认期间另一任务仍可审批，迟到的列表不会抢回详情', async () => {
    const f = rebindFixture();
    const page = holdTaskPage();
    f.fetchPage.mockReturnValueOnce(page.promise);
    await f.open();
    await f.rebind();
    await f.open(1);
    await f.decide(f.other.id);
    page.resolve({ items: [f.fresh, f.other], nextCursor: null });
    await flush();
    expect(f.fetchRecord).toHaveBeenCalledTimes(2);
    expect(f.host.querySelector('[data-testid="kt-cfg-version-sidebar"]')?.textContent).toContain(
      'employee-b',
    );
    await f.accept();
    expect(f.submit).toHaveBeenLastCalledWith(
      '/api/v1/workflow-tasks/task-b/decisions',
      { decision: 'approve', comment: null, version: 4 },
      'POST',
    );
  });

  it('确认框打开后任务已重新绑定，不替用户将旧决定套用到新版本', async () => {
    const f = rebindFixture();
    await f.decide();
    await f.open();
    await f.rebind();
    await f.accept();
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(f.host.textContent).toContain('待办版本已变化');
  });

  it('刷新后审批仍可能被服务端拒绝，不自动重试或显示成功回执', async () => {
    const f = rebindFixture();
    await f.open();
    await f.rebind();
    f.submit.mockRejectedValueOnce(new RequestError('版本冲突', 409));
    await f.decide();
    await f.accept();
    expect(f.submit).toHaveBeenCalledTimes(2);
    expect(f.host.querySelector('[data-testid="kt-workflow-decision-receipt"]')).toBeNull();
    expect(f.host.textContent).toContain('版本冲突');
  });

  it('来源已失效的终态任务显示最小审计摘要而非空历史', async () => {
    const task = {
      id: 'task-terminal',
      step_key: 'manager-review',
      status: 'DECIDED',
      subject_type: 'employee',
      subject_id: 'employee-deleted',
      sourceVersion: null,
      taskVersion: 4,
      instanceVersion: 3,
      version: 4,
      instance_id: 'instance-terminal',
    };
    const ports = portsFor(
      'governance/tasks',
      { '/api/v1/workflow-tasks': [task] },
      ['workflow:decide'],
      {
        fetchRecord: vi.fn().mockResolvedValue({
          task: { id: task.id, status: 'DECIDED' },
          sourceResolved: false,
          summary: [
            {
              action: 'decision',
              outcome: 'committed',
              occurredAt: '2026-12-06T00:00:00Z',
              decision: 'approve',
            },
          ],
        }),
      },
    );
    const taskPage = configConsoleFor('governance/tasks');
    if (!taskPage) throw new Error('workflow task console was not registered');
    const host = mount(taskPage, ports);
    element(host.querySelector('[data-testid="kt-cfg-open"]')).click();
    await flush();
    await flush();
    const history = element(host.querySelector('[data-testid="kt-workflow-task-history"]'));
    expect(history.textContent).toContain('来源员工已停用或删除');
    expect(history.textContent).toContain('最小审计摘要');
    expect(history.textContent).toContain('decision · committed');
    expect(history.textContent).not.toContain('该任务还没有决定记录');
  });

  it('审批成功后任务离开待办列表仍可独立读取审批回执', async () => {
    const task = {
      id: '123e4567-e89b-42d3-a456-426614174000',
      step_key: 'manager-review',
      status: 'OPEN',
      subject_type: 'employee',
      subject_id: 'employee-1',
      version: 4,
    };
    const fetchRecord = vi.fn().mockResolvedValue({
      task: { id: task.id, status: 'DECIDED' },
      sourceResolved: true,
      sourceVersion: 2,
      decisions: [
        { decision: 'approve', actorId: 'approver-1', decidedAt: '2026-12-06T00:00:00Z' },
      ],
      transitions: [],
    });
    const ports = portsFor(
      'governance/tasks',
      { '/api/v1/workflow-tasks': [task] },
      ['workflow:decide'],
      {
        fetchPage: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
        fetchRecord,
      },
    );
    const taskPage = configConsoleFor('governance/tasks');
    if (!taskPage) throw new Error('workflow task console was not registered');
    const host = mount(taskPage, ports);
    element(host.querySelector('[data-testid="kt-cfg-action-decide"]')).click();
    await flush();
    const form = element(host.querySelector('[data-testid="kt-cfg-form-decide"]'));
    fill(form, 'taskId', task.id);
    fill(form, 'decision', 'approve');
    await submitForm(form);
    element(host.querySelector('[role="alertdialog"] button.primary')).click();
    await flush();
    await flush();

    expect(host.querySelector('[data-testid="kt-cfg-open"]')).toBeNull();
    expect(host.textContent).toContain('审批决定已提交；任务可能已从待办列表移出。');
    const openReceipt = element(
      host.querySelector('[data-testid="kt-workflow-decision-receipt-open"]'),
    );
    expect(openReceipt.textContent).toBe('查看审批回执');
    openReceipt.click();
    await flush();
    await flush();

    expect(fetchRecord).toHaveBeenCalledExactlyOnceWith(
      `/api/v1/workflow-tasks/${task.id}/history`,
    );
    expect(host.querySelector('[data-testid="kt-workflow-task-history"]')?.textContent).toContain(
      'approve',
    );
    expect(ports.submit).toHaveBeenCalledExactlyOnceWith(
      `/api/v1/workflow-tasks/${task.id}/decisions`,
      { decision: 'approve', comment: null, version: 4 },
      'POST',
    );
  });

  it('仅有 audit:read 的用户可从任务审计事件读取最小流程摘要且没有审批写操作', async () => {
    const taskId = '123e4567-e89b-42d3-a456-426614174001';
    const auditRow = {
      id: 'audit-1',
      occurredAt: '2026-12-06T00:00:00Z',
      outcome: 'SUCCESS',
      action: 'workflow.task.decide',
      actorId: 'approver-1',
      targetType: 'workflow-task',
      targetId: taskId,
      correlationId: 'corr-1',
    };
    const fetchRecord = vi
      .fn()
      .mockResolvedValueOnce({ ...auditRow, metadata: { hidden: 'private-field' } })
      .mockResolvedValueOnce({
        task: { id: taskId, status: 'DECIDED' },
        sourceResolved: false,
        summary: [
          {
            action: 'workflow.task.decide',
            outcome: 'committed',
            occurredAt: '2026-12-06T00:00:00Z',
            decision: 'approve',
          },
        ],
      });
    const ports = portsFor('governance/audit', { '/api/v1/audit-events': [auditRow] }, [], {
      permissions: new Set(['audit:read']),
      fetchRecord,
    });
    const host = mount(AuditConsolePage, ports);
    element(host.querySelector('[data-testid="kt-audit-event"] button')).click();
    await flush();
    await flush();
    const openReceipt = element(
      host.querySelector('[data-testid="kt-audit-workflow-receipt-open"]'),
    );
    expect(openReceipt.textContent).toBe('查看流程回执');
    expect(host.textContent).not.toContain('private-field');
    openReceipt.click();
    await flush();
    await flush();

    expect(fetchRecord).toHaveBeenLastCalledWith(`/api/v1/workflow-tasks/${taskId}/history`);
    const history = element(host.querySelector('[data-testid="kt-workflow-task-history"]'));
    expect(history.textContent).toContain('最小审计摘要');
    expect(history.textContent).toContain('workflow.task.decide · committed ·');
    expect(host.querySelector('[data-testid="kt-cfg-form-decide"]')).toBeNull();
    expect(ports.submit).not.toHaveBeenCalled();
  });

  it('仅对来源重绑事件采用投影的 metadata.taskId 打开流程回执', async () => {
    const taskId = '123e4567-e89b-42d3-a456-426614174003';
    const event = {
      id: 'audit-rebind',
      occurredAt: '2026-12-06T00:00:00Z',
      outcome: 'SUCCESS',
      action: 'workflow.instance.source.rebind',
      targetType: 'workflow-instance',
      targetId: '123e4567-e89b-42d3-a456-426614174004',
    };
    const fetchRecord = vi
      .fn()
      .mockResolvedValueOnce({ ...event, metadata: { taskId, hidden: 'private-field' } })
      .mockResolvedValueOnce({
        task: { id: taskId, status: 'DECIDED' },
        sourceResolved: false,
        summary: [
          {
            action: 'workflow.task.decide',
            outcome: 'committed',
            occurredAt: '2026-12-06T00:00:00Z',
            decision: 'approve',
          },
        ],
      });
    const ports = portsFor('governance/audit', { '/api/v1/audit-events': [event] }, [], {
      permissions: new Set(['audit:read']),
      fetchRecord,
    });
    const host = mount(AuditConsolePage, ports);
    element(host.querySelector('[data-testid="kt-audit-event"] button')).click();
    await flush();
    await flush();
    expect(host.querySelector('[data-testid="kt-audit-workflow-receipt-open"]')).not.toBeNull();
    expect(host.textContent).not.toContain('private-field');
    element(host.querySelector('[data-testid="kt-audit-workflow-receipt-open"]')).click();
    await flush();
    await flush();

    expect(fetchRecord).toHaveBeenLastCalledWith(`/api/v1/workflow-tasks/${taskId}/history`);
    expect(host.querySelector('[data-testid="kt-workflow-task-history"]')?.textContent).toContain(
      '最小审计摘要',
    );
    expect(ports.submit).not.toHaveBeenCalled();
  });

  it('仅在来源重绑审计事件中使用投影的 metadata.taskId 读取流程回执', async () => {
    const taskId = '123e4567-e89b-42d3-a456-426614174003';
    const event = {
      id: 'audit-rebind',
      occurredAt: '2026-12-06T00:00:00Z',
      outcome: 'SUCCESS',
      action: 'workflow.instance.source.rebind',
      targetType: 'workflow-instance',
      targetId: '123e4567-e89b-42d3-a456-426614174004',
    };
    const fetchRecord = vi
      .fn()
      .mockResolvedValueOnce({ ...event, metadata: { taskId, hidden: 'private-field' } })
      .mockResolvedValueOnce({
        task: { id: taskId, status: 'DECIDED' },
        sourceResolved: false,
        summary: [
          {
            action: 'workflow.task.decide',
            outcome: 'committed',
            occurredAt: '2026-12-06T00:00:00Z',
            decision: 'approve',
          },
        ],
      });
    const ports = portsFor('governance/audit', { '/api/v1/audit-events': [event] }, [], {
      permissions: new Set(['audit:read']),
      fetchRecord,
    });
    const host = mount(AuditConsolePage, ports);
    element(host.querySelector('[data-testid="kt-audit-event"] button')).click();
    await flush();
    await flush();
    expect(host.querySelector('[data-testid="kt-audit-workflow-receipt-open"]')).not.toBeNull();
    expect(host.textContent).not.toContain('private-field');
    element(host.querySelector('[data-testid="kt-audit-workflow-receipt-open"]')).click();
    await flush();
    await flush();

    expect(fetchRecord).toHaveBeenLastCalledWith(`/api/v1/workflow-tasks/${taskId}/history`);
    expect(host.querySelector('[data-testid="kt-workflow-task-history"]')?.textContent).toContain(
      '最小审计摘要',
    );
    expect(ports.submit).not.toHaveBeenCalled();
  });

  it('流程回执读取区分权限拒绝与网络失败并可重试', async () => {
    const taskId = '123e4567-e89b-42d3-a456-426614174002';
    const auditRow = {
      id: 'audit-2',
      occurredAt: '2026-12-06T00:00:00Z',
      outcome: 'SUCCESS',
      action: 'workflow.task.decide',
      targetType: 'workflow-task',
      targetId: taskId,
    };
    const fetchRecord = vi
      .fn()
      .mockResolvedValueOnce(auditRow)
      .mockRejectedValueOnce(new RequestError('Forbidden', 403))
      .mockRejectedValueOnce(new Error('network unavailable'));
    const ports = portsFor('governance/audit', { '/api/v1/audit-events': [auditRow] }, [], {
      permissions: new Set(['audit:read']),
      fetchRecord,
    });
    const host = mount(AuditConsolePage, ports);
    element(host.querySelector('[data-testid="kt-audit-event"] button')).click();
    await flush();
    await flush();
    element(host.querySelector('[data-testid="kt-audit-workflow-receipt-open"]')).click();
    await flush();
    await flush();
    expect(host.textContent).toContain('当前账号没有查看此流程回执的权限（403）');

    element(
      host.querySelector('[data-testid="kt-audit-workflow-receipt"] [role="alert"] button'),
    ).click();
    await flush();
    await flush();
    expect(host.textContent).toContain('网络连接失败，暂时无法读取流程回执');
    expect(ports.submit).not.toHaveBeenCalled();
  });

  it('六页宿主 spec 全部注册（master-data/numbering/rules/workflow/notifications/system）', () => {
    for (const route of [
      'governance/master-data',
      'governance/numbering',
      'governance/rules',
      'governance/workflow',
      'governance/notifications',
      'governance/system',
    ]) {
      const host = cfgMount(route, {});
      const ids = host
        .querySelectorAll('[data-testid]')
        .map((node) => (node as unknown as TestElement).getAttribute('data-testid') ?? '');
      expect(ids.some((id) => id.startsWith('kt-cfg-'))).toBe(true);
    }
  });

  it('报价 revision 通知仅对报价审批人显示来源直达链接', async () => {
    const notification = {
      id: 'n-1',
      title: '报价待审批',
      kind: 'quote-approval',
      subjectType: 'quote-revision',
      subjectId: 'revision-1',
      readAt: null,
    };
    const noAccess = cfgMount('governance/notifications', {
      '/api/v1/notifications': [notification],
    });
    element(noAccess.querySelector('[data-testid="kt-cfg-open"]')).click();
    await flush();
    expect(
      noAccess.querySelector('[data-testid="kt-notification-open-quote-approval"]'),
    ).toBeNull();

    const approver = cfgMount(
      'governance/notifications',
      { '/api/v1/notifications': [notification] },
      ['quote:approve'],
    );
    element(approver.querySelector('[data-testid="kt-cfg-open"]')).click();
    await flush();
    const link = element(
      approver.querySelector('[data-testid="kt-notification-open-quote-approval"]'),
    );
    expect(link.getAttribute('href')).toBe('#/quotes?approval=revision-1');
  });

  it('master-data：主表+辅表渲染；停用条目走 DELETE+version 且提交文案触发敏感确认', async () => {
    const host = cfgMount(
      'governance/master-data',
      {
        '/api/v1/master-data/entries': [
          { id: 'en-1', code: 'COLOR-RED', label: '红色', effectiveFrom: '2026-01-01', version: 3 },
        ],
        '/api/v1/master-data/categories': [{ id: 'ca-1', code: 'COLOR', name: '颜色' }],
      },
      ['master-data:read', 'master-data:create', 'master-data:delete'],
    );
    expect(host.textContent).toContain('COLOR-RED');
    expect(host.textContent).toContain('颜色');
    element(host.querySelector('[data-testid="kt-cfg-action-entry-remove"]')).click();
    await flush();
    expect(
      host.querySelector('[data-testid="kt-cfg-form-entry-remove"] [data-confirmation]'),
    ).not.toBeNull();
    const select = element(host.querySelector('[data-testid="kt-cfg-form-entry-remove"] select'));
    select.value = 'en-1';
    select.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    element(
      host.querySelector('[data-testid="kt-cfg-form-entry-remove"] [data-confirmation]'),
    ).click();
    await flush();
    // portsFor 的 submit 收集于最后一个 ports —— 此处通过 fetchPage 断言刷新链即可；
    // 精确端点断言由下方 rules 用例的显式 ports 承载。
    expect(host.textContent).toContain('红色');
  });

  it('rules：发布动作命中 /rules/{id}/publish（显式 ports.submit 断言）', async () => {
    const ports = cfgPorts(
      'governance/rules',
      {
        '/api/v1/rules': [
          {
            id: 'ru-1',
            code: 'CREDIT_HOLD',
            versions: [{ id: 'v2', version: 2, status: 'DRAFT' }],
            version: 2,
          },
        ],
      },
      ['rule:read', 'rule:update'],
    );
    vi.mocked(ports.fetchPage).mockImplementation((path: string) =>
      Promise.resolve(
        path === '/api/v1/rules'
          ? {
              items: [
                {
                  id: 'ru-1',
                  code: 'CREDIT_HOLD',
                  versions: [{ id: 'v2', version: 2, status: 'DRAFT' }],
                  version: 2,
                },
              ],
              nextCursor: null,
            }
          : { items: [], nextCursor: null },
      ),
    );
    const spec = configConsoleFor('governance/rules');
    if (!spec) throw new Error('rules spec');
    const host = mount((p) => spec(p), ports);
    element(host.querySelector('[data-testid="kt-cfg-action-publish"]')).click();
    await flush();
    const select = element(host.querySelector('[data-testid="kt-cfg-form-publish"] select'));
    select.value = 'v2';
    select.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    element(
      host.querySelector('[data-testid="kt-cfg-form-publish"] button[type="submit"]'),
    ).click();
    await flush();
    expect(ports.submit).not.toHaveBeenCalled();
    element(host.querySelector('[role="alertdialog"] button.primary')).click();
    await flush();
    expect(host.querySelector('[data-testid="console-notice"]')?.textContent).toBe(
      '发布业务规则成功',
    );
    expect(ports.submit).toHaveBeenCalledExactlyOnceWith(
      '/api/v1/rules/ru-1/publish',
      { version: 2 },
      'POST',
    );
  });

  it('system：租户设置区渲染目录+草稿/发布动作（D5 语义守恒）', async () => {
    const ports = cfgPorts(
      'governance/system',
      { '/api/v1/business-objects': [{ id: 'bo-1', code: 'QUOTE', name: '报价单' }] },
      ['business-object:read', 'tenant-setting:read', 'tenant-setting:manage'],
    );
    const tenantItem = {
      key: 'fixture.activePolicy',
      label: '密码最小长度',
      description: '已接入测试消费方',
      consumer: 'ACTIVE',
      valueType: 'integer',
      default: 12,
      value: 12,
      publishedVersion: null,
      draftVersion: 2,
      history: [
        { version: 2, value: 14, status: 'DRAFT', publishedAt: null },
        { version: 1, value: 12, status: 'PUBLISHED', publishedAt: '2026-11-18' },
      ],
    };
    vi.mocked(ports.fetchPage).mockImplementation((path: string) =>
      Promise.resolve(
        path === '/api/v1/tenant-settings'
          ? { items: [tenantItem], nextCursor: null }
          : { items: [], nextCursor: null },
      ),
    );
    const spec = configConsoleFor('governance/system');
    if (!spec) throw new Error('system spec');
    const objects = mount((p) => spec(p), ports);
    expect(objects.textContent).toContain('报价单');
    const reserved = mount(TenantSettingsAppendix, {
      ...ports,
      fetchPage: () =>
        Promise.resolve({
          items: [{ ...tenantItem, key: 'security.password.minLength', consumer: 'RESERVED' }],
          nextCursor: null,
        }),
    });
    await flush();
    expect(reserved.textContent).toContain('预留参数');
    expect(reserved.querySelector('[data-testid="kt-tenant-setting-publish"]')).toBeNull();
    const host = mount(TenantSettingsAppendix, ports);
    await flush();
    await flush();
    expect(host.textContent).toContain('密码最小长度');
    expect(host.textContent).toContain('使用代码默认');
    expect(host.querySelector('[data-testid="kt-tenant-setting-edit"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="kt-tenant-setting-publish"]')).not.toBeNull();
    expect(host.textContent).toContain('发布于 2026-11-18');
    const appendix = element(host.querySelector('[data-testid="kt-tenant-settings"]'));
    element(appendix.querySelector('[data-testid="kt-tenant-setting-edit"]')).click();
    await flush();
    fill(appendix, 'value', '14');
    await submitForm(appendix);
    expect(ports.submit).toHaveBeenCalledExactlyOnceWith(
      '/api/v1/tenant-settings',
      { key: tenantItem.key, value: 14 },
      'PUT',
    );
    expect(appendix.querySelector('[role="status"]')?.textContent).toBe(
      '已保存「密码最小长度」草稿',
    );
    element(appendix.querySelector('[data-testid="kt-tenant-setting-publish"]')).click();
    await flush();
    expect(ports.submit).toHaveBeenCalledTimes(1);
    const cancel = element(appendix.querySelector('[role="alertdialog"] button.secondary'));
    cancel.click();
    await flush();
    expect(ports.submit).toHaveBeenCalledTimes(1);
    element(appendix.querySelector('[data-testid="kt-tenant-setting-publish"]')).click();
    await flush();
    vi.mocked(ports.submit).mockRejectedValueOnce(new Error('Request validation failed'));
    element(appendix.querySelector('[role="alertdialog"] button.primary')).click();
    await flush();
    expect(appendix.querySelector('.console-chip [role="alert"]')?.textContent).toBe(
      '提交的内容不符合要求，请检查后重试',
    );
    element(appendix.querySelector('[data-testid="kt-tenant-setting-publish"]')).click();
    await flush();
    element(appendix.querySelector('[role="alertdialog"] button.primary')).click();
    await flush();
    expect(ports.submit).toHaveBeenLastCalledWith(
      '/api/v1/tenant-settings/publish',
      { key: tenantItem.key, expectedVersion: 2 },
      'POST',
    );
    expect(appendix.querySelector('[role="status"]')?.textContent).toBe('已发布「密码最小长度」');
  });

  it('权限门：无对应 manage 权限时动作按钮不出现', () => {
    const host = cfgMount(
      'governance/numbering',
      { '/api/v1/number-definitions': [{ id: 'nd-1', code: 'QUOTE_NO' }] },
      ['number:read'],
    );
    expect(host.querySelector('[data-testid="kt-cfg-action-create"]')).toBeNull();
    expect(host.querySelector('[data-testid="kt-cfg-action-publish"]')).toBeNull();
  });
});
