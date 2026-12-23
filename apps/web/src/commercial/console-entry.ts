// U3-COM-1/2：commercial 控制台宿主（governance console-entry 同模式）。
// 裁定15（2026-11-20）：cssCodeSplit:false 后全部 CSS 合并进主包并经 index.html
// 静态 <link> 加载——样式 import 落在本宿主的静态图上；页面渲染体经动态 import
// 独立 chunk（登录入口预算不受影响），宿主连接浏览器 DOM 后挂载。
import '@kingturf/ui/tokens.css';
import '@kingturf/ui/components.css';
import './console/commercial-console.css';
import './console/manufacturing-console.css';
import { el } from '../dom';
import type { SalesViewController, SalesViewPorts } from './sales-view-ports';
import type { PricingViewController, PricingViewPorts } from './pricing-view-ports';
import type { CreditContractViewContext } from './credit-contract-view-ports';
import type { CrmController } from '../crm/controller';
import type { Employee, Lead } from '../crm/types';
import { itemVersionOptions } from './cost-factor-form';
import type { OpportunityListPorts } from './console/opportunity-list';
import type { SolutionConsolePorts } from './console/solution-ports';
import type { QuoteConsolePorts, QuoteSnapshot } from './console/quote-ports';
import type { CostMatrixConsolePorts } from './console/cost-matrix-ports';
import type { CtrConsolePorts } from './console/ctr-ports';
import type { PolicyConsolePorts } from './console/policy-ports';
import type { CreditConsolePorts, CreditRow } from './console/credit-ports';
import type { LeadConsolePorts } from './console/lead-ports';
import type { CustomerConsolePorts } from './console/customer-ports';
import { creditPortFor } from './console/customer-credit-port';
import { setAppRoute } from '../shared/navigation';
import { quoteDrafts } from './related-record';
import type { ConsoleMountPorts } from './console/mount';

const createConsoleHost = (
  route: string,
  testId: string,
  mount: ConsoleMountPorts,
): HTMLElement => {
  const section = el('section', `commercial-console ${route}-console`);
  section.setAttribute('data-route-view', route);
  section.setAttribute('data-testid', testId);
  void import('./console/mount').then(({ mountCommercialConsole }) => {
    if (section.isConnected && typeof globalThis.document === 'object')
      mountCommercialConsole(section, mount);
  });
  return section;
};

export function appendOpportunityConsole(
  workspace: HTMLElement,
  controller: SalesViewController,
  permissions: ReadonlySet<string>,
  salesViewPorts: SalesViewPorts,
): void {
  const loadPage = controller.loadOpportunityPage?.bind(controller);
  const ports: OpportunityListPorts = {
    ...(controller.quoteLauncher ? { quoteLauncher: controller.quoteLauncher } : {}),
    permissions,
    initialOpportunities: controller.opportunities,
    ...(controller.opportunityNextCursor === undefined
      ? {}
      : { initialNextCursor: controller.opportunityNextCursor }),
    ...(controller.opportunityTotal === undefined
      ? {}
      : { initialTotal: controller.opportunityTotal }),
    ...(controller.opportunitySummary === undefined
      ? {}
      : { initialSummary: controller.opportunitySummary }),
    ...(loadPage === undefined ? {} : { loadPage }),
    customers: controller.customers,
    today: new Date().toISOString().slice(0, 10),
    displayMoney: salesViewPorts.displayMoney,
    pipelineSummary: (opportunities, today) =>
      salesViewPorts.opportunityPipelineSummary(opportunities, today),
    createOpportunity: async (payload) => {
      await controller.submit('/api/v1/opportunities', payload);
      return controller.opportunities;
    },
    transitionOpportunity: async (opportunity, status, reason) => {
      await controller.transitionOpportunity(opportunity, status, reason);
      return controller.opportunities;
    },
    linkLegacyCustomer: async (opportunity, customerId, reason) => {
      if (!Number.isInteger(opportunity.version)) throw new Error('商机版本信息不可用');
      await controller.submit(
        `/api/v1/opportunities/${encodeURIComponent(opportunity.id)}/customer-link`,
        { customerId, reason, expectedVersion: opportunity.version },
        'PATCH',
      );
      await controller.load();
      return controller.opportunities;
    },
    refresh: async () => {
      await controller.load();
      return controller.opportunities;
    },
  };
  workspace.append(
    createConsoleHost('opportunities', 'kt-commercial-opportunities', {
      kind: 'opportunities',
      ports,
    }),
  );
}

