import { managementGroups } from '../governance/menu';
import { el } from '../dom';
import { businessHeadingDateFormatter } from '../shared/business-date';
import { parseSidebarCollapsed } from '../shared/register-view-parser';
import { brandMark } from '../brand';
import { openForm } from '../shared/forms';
import { createPasswordChangeForm } from '../password-change-form';
import { createMyProfileDrawer } from '../profile-self-service';
import { workbenchLinkSection } from '../workbench-link';
import { bindProfileLabel } from '../profile-label';
import type { SessionContext } from '../session';
import { createUiKitSection } from '../ui-kit/view';
import {
  APP_ROUTE_LABELS,
  APP_ROUTE_DESCRIPTIONS,
  appRouteFromHash,
  setAppRoute,
  type AppRoute,
} from '../shared/navigation';
import type { Viewport, RoleWorkspaceProfile, NavIconName } from '../shared/shell-types';
import { visibleCrmSections, type CrmController } from './controller';

type ShellFramePorts = Readonly<{
  viewportFor: (width: number) => Viewport;
  visibleAppRoutes: (permissions: ReadonlySet<string>) => ReadonlySet<AppRoute>;
  roleWorkspaceProfile: (permissions: ReadonlySet<string>) => RoleWorkspaceProfile;
  navIcon: (name: NavIconName) => HTMLElement;
  bootstrapView: (shell: HTMLElement, controller: CrmController) => void;
  logout: () => Promise<void>;
  context?: SessionContext | undefined;
}>;

type NavGroupBuilder = (
  title: string,
  domainIcon: NavIconName,
  items: readonly [NavIconName, string, AppRoute][],
) => void;

// 侧栏分组清单（自上而下）。MFG-3B：自 createShellSidebar 原样搬出为独立函数——该函数的完整行数
// 受 G5（≤200 行）约束，「制造主数据」独立成组后超限。只搬移，顺序、标题、图标与条目不变。
function appendNavGroups(navGroup: NavGroupBuilder): void {
  navGroup('经营管理', 'overview', [['overview', '经营总览', 'overview']]);
  navGroup('基础资料', 'operations', [['operations', '基础业务台账', 'business-data']]);
  navGroup('业务文档', 'operations', [['operations', '业务文档库', 'document-templates']]);
  navGroup('客户与商机', 'sales', [
    ['opportunities', '销售线索', 'leads'],
    ['customers', '客户管理', 'customers'],
    ['opportunities', '销售商机', 'opportunities'],
  ]);
  navGroup('技术与报价', 'cost', [
    ['opportunities', '技术需求', 'technical-requirements'],
    ['operations', '技术方案', 'technical-solutions'],
    ['cost', '成本核算', 'costing'],
    ['cost', '销售政策', 'sales-policies'],
    ['contracts', '销售报价', 'quotes'],
  ]);
  navGroup('合同与订单', 'contracts', [
    ['receivables', '信用审查', 'credit-review'],
    ['contracts', '合同管理', 'contracts'],
    ['contracts', '销售订单', 'sales-orders'],
    ['overview', '订单全景', 'order-360'],
  ]);
  navGroup('财务与风控', 'receivables', [
    ['receivables', '应收账款', 'receivables'],
    ['receivables', '催收与法务', 'collections'],
    ['receivables', '收款与核销', 'payments'],
    ['cost', '销售佣金', 'commissions'],
    ['quality', '业务风险', 'business-risks'],
  ]);
  // MFG-3B：制造主数据域子路由化（同采购 / governance 分组做法）——概览 + 物料 / BOM /
  // 工艺路线；子项按各自读权限显隐（见 commercial/manufacturing-surfaces.ts）。分组留在原
  // 「制造主数据」条目在侧栏中的位置，沿用其图标。
  navGroup('制造主数据', 'operations', [
    ['operations', '制造概览', 'manufacturing-master'],
    ['operations', '物料管理', 'manufacturing/items'],
    ['production', 'BOM 管理', 'manufacturing/boms'],
    ['production', '工艺路线', 'manufacturing/routings'],
  ]);
  navGroup('供应链与生产', 'production', [
    ['production', '物料计划', 'material-planning'],
    ['production', '生产执行', 'production-orders'],
  ]);
  // PROC-2：采购域子路由化（同 governance 分组做法）——概览 + 供应商 / 询价 / 采购订单 / 收货；
  // 子项按各自读权限显隐（见 commercial/procurement-surfaces.ts），概览沿用原「采购管理」图标。
  navGroup('采购管理', 'delivery', [
    ['delivery', '采购概览', 'procurement'],
    ['customers', '供应商与准入', 'procurement/suppliers'],
    ['cost', '询价管理', 'procurement/rfqs'],
    ['contracts', '采购订单', 'procurement/purchase-orders'],
    ['delivery', '收货管理', 'procurement/goods-receipts'],
    ['delivery', '供应商报价', 'procurement/supplier-quotes'],
    ['delivery', '批次库存', 'procurement/inventory'],
  ]);
  navGroup('质量与交付', 'quality', [
    ['quality', '质量检验', 'quality-inspection'],
    ['delivery', '发货与签收', 'shipments'],
  ]);
  navGroup('我的工作', 'governance', [
    ['governance', '我的待办', 'governance/tasks'],
    ['governance', '我的通知', 'governance/notifications'],
  ]);
  navGroup('系统管理', 'governance', [
    ['governance', '治理概览', 'governance'],
    ...managementGroups.flatMap((group) =>
      group.routes.map((route): [NavIconName, string, AppRoute] => [
        'governance',
        APP_ROUTE_LABELS[route],
        route,
      ]),
    ),
  ]);
  navGroup('开发工具', 'operations', [['operations', '组件基座', 'ui-kit']]);
}

