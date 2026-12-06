import type { AppRoute } from '../shared/navigation';
export type GovernanceSurface = Readonly<{
  id: string;
  title: string;
  description: string;
  readPermission: string;
  managePermission?: string;
  route: AppRoute;
  paths: readonly string[];
  disposition: 'USER_FACING' | 'SUPPORTING' | 'INTERNAL_ONLY';
}>;

export const GOVERNANCE_SURFACES: readonly GovernanceSurface[] = [
  {
    id: 'organizations',
    title: '组织架构',
    description: '公司、区域、部门与团队',
    readPermission: 'organization:read',
    managePermission: 'organization:create',
    route: 'governance/organization',
    paths: ['/api/v1/organizations'],
    disposition: 'USER_FACING',
  },
  {
    id: 'employees',
    title: '员工与身份基础',
    description: '员工归属与任职状态',
    readPermission: 'employee:read',
    managePermission: 'employee:create',
    route: 'governance/organization',
    paths: ['/api/v1/employees'],
    disposition: 'USER_FACING',
  },
  {
    id: 'identity-access',
    title: '身份、角色与授权',
    description: '角色、权限与数据范围',
    readPermission: 'authorization:read',
    managePermission: 'authorization:manage',
    route: 'governance/identity',
    paths: [
      '/api/v1/user-access-profiles',
      '/api/v1/roles',
      '/api/v1/permissions',
      '/api/v1/grants',
      '/api/v1/assignments',
      '/api/v1/scope-grants',
    ],
    disposition: 'USER_FACING',
  },
  {
    id: 'audit',
    title: '审计中心',
    description: '人员、操作与业务审计记录',
    readPermission: 'audit:read',
    route: 'governance/audit',
    paths: ['/api/v1/audit-events'],
    disposition: 'USER_FACING',
  },
  {
    id: 'master-data',
    title: '主数据',
    description: '业务分类、条目与生效版本',
    readPermission: 'master-data:read',
    managePermission: 'master-data:create',
    route: 'governance/master-data',
    paths: ['/api/v1/master-data/categories', '/api/v1/master-data/entries'],
    disposition: 'USER_FACING',
  },
  {
    id: 'numbering',
    title: '编号规则',
    description: '业务编号、版本与分配规则',
    readPermission: 'number:read',
    managePermission: 'number:create',
    route: 'governance/numbering',
    paths: ['/api/v1/number-definitions'],
    disposition: 'USER_FACING',
  },
  {
    id: 'rules',
    title: '业务规则',
    description: '规则版本、发布与试算',
    readPermission: 'rule:read',
    managePermission: 'rule:create',
    route: 'governance/rules',
    paths: ['/api/v1/rules'],
    disposition: 'USER_FACING',
  },
  {
    id: 'workflow',
    title: '工作流与待办',
    description: '流程定义与审批待办',
    readPermission: 'workflow:read',
    managePermission: 'workflow:create',
    route: 'governance/workflow',
    paths: [
      '/api/v1/workflows',
      '/api/v1/workflow-sources/definitions',
      '/api/v1/workflow-sources/employees',
    ],
    disposition: 'USER_FACING',
  },
  {
    id: 'tasks',
    title: '我的待办',
    description: '本人可处理的任务',
    readPermission: 'workflow:decide',
    route: 'governance/tasks',
    paths: ['/api/v1/workflow-tasks'],
    disposition: 'USER_FACING',
  },
  {
    id: 'quote-approval-tasks',
    title: '报价审批',
    description: '报价业务域中本人可处理的审批任务',
    readPermission: 'quote:approve',
    route: 'governance/tasks',
    paths: ['/api/v1/quote-approval-tasks'],
    disposition: 'USER_FACING',
  },
  {
    id: 'tenant-settings',
    title: '租户参数',
    description: '参数草稿与发布记录',
    readPermission: 'tenant-setting:read',
    route: 'governance/settings',
    paths: ['/api/v1/tenant-settings'],
    disposition: 'USER_FACING',
  },
  {
    id: 'notifications',
    title: '通知中心',
    description: '消息通知与个人偏好',
    readPermission: 'notification:read',
    managePermission: 'notification:manage',
    route: 'governance/notifications',
    paths: [
      '/api/v1/notifications',
      '/api/v1/notifications/unread-count',
      '/api/v1/notification-preferences',
    ],
    disposition: 'USER_FACING',
  },
  {
    id: 'registry',
    title: '业务对象与附件',
    description: '业务对象定义与附件关联',
    readPermission: 'business-object:read',
    managePermission: 'business-object:manage',
    route: 'governance/system',
    paths: ['/api/v1/business-objects'],
    disposition: 'USER_FACING',
  },
  {
    id: 'event-operations',
    title: '事件运行状态',
    description: '事件积压、失败与运行状态',
    readPermission: 'event:operate',
    route: 'governance/events',
    paths: ['/api/v1/operations/events'],
    disposition: 'SUPPORTING',
  },
] as const;