export function appendSolutionConsole(
  workspace: HTMLElement,
  controller: SalesViewController,
  permissions: ReadonlySet<string>,
  salesViewPorts: SalesViewPorts,
): void {
  const ports: SolutionConsolePorts = {
    fieldQuotePilot: controller.fieldQuotePilot === true,
    permissions,
    initialSolutions: controller.views.get('/api/v1/technical-solutions') ?? [],
    initialCtrs: controller.views.get('/api/v1/ctrs') ?? [],
    technicalSolutionOpportunityId: salesViewPorts.technicalSolutionOpportunityId,
    textValue: (value, fallback = '') => salesViewPorts.textValue(value, fallback),
    formValue: (value) => salesViewPorts.formValue(value),
    displayRequirement: (value) => salesViewPorts.displayRequirement(value),
    submit: async (path, payload, method) => {
      await controller.submit(path, payload, method);
    },
    refresh: async () => {
      await controller.load();
      return {
        solutions: controller.views.get('/api/v1/technical-solutions') ?? [],
        ctrs: controller.views.get('/api/v1/ctrs') ?? [],
      };
    },
  };
  workspace.append(
    createConsoleHost('technical-solutions', 'kt-commercial-solutions', {
      kind: 'technical-solutions',
      ports,
    }),
  );
}

export function appendQuoteConsole(
  workspace: HTMLElement,
  controller: PricingViewController,
  permissions: ReadonlySet<string>,
  pricingViewPorts: PricingViewPorts,
): void {
  const getQuoteApprovalTasks = controller.api.get;
  let preferredCostDecisionId = controller.preferredQuoteCostDecisionId;
  const initialSnapshot = (): QuoteSnapshot => ({
    quotes: controller.views.get('/api/v1/quotes') ?? [],
    costs: controller.views.get('/api/v1/cost-evaluations') ?? [],
    policies: (controller.views.get('/api/v1/sales-policies') ?? []).filter(
      (item) => item.status === 'PUBLISHED',
    ),
    solutions: controller.views.get('/api/v1/technical-solutions') ?? [],
    ctrs: controller.views.get('/api/v1/ctrs') ?? [],
    preferredCostDecisionId:
      controller.preferredQuoteCostDecisionId === ''
        ? preferredCostDecisionId
        : controller.preferredQuoteCostDecisionId,
  });
  const ports: QuoteConsolePorts = {
    fieldQuotePilot: controller.fieldQuotePilot === true,
    currentSnapshot: initialSnapshot,
    onDraft: (open) => {
      quoteDrafts.register(workspace, host, 'quotes', open);
    },
    permissions,
    initialSnapshot: initialSnapshot(),
    textValue: (value, fallback = '') => pricingViewPorts.textValue(value, fallback),
    recordValue: (value) => pricingViewPorts.recordValue(value),
    decimalValue: (value) => pricingViewPorts.decimalValue(value),
    printIssuedQuote: async (quote, target) => {
      const revisionId = pricingViewPorts.textValue(quote.id, '');
      if (!revisionId) throw new Error('报价版本信息不可用，无法打印');
      const print = controller.api.get;
      if (!print) throw new Error('当前接口不支持安全报价打印');
      const customerPrint = await print(
        `/api/v1/quotes/${encodeURIComponent(revisionId)}/customer-print`,
      );
      pricingViewPorts.printIssuedQuote(customerPrint, target);
    },
    submit: async (path, payload, method) => {
      await controller.submit(path, payload, method);
      return controller.revisionState;
    },
    command: async (revisionId, action, payload) => {
      await controller.quoteCommand(revisionId, action, payload);
    },
    clearPreferredCostDecisionId: () => {
      preferredCostDecisionId = '';
      controller.preferredQuoteCostDecisionId = '';
    },
    refresh: async () => {
      await controller.load();
      return initialSnapshot();
    },
    ...(controller.api.get
      ? {
          loadQuotePreparationCtrs: async (opportunityId: string) => {
            const response = await controller.api.get?.(
              `/api/v1/opportunities/${encodeURIComponent(opportunityId)}/quote-preparation-ctrs`,
            );
            const record = pricingViewPorts.recordValue(response);
            return Array.isArray(record.items)
              ? record.items.map((item) => pricingViewPorts.recordValue(item))
              : [];
          },
        }
      : {}),
    ...(getQuoteApprovalTasks
      ? {
          loadQuoteRevision: async (revisionId: string) =>
            pricingViewPorts.recordValue(
              await controller.api.get?.(`/api/v1/quotes/${encodeURIComponent(revisionId)}`),
            ),
          loadApprovalTasks: async (input: Readonly<{ query?: string; cursor?: string }>) => {
            const query = new URLSearchParams({ limit: '20' });
            query.set('view', 'detail');
            if (input.query?.trim()) query.set('q', input.query.trim());
            if (input.cursor) query.set('cursor', input.cursor);
            const response = await getQuoteApprovalTasks(
              `/api/v1/quote-approval-tasks?${query.toString()}`,
            );
            const record = pricingViewPorts.recordValue(response);
            return {
              items: Array.isArray(record.items)
                ? record.items.map((item) => pricingViewPorts.recordValue(item))
                : [],
              nextCursor: typeof record.nextCursor === 'string' ? record.nextCursor : null,
              total: typeof record.total === 'number' ? record.total : 0,
            };
          },
        }
      : {}),
  };
  controller.preferredQuoteCostDecisionId = '';
  const host = createConsoleHost('quotes', 'kt-commercial-quotes', { kind: 'quotes', ports });
  workspace.append(host);
}

