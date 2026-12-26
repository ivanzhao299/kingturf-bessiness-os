import type { QuoteLauncher } from '../commercial/quote-draft';
import type {
  CrmPermission,
  CrmApi,
  Customer,
  Lead,
  Employee,
  Customer360,
  CustomerInput,
  LeadInput,
  LeadWebsiteInquiry,
  FollowUpPorts,
  FollowUpRoot,
} from './types';
import { creditSummaryFromLedgers, type CustomerCreditSummary } from './crm-ux';
import { RequestError } from '../http';

const isForbidden = (error: unknown): boolean =>
  error instanceof RequestError && error.status === 403;

export function visibleCrmSections(permissions: ReadonlySet<CrmPermission>) {
  const customerRead = permissions.has('customer:read');
  return {
    customers: customerRead,
    customer360: customerRead && permissions.has('customer-360:read'),
    customerCreate: permissions.has('customer:create'),
    leads:
      permissions.has('lead:read') ||
      permissions.has('lead-pool:read') ||
      permissions.has('lead:create') ||
      permissions.has('lead:convert'),
    leadClaim: permissions.has('lead-pool:read') && permissions.has('lead-pool:claim'),
  } as const;
}

// CRM-UX：线索控制台经宿主端口（initialLeads/refresh）只能取得 controller.leads；
// 公海/私海分栏需要公海行，故 leads 收敛为「公海 ∪ 已分配」按 id 去重的可见视图
//（与 visibleLeads 同序：公海在前）。pool 仍单独保留给 vanilla 视图。
const mergeLeads = (pool: readonly Lead[], leads: readonly Lead[]): readonly Lead[] =>
  [...pool, ...leads].filter(
    (lead, index, all) => all.findIndex((candidate) => candidate.id === lead.id) === index,
  );

