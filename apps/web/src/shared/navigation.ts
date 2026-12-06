export type AppRoute =
  | 'overview'
  | 'business-data'
  | 'document-templates'
  | 'leads'
  | 'customers'
  | 'opportunities'
  | 'technical-requirements'
  | 'technical-solutions'
  | 'costing'
  | 'sales-policies'
  | 'quotes'
  | 'credit-review'
  | 'contracts'
  | 'sales-orders'
  | 'order-360'
  | 'receivables'
  | 'collections'
  | 'payments'
  | 'commissions'
  | 'business-risks'
  | 'manufacturing-master'
  | 'manufacturing/items'
  | 'manufacturing/boms'
  | 'manufacturing/routings'
  | 'procurement'
  | 'procurement/suppliers'
  | 'procurement/rfqs'
  | 'procurement/purchase-orders'
  | 'procurement/goods-receipts'
  | 'procurement/supplier-quotes'
  | 'procurement/inventory'
  | 'material-planning'
  | 'production-orders'
  | 'quality-inspection'
  | 'shipments'
  | 'governance'
  | 'governance/identity'
  | 'governance/organization'
  | 'governance/audit'
  | 'governance/master-data'
  | 'governance/numbering'
  | 'governance/rules'
  | 'governance/workflow'
  | 'governance/notifications'
  | 'governance/tasks'
  | 'governance/events'
  | 'governance/settings'
  | 'governance/system'
  | 'ui-kit';

export const APP_ROUTE_LABELS: Readonly<Record<AppRoute, string>> = {
  overview: '经营总览',
  'business-data': '基础业务台账',
  'document-templates': '业务文档库',
  leads: '销售线索',
  customers: '客户管理',
  opportunities: '销售商机',
  'technical-requirements': '技术需求',
  'technical-solutions': '技术方案',
  costing: '成本核算',
  'sales-policies': '销售政策',
  quotes: '销售报价',
  'credit-review': '信用审查',
  contracts: '合同管理',
  'sales-orders': '销售订单',
  'order-360': '订单全景',
  receivables: '应收账款',
  collections: '催收与法务',
  payments: '收款与核销',
  commissions: '销售佣金',
  'business-risks': '业务风险',
  'manufacturing-master': '制造概览',
  'manufacturing/items': '物料管理',
  'manufacturing/boms': 'BOM 管理',
  'manufacturing/routings': '工艺路线',
  procurement: '采购概览',
  'procurement/suppliers': '供应商与准入',
  'procurement/rfqs': '询价管理',
  'procurement/purchase-orders': '采购订单',
  'procurement/goods-receipts': '收货管理',
  'procurement/supplier-quotes': '供应商报价',
  'procurement/inventory': '批次库存',
  'material-planning': '物料计划',
  'production-orders': '生产执行',
  'quality-inspection': '质量检验',
  shipments: '发货与签收',
  governance: '系统管理与治理',
  'governance/identity': '身份与授权',
  'governance/organization': '组织与员工',
  'governance/audit': '审计中心',
  'governance/master-data': '主数据',
  'governance/numbering': '编号规则',
  'governance/rules': '业务规则',
  'governance/workflow': '流程定义',
  'governance/notifications': '我的通知',
  'governance/tasks': '我的待办',
  'governance/events': '事件运行',
  'governance/settings': '租户参数',
  'governance/system': '业务对象',
  'ui-kit': 'UI 组件基座',
};
const APP_ROUTE_DESCRIPTIONS: Readonly<Record<AppRoute, string>> = {
  overview: '指标、待办与经营异常',
  'business-data': '维护基础资料，核对历史销售、发货和财务草稿',
  'document-templates': '技术、采购、合同、质量与交付模板',
  leads: '线索认领、分配与跟进',
  customers: '客户档案、联系人与活动',
  opportunities: '商机阶段、金额与赢率',
  'technical-requirements': '产品规格与工程条件',
  'technical-solutions': '方案版本与技术依据',
  costing: '成本模型、明细与差异',
  'sales-policies': '毛利、折扣与审批规则',
  quotes: '报价版本、毛利与签发',
  'credit-review': '客户额度与信用敞口',
  contracts: '合同版本、条款与签署',
  'sales-orders': '订单创建、释放与状态',
  'order-360': '订单全链路与业务证据',
  receivables: '应收余额、账龄与到期',
  collections: '催收承诺、升级与法务移交',
  payments: '银行收款、认领与核销',
  commissions: '佣金计提、释放与支付',
  'business-risks': '风险评价、责任与处置',
  'manufacturing-master': '物料、BOM 与工艺路线版本状态汇总',
  'manufacturing/items': '物料版本、规格参数与草稿发布',
  'manufacturing/boms': 'BOM 版本、组件层级与替代料',
  'manufacturing/routings': '工艺路线版本与顺序工序',
  procurement: '采购待办汇总、供应商报价与批次库存台账',
  'procurement/suppliers': '供应商准入、资质审核与联系信息',
  'procurement/rfqs': '询价单创建、发布与关闭，行项与报价对比',
  'procurement/purchase-orders': '采购订单签发、取消与收货进度，采购合同文件工作流',
  'procurement/goods-receipts': '批次收货登记与数量核对（收货单不可变）',
  'procurement/supplier-quotes': '供应商报价登记、有效期与询价明细对比',
  'procurement/inventory': '批次结存、库存移动流水与库位管理',
  'material-planning': '需求运算、库存抵扣与建议',
  'production-orders': '工单、用料、报工与入库',
  'quality-inspection': '检验、处置与批次追溯',
  shipments: '发货门禁、物流与签收',
  governance: '组织、权限与平台配置',
  'governance/identity': '角色、权限与数据范围',
  'governance/organization': '公司、部门与员工归属',
  'governance/audit': '人员、操作与业务审计记录',
  'governance/master-data': '业务分类、条目与生效版本',
  'governance/numbering': '业务编号、版本与分配规则',
  'governance/rules': '规则版本、发布与试算',
  'governance/workflow': '流程版本与实例启动',
  'governance/notifications': '消息通知与个人偏好',
  'governance/tasks': '我可处理的审批任务',
  'governance/events': '事件投递状态计数',
  'governance/settings': '参数草稿与发布历史',
  'governance/system': '业务对象定义与版本',
  'ui-kit': '组件原语演示与视觉验收（ADR-0014/U1）',
};