// B1 路由注册表：surface 定义不重写，仅以 route 字段映射为子路由清单（菜单/可见性并集）。
export const GOVERNANCE_ROUTE_ORDER: readonly AppRoute[] = [
  'governance/identity',
  'governance/organization',
  'governance/audit',
  'governance/master-data',
  'governance/numbering',
  'governance/rules',
  'governance/workflow',
  'governance/notifications',
  'governance/system',
  'governance/tasks',
  'governance/settings',
  'governance/events',
];

const identitySources: Readonly<Record<string, string>> = {
  '/api/v1/user-access-profiles': 'identity:read',
  '/api/v1/roles': 'role:read',
  '/api/v1/permissions': 'permission:read',
  '/api/v1/grants': 'role:read',
  '/api/v1/assignments': 'role-assignment:read',
  '/api/v1/scope-grants': 'data-scope:read',
};

const identitySourcePathsFor = (
  paths: readonly string[],
  permissions: ReadonlySet<string>,
): string[] => paths.filter((path) => permissions.has(identitySources[path] ?? ''));

export const visibleGovernanceSurfaces = (permissions: ReadonlySet<string>) =>
  GOVERNANCE_SURFACES.filter(
    (surface) =>
      permissions.has(surface.readPermission) ||
      (surface.id === 'workflow' && permissions.has('workflow:start')) ||
      (surface.id === 'organizations' && permissions.has('organization:create')) ||
      (surface.id === 'identity-access' &&
        (permissions.has('authorization:manage') ||
          permissions.has('role:manage') ||
          Object.values(identitySources).some((permission) => permissions.has(permission)))),
  ).map((surface) =>
    surface.id === 'organizations' && !permissions.has('organization:read')
      ? { ...surface, paths: [] }
      : surface.id === 'workflow'
        ? {
            ...surface,
            paths: [
              ...(permissions.has('workflow:read') ? ['/api/v1/workflows'] : []),
              ...(permissions.has('workflow:start')
                ? ['/api/v1/workflow-sources/definitions', '/api/v1/workflow-sources/employees']
                : []),
            ],
          }
        : surface.id === 'identity-access' && !permissions.has('authorization:read')
          ? {
              ...surface,
              paths: identitySourcePathsFor(surface.paths, permissions),
            }
          : surface,
  );

export const governanceSurfacesForRoute = (
  surfaces: readonly GovernanceSurface[],
  route: AppRoute,
) => surfaces.filter((surface) => surface.route === route);

// ADR-0014/U1：#/ui-kit 演示路由增补（authorization:read 可见；非治理面，仅寄居路由注册表口径）。
export const withUiKitRoute = (
  routes: readonly AppRoute[],
  permissions: ReadonlySet<string>,
): readonly AppRoute[] => (permissions.has('authorization:read') ? [...routes, 'ui-kit'] : routes);

// 概览路由 + 可见 surface 覆盖的子路由（菜单与路由注册的并集来源）。
export const governanceRoutes = (permissions: ReadonlySet<string>): readonly AppRoute[] => {
  const surfaces = visibleGovernanceSurfaces(permissions);
  if (surfaces.length === 0) return permissions.has('authorization:manage') ? ['governance'] : [];
  return [
    'governance',
    ...GOVERNANCE_ROUTE_ORDER.filter((route) =>
      surfaces.some((surface) => surface.route === route),
    ),
  ];
};