export class CrmController {
  public employees: readonly Employee[] = [];
  public employeeDirectoryRows: readonly Employee[] = [];
  public employeeDirectoryState: 'unavailable' | 'idle' | 'loading' | 'ready' | 'error' =
    'unavailable';
  public employeeNextCursor: string | null = null;
  public employeeDirectoryErrorPage: string | null = null;
  private employeeDirectorySequence = 0;
  public customers: readonly Customer[] = [];
  public customerNextCursor: string | null = null;
  public customerTotal = 0;
  public customerSummary = { total: 0, active: 0, newThisMonth: 0 };
  public pool: readonly Lead[] = [];
  public leads: readonly Lead[] = [];
  public selected: Customer360 | null = null;
  private customerSelectionSequence = 0;
  public error: string | null = null;
  public customerQuery = '';
  public customerStatus = 'ALL';
  public leadQuery = '';
  public customerPage = 1;
  public leadPage = 1;
  public readonly pageSize = 10;
  public constructor(
    public readonly permissions: ReadonlySet<CrmPermission>,
    private readonly api: CrmApi,
    public readonly quoteLauncher?: QuoteLauncher,
  ) {
    this.hasCreditReads =
      api.listCreditLimits !== undefined && api.listCreditDecisions !== undefined;
    if (permissions.has('employee:read') && api.listEmployeesPage)
      this.employeeDirectoryState = 'idle';
  }
  /** TD-CRM-006：HTTP 客户端是否带信用读取方法（旧测试替身不带——宿主据此不注入信用端口）。 */
  public readonly hasCreditReads: boolean;
  public async load(): Promise<void> {
    const sections = visibleCrmSections(this.permissions);
    const [customerResult, leadResult, employeesResult] = await Promise.allSettled([
      sections.customers
        ? this.api.listCustomerPage
          ? this.api.listCustomerPage('', undefined, undefined, 100).then((page) => {
              this.customerNextCursor = page.nextCursor;
              this.customerTotal = page.summary.total;
              this.customerSummary = page.summary;
              return page.items;
            })
          : this.api.listCustomers().then((items) => {
              this.customerNextCursor = null;
              this.customerTotal = items.length;
              return items;
            })
        : Promise.resolve([]),
      this.loadLeads(),
      this.permissions.has('employee:read') ? this.api.listEmployees() : Promise.resolve([]),
    ]);
    if (customerResult.status === 'fulfilled') this.customers = customerResult.value;
    if (leadResult.status === 'fulfilled') this.leads = leadResult.value;
    if (employeesResult.status === 'fulfilled')
      this.employees = employeesResult.value.filter((employee) => employee.active !== false);
    const failure = [customerResult, leadResult].find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }
  public async loadEmployeeDirectory(cursor?: string): Promise<void> {
    if (!this.permissions.has('employee:read') || !this.api.listEmployeesPage) {
      this.employeeDirectoryState = 'unavailable';
      return;
    }
    const sequence = ++this.employeeDirectorySequence;
    const requestedCursor = cursor ?? '';
    this.employeeDirectoryErrorPage = null;
    this.employeeDirectoryState = 'loading';
    try {
      const page = await this.api.listEmployeesPage(cursor);
      if (sequence !== this.employeeDirectorySequence) return;
      this.employeeDirectoryRows = cursor
        ? [...this.employeeDirectoryRows, ...page.items]
        : page.items;
      this.employeeNextCursor = page.nextCursor;
      this.employeeDirectoryState = 'ready';
    } catch (error) {
      if (sequence === this.employeeDirectorySequence) {
        this.employeeDirectoryErrorPage = requestedCursor;
        this.employeeDirectoryState = isForbidden(error) ? 'unavailable' : 'error';
      }
      throw error;
    }
  }
  // 线索读面单一入口：按权限各读一次，写入 pool 并返回去重后的可见线索全集。
  private async loadLeads(): Promise<readonly Lead[]> {
    const [pool, leads] = await Promise.all([
      this.permissions.has('lead-pool:read') ? this.api.listPool() : Promise.resolve([]),
      this.permissions.has('lead:read') ? this.api.listLeads() : Promise.resolve([]),
    ]);
    this.pool = pool;
    return mergeLeads(pool, leads);
  }
  public visibleCustomers(): readonly Customer[] {
    const query = this.customerQuery.trim().toLocaleLowerCase('zh-CN');
    return this.customers.filter(
      (customer) =>
        (this.customerStatus === 'ALL' || customer.status === this.customerStatus) &&
        (query.length === 0 ||
          [customer.name, customer.customerNumber, customer.ownerId].some((item) =>
            item?.toLocaleLowerCase('zh-CN').includes(query),
          )),
    );
  }
  public visibleLeads(): readonly Lead[] {
    const query = this.leadQuery.trim().toLocaleLowerCase('zh-CN');
    return [...this.pool, ...this.leads]
      .filter(
        (lead, index, all) => all.findIndex((candidate) => candidate.id === lead.id) === index,
      )
      .filter(
        (lead) =>
          query.length === 0 ||
          [lead.title, lead.source, lead.status].some((item) =>
            item?.toLocaleLowerCase('zh-CN').includes(query),
          ),
      );
  }
  public customerPageItems(): readonly Customer[] {
    const start = (this.customerPage - 1) * this.pageSize;
    return this.visibleCustomers().slice(start, start + this.pageSize);
  }
  public leadPageItems(): readonly Lead[] {
    const start = (this.leadPage - 1) * this.pageSize;
    return this.visibleLeads().slice(start, start + this.pageSize);
  }
  // 控制台自行处理抽屉的请求次序。只返回本次授权读取的结果，不回退到共享选中项。
  public async readCustomer360(id: string): Promise<Customer360 | null> {
    if (!visibleCrmSections(this.permissions).customer360) return null;
    return this.api.customer360(id);
  }
  public async selectCustomer(id: string): Promise<void> {
    if (!visibleCrmSections(this.permissions).customer360) return;
    const sequence = ++this.customerSelectionSequence;
    try {
      const selected = await this.api.customer360(id);
      if (sequence === this.customerSelectionSequence) {
        this.selected = selected;
        this.error = null;
      }
    } catch (failure) {
      if (sequence === this.customerSelectionSequence) throw failure;
    }
  }
  public async listCustomerPage(query: string, cursor?: string, status?: string, limit = 50) {
    if (!this.api.listCustomerPage)
      return {
        items: await this.api.listCustomers(),
        nextCursor: null,
        summary: { total: this.customers.length, active: 0, newThisMonth: 0 },
      };
    return this.api.listCustomerPage(query, cursor, status, limit);
  }
  public async createCustomer(input: CustomerInput): Promise<void> {
    if (!this.permissions.has('customer:create')) return;
    await this.api.createCustomer(input);
    if (this.api.listCustomerPage) {
      const page = await this.api.listCustomerPage('', undefined, undefined, 100);
      this.customers = page.items;
      this.customerNextCursor = page.nextCursor;
      this.customerSummary = page.summary;
      this.customerTotal = page.summary.total;
    } else {
      this.customers = await this.api.listCustomers();
      this.customerNextCursor = null;
      this.customerTotal = this.customers.length;
    }
  }
  public async createContact(
    customerId: string,
    input: {
      name: string;
      title: string | null;
      email: string | null;
      phone: string | null;
      primary: boolean;
    },
  ): Promise<void> {
    if (!this.permissions.has('customer:update')) return;
    await this.api.createContact(customerId, input);
    if (this.permissions.has('customer-360:read')) await this.selectCustomer(customerId);
  }
  public async createActivity(
    customerId: string,
    input: {
      leadId: string | null;
      type: string;
      occurredAt: string;
      summary: string;
      details: Record<string, unknown>;
    },
  ): Promise<void> {
    if (!this.permissions.has('customer-activity:create')) return;
    await this.api.createActivity(customerId, input);
    if (this.permissions.has('customer-360:read')) await this.selectCustomer(customerId);
  }
  // TD-CRM-006：客户 360 信用概要——读既有信用端点（/api/v1/credit-limits、/credit-decisions，
  // 同一 HTTP 封装）。调用方（宿主）先判 credit:read 再注入端口，这里不做权限判断。
  public async creditSummary(customerId: string): Promise<CustomerCreditSummary | null> {
    const limits = await this.api.listCreditLimits?.();
    const decisions = await this.api.listCreditDecisions?.();
    return creditSummaryFromLedgers(customerId, limits ?? [], decisions ?? [], Date.now());
  }
  public followUpPorts(root: FollowUpRoot): FollowUpPorts | undefined {
    const lead = root === 'leads';
    if (!this.permissions.has(lead ? 'lead:read' : 'customer:read')) return undefined;
    const canSeeAll = this.permissions.has(lead ? 'lead:reassign' : 'customer-ownership:reassign');
    if (!canSeeAll && !this.permissions.has('customer-activity:read')) return undefined;
    const ports = this.api.followUps?.(root);
    if (!ports) return undefined;
    return {
      list: ports.list,
      get: ports.get,
      ...(ports.write && this.permissions.has('customer-activity:create')
        ? { write: ports.write }
        : {}),
      canSeeAll,
      ownerLabel: (id) => this.employees.find((employee) => employee.id === id)?.displayName,
    };
  }
  public async assignCustomer(
    customer: Customer,
    assigneeId: string,
    reason: string,
  ): Promise<void> {
    await this.api.assignCustomer(customer, assigneeId, reason);
  }
  public leadActivityPorts(): Pick<CrmApi, 'listLeadActivities' | 'createLeadActivity'> {
    const { listLeadActivities, createLeadActivity } = this.api;
    return {
      ...(listLeadActivities &&
      this.permissions.has('lead:read') &&
      this.permissions.has('customer-activity:read')
        ? { listLeadActivities }
        : {}),
      ...(createLeadActivity &&
      this.permissions.has('lead:read') &&
      this.permissions.has('customer-activity:create')
        ? { createLeadActivity }
        : {}),
    };
  }
  public async createLead(input: LeadInput): Promise<void> {
    if (!this.permissions.has('lead:create')) return;
    await this.api.createLead(input);
    this.leads = await this.loadLeads();
  }
  public async listLeadConversionCustomers(
    leadId: string,
    query: string,
  ): Promise<readonly Readonly<{ id: string; customerNumber: string; name: string }>[]> {
    if (!this.api.listLeadConversionCustomers) return [];
    return this.api.listLeadConversionCustomers(leadId, query);
  }
  public async convertLead(
    lead: Lead,
    input: Parameters<NonNullable<CrmApi['convertLead']>>[1],
    idempotencyKey: string,
  ): Promise<Awaited<ReturnType<NonNullable<CrmApi['convertLead']>>>> {
    if (!this.api.convertLead) throw new Error('线索转化暂不可用');
    const result = await this.api.convertLead(lead, input, idempotencyKey);
    this.leads = await this.loadLeads();
    return result;
  }
  public async websiteLeadInquiry(leadId: string): Promise<LeadWebsiteInquiry | null> {
    if (!this.api.websiteLeadInquiry) return null;
    return this.api.websiteLeadInquiry(leadId);
  }