export function appendCostMatrixConsole(
  workspace: HTMLElement,
  controller: PricingViewController,
  permissions: ReadonlySet<string>,
  pricingViewPorts: PricingViewPorts,
): void {
  const summaries = controller.api.listCostMatrixSummaries?.bind(controller.api);
  const initialMatrices = controller.views.get('/api/v1/cost-matrices') ?? [];
  const ports: CostMatrixConsolePorts = {
    fieldQuotePilot: controller.fieldQuotePilot === true,
    permissions,
    initialQuery: controller.costMatrixQuery,
    initialPage: {
      items: initialMatrices,
      total: initialMatrices.length,
      page: controller.costMatrixQuery.page,
      pageSize: controller.costMatrixQuery.pageSize,
    },
    itemVersions: itemVersionOptions(
      controller.views.get('/api/v1/manufacturing-items') ?? [],
      pricingViewPorts.textValue,
    ),
    costModelVersions: (controller.views.get('/api/v1/cost-models') ?? [])
      .filter((item) => item.status === 'PUBLISHED' && typeof item.id === 'string')
      .map((item) => ({
        value: String(item.id),
        label: `${pricingViewPorts.textValue(item.code, '成本模型')} · 第 ${pricingViewPorts.textValue(item.version, '1')} 版 · ${pricingViewPorts.textValue(item.currency, 'CNY')}`,
      })),
    approvedSolutions: (controller.views.get('/api/v1/technical-solutions') ?? [])
      .filter((item) => item.status === 'FINAL' && typeof item.id === 'string')
      .map((item) => ({
        value: String(item.id),
        label: `${pricingViewPorts.textValue(item.code, '技术方案')} · 第 ${pricingViewPorts.textValue(item.revision, '1')} 版`,
      })),
    roleGuidance: (rolePermissions) => pricingViewPorts.costMatrixRoleGuidance(rolePermissions),
    fieldCostSources: () => ({
      solutions: controller.views.get('/api/v1/technical-solutions') ?? [],
      models: controller.views.get('/api/v1/cost-models') ?? [],
    }),
    ...(permissions.has('technical-solution:read') && permissions.has('cost-model:read')
      ? {
          refreshFieldCostSources: () =>
            controller.refreshViews(['/api/v1/technical-solutions', '/api/v1/cost-models']),
        }
      : {}),
    textValue: (value, fallback = '') => pricingViewPorts.textValue(value, fallback),
    recordValue: (value) => pricingViewPorts.recordValue(value),
    decimalValue: (value) => pricingViewPorts.decimalValue(value),
    querySummaries: async (update) => {
      const query = { ...controller.costMatrixQuery, ...update };
      return summaries
        ? await summaries(query)
        : { items: [], total: 0, page: query.page, pageSize: query.pageSize };
    },
    loadMatrix: async (id) => {
      const read = controller.api.get;
      if (!read) return null;
      return await read(`/api/v1/cost-matrices/${id}`);
    },
    submit: async (path, payload, method) => {
      await controller.submit(path, payload, method);
      return controller.revisionState;
    },
    navigateToQuotes: async (costDecisionId, project = false) => {
      if (project) await controller.refreshViews(['/api/v1/cost-evaluations']);
      controller.preferredQuoteCostDecisionId = costDecisionId;
      setAppRoute('quotes');
    },
    refresh: async () => {
      const query = { ...controller.costMatrixQuery };
      return summaries
        ? await summaries(query)
        : { items: [], total: 0, page: query.page, pageSize: query.pageSize };
    },
  };
  workspace.append(
    createConsoleHost('costing', 'kt-commercial-cost-matrices', {
      kind: 'cost-matrices',
      ports,
    }),
  );
}