export const routeViewSelector = (route: AppRoute): string => `[data-route-view~="${route}"]`;

const APP_ROUTES = new Set<AppRoute>(Object.keys(APP_ROUTE_LABELS) as AppRoute[]);

export function appRouteFromHash(hash: string): AppRoute {
  const fragment = hash.replace(/^#\/?/u, '');
  const [path, query] = fragment.split('?');
  const candidate = path as AppRoute;
  if (!APP_ROUTES.has(candidate)) return 'overview';
  if (query !== undefined) {
    if (candidate === 'quotes') {
      const params = new URLSearchParams(query);
      if (
        [...params.keys()].length !== 1 ||
        !params.get('approval')?.trim()
      )
        return 'overview';
    } else if (
      !['material-planning', 'procurement/rfqs', 'procurement/inventory'].includes(candidate)
    ) {
      return 'overview';
    }
  }
  return candidate;
}

function applyRouteVisibility(
  root: HTMLElement,
  route = appRouteFromHash(
    typeof globalThis.location === 'undefined' ? '' : globalThis.location.hash,
  ),
): void {
  const views = [root, ...Array.from(root.querySelectorAll<HTMLElement>('[data-route-view]'))];
  for (const view of views) {
    const routes = view.getAttribute('data-route-view');
    if (routes) view.hidden = !routes.split(/\s+/u).includes(route);
  }
}

const navigationDisposers = new WeakMap<HTMLElement, () => void>();

function setAppRoute(route: AppRoute): void {
  if (typeof globalThis.location === 'undefined') return;
  const hash = `#/${route}`;
  if (globalThis.location.hash !== hash) globalThis.location.hash = hash;
}

export function installAppNavigation(shell: HTMLElement): void {
  navigationDisposers.get(shell)?.();
  const events = new AbortController();
  const availableRoutes = new Set(
    Array.from(shell.querySelectorAll<HTMLElement>('[data-app-route]')).map(
      (item) => item.dataset.appRoute as AppRoute,
    ),
  );
  const fallbackRoute = availableRoutes.values().next().value;
  const allowedRoute = (requested: AppRoute) => {
    if (availableRoutes.has(requested)) return requested;
    if (requested === 'governance/workflow' && availableRoutes.has('governance/tasks'))
      return 'governance/tasks';
    if (requested === 'governance/system')
      return (
        (['governance/settings', 'governance/events'] as const).find((r) =>
          availableRoutes.has(r),
        ) ?? fallbackRoute
      );
    return fallbackRoute;
  };
  const closeMobileNavigation = () => {
    shell.classList.remove('mobile-nav-open');
    const toggle = shell.querySelector<HTMLButtonElement>('.mobile-nav-toggle');
    toggle?.setAttribute('aria-expanded', 'false');
    toggle?.setAttribute('aria-label', '打开业务导航');
  };
  const focusRouteHeading = (route: AppRoute) => {
    const heading =
      route === 'overview'
        ? shell.querySelector<HTMLElement>('.topbar h1')
        : shell.querySelector<HTMLElement>('[data-route-context] h1');
    heading?.setAttribute('tabindex', '-1');
    heading?.focus();
  };
  const apply = (route: AppRoute) => {
    for (const item of Array.from(shell.querySelectorAll<HTMLElement>('[data-app-route]'))) {
      const active = item.dataset.appRoute === route;
      item.classList.toggle('active', active);
      item.setAttribute('aria-current', active ? 'page' : 'false');
    }
    for (const parent of Array.from(shell.querySelectorAll<HTMLElement>('[data-nav-routes]'))) {
      const routes = (parent.dataset.navRoutes ?? '').split(/\s+/u);
      const active = routes.includes(route);
      const group = parent.parentElement;
      parent.classList.toggle('active', active);
      group?.classList.toggle('active-domain', active);
      if (active) {
        group?.classList.add('open');
        parent.setAttribute('aria-expanded', 'true');
      }
    }
    applyRouteVisibility(shell, route);
    const routeContext = shell.querySelector<HTMLElement>('[data-route-context]');
    if (routeContext) {
      routeContext.hidden = route === 'overview';
      const heading = routeContext.querySelector<HTMLElement>('h1');
      const description = routeContext.querySelector<HTMLElement>('.page-subtitle');
      const breadcrumb = routeContext.querySelector<HTMLElement>('.eyebrow');
      if (heading) heading.textContent = APP_ROUTE_LABELS[route];
      if (description) description.textContent = APP_ROUTE_DESCRIPTIONS[route];
      if (breadcrumb) breadcrumb.textContent = `金特夫业务系统 · ${APP_ROUTE_LABELS[route]}`;
    }
    const utilityContext = shell.querySelector<HTMLElement>('[data-utility-context]');
    if (utilityContext) utilityContext.textContent = APP_ROUTE_LABELS[route];
    const placeholder = shell.querySelector<HTMLElement>('[data-route-placeholder]');
    if (!placeholder) return;
    const hasView = Array.from(shell.querySelectorAll<HTMLElement>('[data-route-view]')).some(
      (view) => !view.hidden && (view.dataset.routeView ?? '').split(/\s+/u).includes(route),
    );
    placeholder.hidden = hasView;
    placeholder.textContent = `${APP_ROUTE_LABELS[route]}：当前账号在本模块暂无可用功能，请联系权限管理员核对岗位职责。`;
  };
  for (const item of Array.from(shell.querySelectorAll<HTMLElement>('[data-app-route]'))) {
    item.addEventListener(
      'click',
      () => {
        setAppRoute(item.dataset.appRoute as AppRoute);
      },
      { signal: events.signal },
    );
  }
  shell.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || !shell.classList.contains('mobile-nav-open')) return;
      closeMobileNavigation();
      shell.querySelector<HTMLButtonElement>('.mobile-nav-toggle')?.focus();
    },
    { signal: events.signal },
  );
  const initial =
    typeof globalThis.location === 'undefined'
      ? 'overview'
      : appRouteFromHash(globalThis.location.hash);
  const initialAllowed = allowedRoute(initial);
  if (initialAllowed === undefined) return;
  apply(initialAllowed);
  if (initialAllowed !== initial) setAppRoute(initialAllowed);
  const observer = new MutationObserver(() => {
    if (!shell.isConnected) return;
    const route = allowedRoute(appRouteFromHash(globalThis.location.hash));
    if (route) applyRouteVisibility(shell, route);
  });
  observer.observe(shell, { childList: true, subtree: true });
  const dispose = () => {
    events.abort();
    observer.disconnect();
    navigationDisposers.delete(shell);
  };
  navigationDisposers.set(shell, dispose);
  globalThis.addEventListener(
    'hashchange',
    () => {
      if (!shell.isConnected) {
        dispose();
        return;
      }
      const requested = appRouteFromHash(globalThis.location.hash);
      const allowed = allowedRoute(requested);
      if (allowed === undefined) return;
      closeMobileNavigation();
      apply(allowed);
      focusRouteHeading(allowed);
      if (allowed !== requested) setAppRoute(allowed);
    },
    { signal: events.signal },
  );
}

export {
  APP_ROUTE_DESCRIPTIONS,
  APP_ROUTES,
  applyRouteVisibility,
  navigationDisposers,
  setAppRoute,
};