  public async claim(lead: Lead): Promise<void> {
    if (!visibleCrmSections(this.permissions).leadClaim) return;
    await this.api.claimLead(lead);
    this.leads = await this.loadLeads();
  }
  public async mutateLead(
    lead: Lead,
    action: 'lifecycle' | 'assignment' | 'release',
    first: string,
    reason: string,
  ): Promise<void> {
    if (!Number.isInteger(lead.version)) return;
    if (action === 'lifecycle' && this.permissions.has('lead:lifecycle'))
      await this.api.transitionLead(lead, first, reason);
    else if (
      action === 'assignment' &&
      lead.ownerId !== undefined &&
      this.permissions.has(lead.ownerId === null ? 'lead:assign' : 'lead:reassign')
    )
      await this.api.assignLead(lead, first, reason);
    else if (action === 'release' && this.permissions.has('lead-pool:release'))
      await this.api.releaseLead(lead, reason);
    else return;
    this.leads = await this.loadLeads();
  }
  public async mutateSelected(
    action: 'contact' | 'activity' | 'lifecycle' | 'ownership',
    first: string,
    second = '',
  ): Promise<void> {
    if (!this.selected) return;
    const customer = this.selected.customer;
    if ((action === 'lifecycle' || action === 'ownership') && !Number.isInteger(customer.version))
      return;
    if (action === 'ownership' && customer.ownerId === undefined) return;
    if (action === 'contact' && this.permissions.has('customer:update'))
      await this.api.addContact(customer.id, first, second);
    else if (action === 'activity' && this.permissions.has('customer-activity:create'))
      await this.api.addActivity(customer.id, first);
    else if (action === 'lifecycle' && this.permissions.has('customer:lifecycle'))
      await this.api.transitionCustomer(customer, first, second);
    else if (
      action === 'ownership' &&
      this.permissions.has(
        customer.ownerId === null ? 'customer-ownership:assign' : 'customer-ownership:reassign',
      )
    )
      await this.api.assignCustomer(customer, first, second);
    else return;
    this.selected = await this.api.customer360(customer.id);
    this.customers = await this.api.listCustomers();
  }
}