export function appendCtrConsole(
  workspace: HTMLElement,
  controller: SalesViewController,
  permissions: ReadonlySet<string>,
  salesViewPorts: SalesViewPorts,
): void {
  const ports: CtrConsolePorts = {
    permissions,
    initialCtrs: controller.views.get('/api/v1/ctrs') ?? [],
    initialSolutions: controller.views.get('/api/v1/technical-solutions') ?? [],
    opportunities: controller.opportunities,
    textValue: (value, fallback = '') => salesViewPorts.textValue(value, fallback),
    recordValue: (value) => salesViewPorts.recordValue(value),
    displayRequirement: (value) => salesViewPorts.displayRequirement(value),
    submit: async (path, payload, method) => {
      await controller.submit(path, payload, method);
      return (controller as unknown as { revisionState: Record<string, unknown> | null })
        .revisionState;
    },
    uploadAttachment: async (versionId, file) => {
      await controller.uploadCtrAttachment(versionId, file);
    },
    refresh: async () => {
      await controller.load();
      return {
        ctrs: controller.views.get('/api/v1/ctrs') ?? [],
        solutions: controller.views.get('/api/v1/technical-solutions') ?? [],
      };
    },
  };
  workspace.append(
    createConsoleHost('technical-requirements', 'kt-commercial-ctrs', {
      kind: 'technical-requirements',
      ports,
    }),
  );
}

export function appendPolicyConsole(
  workspace: HTMLElement,
  controller: PricingViewController,
  permissions: ReadonlySet<string>,
  pricingViewPorts: PricingViewPorts,
): void {
  const snapshot = () => ({
    policies: controller.views.get('/api/v1/sales-policies') ?? [],
    costs: controller.views.get('/api/v1/cost-evaluations') ?? [],
    evaluations: controller.views.get('/api/v1/sales-policy-evaluations') ?? [],
  });
  const ports: PolicyConsolePorts = {
    permissions,
    initialPolicies: snapshot().policies,
    initialCosts: snapshot().costs,
    initialEvaluations: snapshot().evaluations,
    textValue: (value, fallback = '') => pricingViewPorts.textValue(value, fallback),
    recordValue: (value) => pricingViewPorts.recordValue(value),
    submit: async (path, payload, method) => {
      await controller.submit(path, payload, method);
      return controller.revisionState;
    },
    refresh: async () => {
      await controller.load();
      return snapshot();
    },
  };
  workspace.append(
    createConsoleHost('sales-policies', 'kt-commercial-policies', {
      kind: 'sales-policies',
      ports,
    }),
  );
}