export function createShellSidebar(
  controller: CrmController,
  width: number,
  allPermissions: ReadonlySet<string>,
  ports: ShellFramePorts,
) {
  const { viewportFor, visibleAppRoutes, roleWorkspaceProfile, navIcon } = ports;
  let viewportWidth = width;
  const sections = visibleCrmSections(controller.permissions);
  const shell = el('main', `app-shell ${viewportFor(viewportWidth)}`);
  let sidebarCollapsed = false;
  try {
    sidebarCollapsed = parseSidebarCollapsed(
      globalThis.localStorage.getItem('kingturf.sidebar.collapsed'),
    );
  } catch {
    sidebarCollapsed = false;
  }
  const renderSidebarState = () => {
    shell.classList.remove('desktop', 'tablet', 'mobile');
    shell.classList.add(viewportFor(viewportWidth));
    if (sidebarCollapsed) shell.classList.add('sidebar-collapsed');
    else shell.classList.remove('sidebar-collapsed');
    const workspace = shell.querySelector<HTMLElement>('.commercial-workspace');
    if (workspace) {
      workspace.classList.remove('desktop', 'tablet', 'mobile');
      workspace.classList.add(viewportFor(viewportWidth));
    }
  };
  renderSidebarState();
  const resizeTarget = globalThis as unknown as {
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  const handleViewportResize = () => {
    if (!shell.isConnected) {
      resizeTarget.removeEventListener?.('resize', handleViewportResize);
      return;
    }
    viewportWidth = globalThis.innerWidth || viewportWidth;
    renderSidebarState();
  };
  resizeTarget.addEventListener?.('resize', handleViewportResize);
  const aside = el('aside', 'sidebar');
  const brand = el('div', 'brand-lockup');
  const brandLogoFrame = el('span', 'brand-logo-frame');
  const brandLogo = document.createElement('img');
  brandLogo.className = 'brand-logo';
  brandLogo.src = brandMark;
  brandLogo.alt = '';
  brandLogo.width = 512;
  brandLogo.height = 512;
  const brandIdentity = el('span', 'brand-identity');
  brandIdentity.append(
    el('strong', 'brand-name', '金特夫'),
    el('small', 'brand-english', 'KING TURF'),
  );
  brandLogoFrame.setAttribute('aria-label', '金特夫 King Turf');
  brandLogoFrame.append(brandLogo, brandIdentity);
  brand.append(brandLogoFrame);
  const sidebarToggle = el('button', 'sidebar-toggle');
  sidebarToggle.type = 'button';
  const renderSidebarToggle = () => {
    sidebarToggle.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${sidebarCollapsed ? 'm9 18 6-6-6-6' : 'm15 18-6-6 6-6'}"></path></svg>`;
    sidebarToggle.setAttribute('aria-label', sidebarCollapsed ? '展开左侧导航' : '收起左侧导航');
    sidebarToggle.setAttribute('title', sidebarCollapsed ? '展开导航' : '收起导航');
    sidebarToggle.setAttribute('aria-expanded', String(!sidebarCollapsed));
  };
  renderSidebarToggle();
  sidebarToggle.addEventListener('click', () => {
    sidebarCollapsed = !sidebarCollapsed;
    renderSidebarState();
    renderSidebarToggle();
    try {
      globalThis.localStorage.setItem('kingturf.sidebar.collapsed', String(sidebarCollapsed));
    } catch {
      // The visible state still works when storage is unavailable.
    }
  });
  aside.append(brand);
  const nav = el('nav');
  nav.id = 'app-navigation';
  nav.setAttribute('aria-label', '业务导航');
  const visibleRoutes = visibleAppRoutes(allPermissions);
  const roleProfile = roleWorkspaceProfile(allPermissions);
  const currentRoute =
    typeof globalThis.location === 'undefined'
      ? 'overview'
      : appRouteFromHash(globalThis.location.hash);
  const navGroup = (
    title: string,
    domainIcon: NavIconName,
    items: readonly [NavIconName, string, AppRoute][],
  ) => {
    const visibleItems = items.filter(([, , route]) => visibleRoutes.has(route));
    if (visibleItems.length === 0) return;
    const routes = visibleItems.map(([, , route]) => route);
    const group = el(
      'section',
      `nav-group${routes.includes(currentRoute) ? ' open active-domain' : ''}`,
    );
    const childrenId = `nav-domain-${routes[0] ?? 'available'}`;
    const parent = el('button', 'nav-parent');
    parent.type = 'button';
    parent.title = title;
    parent.setAttribute('data-nav-routes', routes.join(' '));
    parent.setAttribute('aria-controls', childrenId);
    parent.setAttribute('aria-expanded', String(routes.includes(currentRoute)));
    const parentIcon = el('span', 'nav-glyph');
    parentIcon.append(navIcon(domainIcon));
    parent.append(parentIcon, el('span', 'nav-text', title), el('span', 'nav-parent-chevron', '›'));
    const children = el('div', 'nav-children');
    children.id = childrenId;
    parent.addEventListener('click', () => {
      if (sidebarCollapsed) {
        sidebarCollapsed = false;
        renderSidebarState();
        renderSidebarToggle();
      }
      const open = !group.classList.contains('open');
      group.classList.toggle('open', open);
      parent.setAttribute('aria-expanded', String(open));
    });
    let previousGroup = '';
    for (const [icon, label, route] of visibleItems) {
      const category = managementGroups.find((group) => group.routes.includes(route))?.title;
      if (title === '系统管理' && category && category !== previousGroup) {
        children.append(el('strong', 'gov-nav-heading', category));
        previousGroup = category;
      }
      const item = el('button', `nav-item${currentRoute === route ? ' active' : ''}`);
      item.title = label;
      item.setAttribute('data-app-route', route);
      item.setAttribute('aria-current', currentRoute === route ? 'page' : 'false');
      item.addEventListener('click', () => {
        setAppRoute(route);
      });
      const iconBox = el('span', 'nav-glyph');
      iconBox.append(navIcon(icon));
      item.append(iconBox, el('span', 'nav-text', label));
      children.append(item);
    }
    group.append(parent, children);
    nav.append(group);
  };
  appendNavGroups(navGroup);
  aside.append(nav);
  return { shell, aside, nav, sidebarToggle, sections, visibleRoutes, roleProfile, currentRoute };
}

function createSkipLink(content: HTMLElement): HTMLAnchorElement {
  const link = el('a', 'skip-link', '跳转到主要内容');
  link.href = '#main-content';
  link.addEventListener('click', (event) => {
    event.preventDefault();
    content.focus();
  });
  return link;
}

function createMobileNavToggle(shell: HTMLElement, nav: HTMLElement): HTMLButtonElement {
  const toggle = el('button', 'mobile-nav-toggle', '菜单');
  toggle.type = 'button';
  toggle.setAttribute('aria-label', '打开业务导航');
  toggle.setAttribute('aria-controls', nav.id);
  toggle.setAttribute('aria-expanded', 'false');
  toggle.addEventListener('click', () => {
    const expanded = shell.classList.toggle('mobile-nav-open');
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.setAttribute('aria-label', expanded ? '关闭业务导航' : '打开业务导航');
    if (expanded) nav.querySelector<HTMLElement>('.nav-parent')?.focus();
  });
  return toggle;
}

function createProfileMenu(
  profileLabel: string,
  roleTitle: string,
  logout: () => Promise<void>,
  context: SessionContext | undefined,
): HTMLElement {
  const profile = el('details', 'profile-menu');
  const summary = el('summary', 'profile-chip');
  const fallbackLabel = profileLabel;
  const avatar = el('span', 'profile-avatar', profileLabel.slice(0, 1));
  const label = el('span', 'profile-name', profileLabel);
  const updateLabel = (preferredName: string | null) => {
    const shown = preferredName?.trim() ? preferredName : fallbackLabel;
    avatar.textContent = shown.slice(0, 1);
    label.textContent = shown;
    summary.setAttribute('aria-label', shown + '，' + roleTitle + '，账号菜单');
  };
  summary.setAttribute('data-testid', 'kt-profile-menu');
  summary.setAttribute('aria-label', profileLabel + '，' + roleTitle + '，账号菜单');
  summary.append(
    avatar,
    label,
    el('span', 'profile-role', roleTitle),
    el('span', 'profile-menu-chevron', '⌄'),
  );
  if (context) bindProfileLabel(context.owner, fallbackLabel, updateLabel);
  const actions = el('div', 'profile-menu-actions');
  const profileButton = el('button', 'secondary', '个人资料');
  profileButton.type = 'button';
  profileButton.dataset.testid = 'kt-profile-open';
  profileButton.disabled = context === undefined;
  profileButton.addEventListener('click', () => {
    if (!context?.owner.isCurrent()) return;
    profile.open = false;
    const drawer = createMyProfileDrawer(context, summary, workbenchLinkSection(context));
    document.body.append(drawer);
    drawer.querySelector<HTMLElement>('.drawer-close')?.focus();
  });
  const changePassword = el('button', 'secondary', '修改密码');
  changePassword.type = 'button';
  changePassword.disabled = context === undefined;
  changePassword.addEventListener('click', () => {
    if (!context?.owner.isCurrent()) return;
    profile.open = false;
    const previous = summary;
    const overlay = el('div', 'drawer-root');
    const backdrop = el('div', 'drawer-overlay');
    backdrop.addEventListener('click', () => {
      close();
    });
    const drawer = el('section', 'detail-drawer');
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-modal', 'true');
    drawer.setAttribute('aria-label', '修改密码');
    drawer.tabIndex = -1;
    const header = el('header', 'drawer-header');
    const title = el('h2', '', '修改密码');
    const closeButton = el('button', 'drawer-close', '×');
    closeButton.type = 'button';
    closeButton.setAttribute('aria-label', '关闭修改密码');
    header.append(title, closeButton);
    const body = el('div', 'drawer-body');
    const relogin = () => {
      globalThis.location.reload();
    };
    const form = createPasswordChangeForm({
      context,
      onSuccess: () => {
        closeButton.hidden = true;
      },
      onRelogin: relogin,
    });
    body.append(form);
    drawer.append(header, body);
    overlay.append(backdrop, drawer);
    document.body.append(overlay);
    const close = () => {
      if (form.dataset.passwordChangePending === 'true') return;
      if (form.dataset.passwordChangeSucceeded === 'true') {
        relogin();
        return;
      }
      overlay.remove();
      previous.focus();
    };
    closeButton.addEventListener('click', close);
    drawer.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = Array.from(
        drawer.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)'),
      ).filter((node) => !node.hidden && node.getAttribute('aria-hidden') !== 'true');
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
    (form.elements[0] as HTMLElement | undefined)?.focus();
  });
  const button = el('button', 'secondary', '退出登录');
  button.type = 'button';
  const status = el('p', 'profile-menu-status');
  status.setAttribute('role', 'status');
  button.addEventListener('click', () => {
    button.disabled = true;
    status.setAttribute('role', 'status');
    status.textContent = '正在退出…';
    void logout()
      .then(() => {
        globalThis.location.reload();
      })
      .catch(() => {
        button.disabled = false;
        status.textContent = '退出未完成，请重试；当前登录状态未被清除。';
        status.setAttribute('role', 'alert');
      });
  });
  actions.append(profileButton, changePassword, button, status);
  profile.append(summary, actions);
  return profile;
}