export function appendCreditConsole(context: CreditContractViewContext): void {
  const { workspace } = context;
  const controller = context.controller;
  const creditContractViewPorts = context.ports;
  const permissions = context.permissions;
  const snapshot = () => ({
    limits: controller.views.get('/api/v1/credit-limits') ?? [],
    decisions: controller.views.get('/api/v1/credit-decisions') ?? [],
  });
  const ports: CreditConsolePorts = {
    permissions,
    initialLimits: snapshot().limits,
    initialDecisions: snapshot().decisions,
    // TD-WF-007：已签发报价按最新视图计算，不再是挂载时的快照（别处刚签发的报价这里能选到）。
    get issuedQuotes(): readonly CreditRow[] {
      return (controller.views.get('/api/v1/quotes') ?? []).filter(
        (item) => item.status === 'ISSUED' && typeof item.issuedSnapshotId === 'string',
      );
    },
    // WFC-1（TD-WF-007 同类）：客户清单同样按最新数据计算。商业控制器的 customers 读取时取 CRM 控制器的
    // 当前值（此前是 bootstrap 的一次性数组拷贝），这里再在读取时转交给表单——本会话新建的客户能选到。
    get customers(): CreditConsolePorts['customers'] {
      return controller.customers;
    },
    textValue: (value, fallback = '') => creditContractViewPorts.textValue(value, fallback),
    recordText: (record: unknown, camel: string, snake: string, fallback?: string) =>
      creditContractViewPorts.recordText(
        typeof record === 'object' && record !== null ? (record as Record<string, unknown>) : {},
        camel,
        snake,
        fallback,
      ),
    displayMoney: (currency, value) => creditContractViewPorts.displayMoney(currency, value),
    currencyLabel: (value) => creditContractViewPorts.currencyLabel(value),
    submit: async (path, payload, method) => {
      await controller.submit(path, payload, method);
      return null;
    },
    refresh: async () => {
      await controller.load();
      return snapshot();
    },
  };
  workspace.append(
    createConsoleHost('credit-review', 'kt-commercial-credit', {
      kind: 'credit-review',
      ports,
    }),
  );
}

function employeeChoicesFrom(
  read: () => readonly Employee[],
  include: (employee: Employee) => boolean,
): () => LeadConsolePorts['employeeChoices'] {
  let seen: readonly Employee[] | undefined;
  let choices: LeadConsolePorts['employeeChoices'] = [];
  return () => {
    const employees = read();
    if (employees !== seen) {
      seen = employees;
      choices = employees
        .filter(include)
        .map((item) => ({ value: item.id, label: item.displayName ?? item.id }));
    }
    return choices;
  };
}

export function appendLeadConsole(workspace: HTMLElement, controller: CrmController): void {
  const displayChoices = employeeChoicesFrom(
    () => controller.employees,
    (employee) => employee.active !== false,
  );
  const assignmentChoices = employeeChoicesFrom(
    () => controller.employeeDirectoryRows,
    (employee) => employee.active === true,
  );
  const followUps = controller.followUpPorts('leads');
  const ports: LeadConsolePorts = {
    ...(followUps ? { followUps } : {}),
    permissions: controller.permissions,
    initialLeads: controller.leads,
    activities: controller.leadActivityPorts(),
    poolMode: false,
    get employeeChoices(): LeadConsolePorts['employeeChoices'] {
      return displayChoices();
    },
    get assignmentChoices(): LeadConsolePorts['employeeChoices'] {
      return controller.employeeDirectoryState === 'unavailable' ? [] : assignmentChoices();
    },
    get employeeDirectoryState() {
      return controller.employeeDirectoryState;
    },
    get employeeNextCursor() {
      return controller.employeeNextCursor;
    },
    get employeeRetryCursor() {
      return controller.employeeDirectoryErrorPage;
    },
    retryEmployeeDirectory: async (cursor) => {
      await controller.loadEmployeeDirectory(cursor);
    },
    textValue: (value, fallback = '') =>
      typeof value === 'string' || typeof value === 'number' ? String(value) : fallback,
    submit: async (_path, payload, method) => {
      // 线索写路径委托 CrmController（POST 创建/PUT state 经既有 api 面）。
      if (method === 'PUT') {
        const state = payload as { action?: string; lead?: Lead };
        const lead = state.lead;
        if (state.action === 'claim' && lead) await controller.claim(lead);
        else if (lead)
          await controller.mutateLead(
            lead,
            actionKind(state.action),
            firstArg(state),
            reasonArg(state),
          );
        return null;
      }
      await controller.createLead(payload as Parameters<typeof controller.createLead>[0]);
      return null;
    },
    refresh: async () => {
      await controller.load();
      return controller.leads;
    },
    searchConversionCustomers: (leadId, query) =>
      controller.listLeadConversionCustomers(leadId, query),
    convertLead: (lead, input, key) => controller.convertLead(lead as Lead, input, key),
    websiteLeadInquiry: (leadId) => controller.websiteLeadInquiry(leadId),
  };
  workspace.append(createConsoleHost('leads', 'kt-commercial-leads', { kind: 'leads', ports }));
}