export function createShellOverview(
  frame: ReturnType<typeof createShellSidebar>,
  controller: CrmController,
  allPermissions: ReadonlySet<string>,
  profileLabel: string,
  ports: ShellFramePorts,
): HTMLElement {
  const { shell, aside, nav, sidebarToggle, sections, visibleRoutes, roleProfile, currentRoute } =
    frame;
  const { bootstrapView, logout } = ports;
  const sidebarFooter = el('div', 'sidebar-footer');
  sidebarFooter.append(el('span', 'online-dot'), el('span', '', '生产环境 · erp.kingturf.cn'));
  aside.append(sidebarFooter);
  const content = el('section', 'workspace');
  content.id = 'main-content';
  content.tabIndex = -1;
  content.setAttribute('aria-label', '主要内容');
  shell.append(createSkipLink(content));
  const utility = el('header', 'utility-bar');
  const utilityLeading = el('div', 'utility-leading');
  const utilityContext = el('span', 'utility-context', APP_ROUTE_LABELS[currentRoute]);
  utilityContext.setAttribute('data-utility-context', 'true');
  const mobileNavToggle = createMobileNavToggle(shell, nav);
  utilityLeading.append(mobileNavToggle, sidebarToggle, utilityContext);
  const search = el('button', 'global-search');
  search.type = 'button';
  search.setAttribute('aria-label', '进入客户查询');
  search.hidden = !visibleRoutes.has('customers');
  search.append(
    el('span', 'search-symbol', '⌕'),
    el('span', '', '搜索客户、订单或业务编号'),
    el('span', 'search-action', '进入查询'),
  );
  search.addEventListener('click', () => {
    setAppRoute('customers');
  });
  const profile = createProfileMenu(profileLabel, roleProfile.title, logout, ports.context);
  utility.append(utilityLeading, search, profile);
  content.append(utility);
  const routeContext = el('header', 'route-context-header');
  routeContext.id = 'route-heading';
  routeContext.setAttribute('data-route-context', 'true');
  routeContext.hidden = currentRoute === 'overview';
  routeContext.append(
    el('p', 'eyebrow', `金特夫业务系统 · ${APP_ROUTE_LABELS[currentRoute]}`),
    el('h1', '', APP_ROUTE_LABELS[currentRoute]),
    el('p', 'page-subtitle', APP_ROUTE_DESCRIPTIONS[currentRoute]),
  );
  content.append(routeContext);
  // ADR-0014/U1：#/ui-kit 演示页骨架随壳挂载（渲染体在 ui-kit/render.tsx 独立 chunk）。
  if (visibleRoutes.has('ui-kit')) content.append(createUiKitSection());
  const header = el('header', 'topbar');
  const title = el('div');
  const today = businessHeadingDateFormatter().format(new Date());
  title.append(el('p', 'eyebrow', `经营总览 · ${today}`), el('h1', '', '经营概览'));
  title.append(el('p', 'page-subtitle', '经营指标、重点待办与异常事项'));
  header.append(title);
  if (sections.customerCreate) {
    const create = el('button', 'primary', '＋ 新建客户');
    create.addEventListener('click', () => {
      openForm(
        shell,
        '新建客户',
        '建立客户主档后，可继续补充联系人、商机和跟进活动。',
        [
          {
            name: 'name',
            label: '客户名称',
            required: true,
            placeholder: '例如：华东体育设施有限公司',
            minLength: 2,
            maxLength: 120,
          },
          {
            name: 'customerNumber',
            label: '客户编号',
            required: true,
            placeholder: '例如：CUS-2026-001',
            minLength: 3,
            maxLength: 64,
            hint: '建议使用公司统一的客户编码规则。',
          },
          { name: 'tags', label: '客户标签', placeholder: '多个标签用逗号分隔' },
        ],
        '创建客户',
        async (values) => {
          await controller.createCustomer({
            name: values.name ?? '',
            customerNumber: values.customerNumber ?? '',
            tags: (values.tags ?? '')
              .split(/[,，]/u)
              .map((tag) => tag.trim())
              .filter(Boolean),
          });
          bootstrapView(shell, controller);
        },
      );
    });
    header.append(create);
  }
  content.append(header);
  header.setAttribute('data-route-view', 'overview');
  const roleHome = el('section', 'role-home');
  roleHome.setAttribute('data-route-view', 'overview');
  const roleHomeHead = el('header', 'role-home-head');
  const roleHomeCopy = el('div');
  roleHomeCopy.append(
    el('p', 'eyebrow', '我的岗位工作台'),
    el('h2', '', roleProfile.title),
    el('p', 'muted', roleProfile.description),
  );
  const domainList = el('div', 'role-domain-list');
  for (const domain of roleProfile.domains) domainList.append(el('span', 'role-domain', domain));
  roleHomeHead.append(roleHomeCopy, domainList);
  roleHome.append(roleHomeHead);
  const roleTaskGrid = el('div', 'role-task-grid');
  for (const route of visibleRoutes) {
    if (route === 'overview') continue;
    const task = el('button', 'role-task');
    task.type = 'button';
    task.setAttribute('data-role-task-route', route);
    task.addEventListener('click', () => {
      setAppRoute(route);
    });
    task.append(
      el('span', 'role-task-state', '可处理'),
      el('strong', '', APP_ROUTE_LABELS[route]),
      el('small', '', APP_ROUTE_DESCRIPTIONS[route]),
      el('span', 'role-task-count', '正在汇总当前岗位数据…'),
      el('span', 'role-task-action', '进入工作台 →'),
    );
    roleTaskGrid.append(task);
  }
  if (roleTaskGrid.children.length === 0)
    roleTaskGrid.append(el('p', 'empty', '当前岗位暂无可处理业务入口'));
  roleHome.append(roleTaskGrid);
  content.append(roleHome);
  const flow = el('section', 'panel business-flow');
  flow.setAttribute('data-route-view', 'overview');
  const flowHead = el('div', 'panel-head');
  flowHead.append(el('div', '', '销售到回款主链'), el('span', 'flow-caption', '端到端业务进度'));
  flow.append(flowHead);
  const flowRail = el('div', 'flow-rail');
  for (const [index, label] of [
    '线索',
    '客户',
    '商机',
    '技术需求',
    '报价',
    '合同',
    '订单',
    '回款',
  ].entries()) {
    const step = el('div', `flow-step${index === 0 ? ' current' : ''}`);
    step.append(el('span', 'flow-node', String(index + 1)), el('span', '', label));
    flowRail.append(step);
  }
  flow.append(flowRail);
  if (allPermissions.has('executive-dashboard:read')) content.append(flow);
  return content;
}