function actionKind(action?: string): 'lifecycle' | 'assignment' | 'release' {
  if (action === 'release') return 'release';
  if (action === 'assign' || action === 'reassign') return 'assignment';
  return 'lifecycle';
}
function firstArg(state: Record<string, unknown>): string {
  return typeof state.status === 'string'
    ? state.status
    : typeof state.assigneeId === 'string'
      ? state.assigneeId
      : '';
}
function reasonArg(state: Record<string, unknown>): string {
  return typeof state.reason === 'string' ? state.reason : '';
}

export function appendCustomerConsole(content: HTMLElement, controller: CrmController): void {
  const followUps = controller.followUpPorts('customers');
  const ports: CustomerConsolePorts = {
    ...(followUps ? { followUps } : {}),
    ownership: {
      choices: () =>
        controller.employees
          .filter((item) => item.active !== false)
          .map((item) => ({ value: item.id, label: item.displayName ?? item.id })),
      assign: (customer, assignee, reason) => controller.assignCustomer(customer, assignee, reason),
    },
    ...(controller.quoteLauncher ? { startQuote: controller.quoteLauncher.open } : {}),
    permissions: controller.permissions,
    initialCustomers: controller.customers,
    initialNextCursor: controller.customerNextCursor,
    initialSummary: controller.customerSummary,
    opportunities: [],
    // TD-CRM-006：信用概要经既有信用端点直连；仅 credit:read 才注入端口（无权限不请求、不显示）。
    ...creditPortFor(controller.permissions, controller),
    textValue: (value, fallback = '') =>
      typeof value === 'string' || typeof value === 'number' ? String(value) : fallback,
    submit: async (_path, payload, method) => {
      // 客户创建走 legacy POST（controller.createCustomer）；PUT 更新为桥轨 API 端点，
      // legacy web 无既有编辑表单——控制台亦不提供（method 非 POST 时拒绝以防误调）。
      if (method !== undefined && method !== 'POST')
        throw new Error('Customer updates are not available in this console');
      await controller.createCustomer(payload as Parameters<typeof controller.createCustomer>[0]);
      return null;
    },
    load360: async (customerId) => {
      await controller.selectCustomer(customerId);
      return controller.selected;
    },
    createActivity: async (customerId, payload) => {
      // 活动创建走 controller.createActivity（additive：customer-activity:create 门 +
      // 360 刷新），POST /api/v1/customers/:id/activities 生产由 Fastify 桥轨认领。
      await controller.createActivity(
        customerId,
        payload as Parameters<typeof controller.createActivity>[1],
      );
      return null;
    },
    createContact: async (customerId, payload) => {
      await controller.createContact(
        customerId,
        payload as {
          name: string;
          title: string | null;
          email: string | null;
          phone: string | null;
          primary: boolean;
        },
      );
      return null;
    },
    refresh: async () => {
      await controller.load();
      return controller.customers;
    },
    loadPage: (query, cursor, status) => controller.listCustomerPage(query, cursor, status),
  };
  content.append(
    createConsoleHost('customers', 'kt-commercial-customers', {
      kind: 'customers',
      ports,
    }),
  );
}
