import { signal, type Signal } from '@preact/signals';
import {
  DataTable,
  DetailDrawer,
  FormSection,
  PageHeader,
  StatusBadge,
  type DataTableColumn,
  type FormSectionField,
} from '@kingturf/ui';
import type { CustomerConsolePorts, CustomerRow } from './customer-ports';
import { Customer360Detail, type Customer360State } from './customer-console-360';
import { FollowUpEditor, FollowUpQueue } from './crm-follow-up-panel';
import { CustomerOwnershipPanel } from './customer-ownership-panel';
import { CustomerQuoteAction } from './quick-quote-actions';
import {
  customerStatsOf,
  customerStatusLabel,
  customerStatusTone,
  recordOf,
  type CustomerCreditSummary,
  type CustomerStats,
} from '../../crm/crm-ux';
import { failureMessage } from '../../shared/api-error-message';
import { FocusAnchor } from './focus-anchor';
import { ConsoleNotice } from './console-notice';
import { CustomerStatsBar } from './customer-console-summary';

// U3-CRM-2（ADR-0014 分域重写）：客户控制台——原 vanilla customer-records 能力面
// 等价迁移（新建/客户 360 详情/联系人/活动时间线/商机关联/归属历史）。
// CRM-UX：列表顶部统计卡 + 360 抽屉增强（时间线/联系人卡/商机漏斗/信用概要），
// 详见 customer-console-360.tsx；写路径、载荷与权限门不变。
type CustomerFormKind = 'create' | null;
type CustomerStatusFilter = 'ALL' | 'PROSPECT' | 'ACTIVE' | 'INACTIVE';
const STATUS_FILTERS: readonly CustomerStatusFilter[] = ['ALL', 'PROSPECT', 'ACTIVE', 'INACTIVE'];

type CustomerBundle = Readonly<{
  customers: Signal<readonly CustomerRow[]>;
  statusFilter: Signal<CustomerStatusFilter>;
  search: Signal<string>;
  loadError: Signal<string>;
  submitError: Signal<string>;
  // TD-WF-014①：最近一次写操作的成功提示。
  notice: Signal<string>;
  loading: Signal<boolean>;
  selected: Signal<CustomerRow | null>;
  view360: Signal<Readonly<Record<string, unknown>> | null>;
  activeForm: Signal<CustomerFormKind>;
  contactForm: Signal<boolean>;
  activityForm: Signal<boolean>;
  activityTypeFilter: Signal<string>;
  contactsVisible: Signal<boolean>;
  highlight: Signal<string>;
  credit: Signal<CustomerCreditSummary | null | undefined>;
  /** TD-CRM-006：信用概要加载失败的原因（空串 = 无失败）；只显示在信用概要卡内。 */
  creditError: Signal<string>;
  shownCount: Signal<number>;
  nextCursor: Signal<string | null>;
  serverSummary: Signal<Readonly<{ total: number; active: number; newThisMonth: number }> | null>;
  followUpRevision: Signal<number>;
}>;

export type CustomerPageState = Customer360State &
  Readonly<{
    customers: readonly CustomerRow[];
    stats: CustomerStats;
    /** 高价值客户口径（宿主注入；未注入时不渲染该卡）。 */
    highValue: Readonly<{ label: string; hint: string; count: number }> | null;
    shownCount: number;
    nextCursor: string | null;
    canLoadMore: boolean;
    statusFilter: CustomerStatusFilter;
    search: string;
    loadError: string;
    submitError: string;
    // TD-WF-014①：最近一次写操作的成功提示。
    notice: string;
    loading: boolean;
    selected: CustomerRow | null;
    view360: Readonly<Record<string, unknown>> | null;
    activeForm: CustomerFormKind;
    permissions: ReadonlySet<string>;
    ports: CustomerConsolePorts;
    open: (row: CustomerRow | null) => void;
    openForm: (kind: CustomerFormKind) => void;
    contactForm: boolean;
    openContactForm: () => void;
    closeContactForm: () => void;
    runAddContact: (values: Readonly<Record<string, string>>) => Promise<void>;
    activityForm: boolean;
    openActivityForm: () => void;
    closeActivityForm: () => void;
    runAddActivity: (values: Readonly<Record<string, string>>) => Promise<void>;
    closeForm: () => void;
    setStatusFilter: (next: CustomerStatusFilter) => void;
    setSearch: (next: string) => void;
    runRefresh: () => Promise<void>;
    followUpRevision: number;
    refreshFollowUps: () => void;
    runCreate: (values: Readonly<Record<string, string>>) => Promise<void>;
    showMore: () => Promise<void>;
  }>;

const columns = (state: CustomerPageState): readonly DataTableColumn<CustomerRow>[] => [
  {
    key: 'customerNumber',
    header: '客户编号',
    field: (row) => state.ports.textValue(row.customerNumber, '—'),
  },
  {
    key: 'name',
    header: '客户名称',
    field: (row) => state.ports.textValue(row.name, '客户'),
    render: (row) => <span>{state.ports.textValue(row.name, '客户')}</span>,
  },
  {
    key: 'status',
    header: '状态',
    field: (row) => state.ports.textValue(row.status, 'PROSPECT'),
    render: (row) => {
      const status = state.ports.textValue(row.status, 'PROSPECT');
      return (
        <StatusBadge tone={customerStatusTone(status)}>{customerStatusLabel(status)}</StatusBadge>
      );
    },
  },
  {
    key: 'owner',
    header: '负责人',
    field: (row) => state.ports.textValue(row.ownerId, '—'),
    render: (row) => state.ports.textValue(row.ownerId, '未分配').slice(0, 8),
  },
  {
    key: 'actions',
    header: '操作',
    field: () => '查看',
    render: (row) => (
      <button
        type="button"
        class="secondary compact"
        data-testid="kt-customer-open"
        onClick={() => {
          state.open(row);
        }}
      >
        查看
      </button>
    ),
  },
];

const filteredCustomers = (state: CustomerPageState): readonly CustomerRow[] =>
  state.ports.loadPage !== undefined
    ? state.customers
    : state.customers.filter((row) => {
        if (state.statusFilter !== 'ALL' && row.status !== state.statusFilter) return false;
        if (state.search === '') return true;
        const haystack =
          `${state.ports.textValue(row.name, '')}${state.ports.textValue(row.customerNumber, '')}`.toLowerCase();
        return haystack.includes(state.search.toLowerCase());
      });

const CustomerDrawer = ({ state }: Readonly<{ state: CustomerPageState }>) => {
  const customer = state.selected;
  if (!customer) return null;
  const { ports, permissions } = state;
  const status = ports.textValue(customer.status, 'PROSPECT');
  const shownCustomer = recordOf(state.view360?.customer);
  const ownerId = shownCustomer.ownerId;
  const subjectId = customer.id;
  const canAssign = permissions.has(
    ownerId === null ? 'customer-ownership:assign' : 'customer-ownership:reassign',
  );
  return (
    <DetailDrawer
      title={`客户详情 · ${ports.textValue(customer.name, '客户')}`}
      onClose={() => {
        state.open(null);
      }}
      // TD-WF-014①：写成功的提示放在抽屉底部，不随抽屉体滚走。
      footer={state.notice === '' ? undefined : <ConsoleNotice message={state.notice} />}
    >
      {/* 操作区置顶：打开抽屉即可记录联系人/活动，无需滚过 360 内容。 */}
      <div class="console-actions" data-testid="kt-customer-actions">
        <StatusBadge tone={customerStatusTone(status)}>{customerStatusLabel(status)}</StatusBadge>
        <span class="console-label">编号</span>
        {ports.textValue(customer.customerNumber, '—')}
        {permissions.has('customer:update') && !state.contactForm ? (
          <button
            type="button"
            class="text-button"
            data-testid="kt-customer-add-contact"
            onClick={() => {
              state.openContactForm();
            }}
          >
            添加联系人
          </button>
        ) : null}
        {permissions.has('customer-activity:create') && !state.activityForm ? (
          <button
            type="button"
            class="text-button"
            data-testid="kt-customer-add-activity"
            onClick={() => {
              state.openActivityForm();
            }}
          >
            添加活动
          </button>
        ) : null}
      </div>
      {typeof subjectId === 'string' &&
      state.view360 &&
      !state.contactForm &&
      !state.activityForm ? (
        <>
          {ports.ownership &&
          canAssign &&
          (typeof ownerId === 'string' || ownerId === null) &&
          typeof shownCustomer.version === 'number' ? (
            <CustomerOwnershipPanel
              key={subjectId}
              customer={{ id: subjectId, ownerId, version: shownCustomer.version }}
              ownership={ports.ownership}
              onChanged={state.refreshFollowUps}
            />
          ) : null}
          {ports.followUps ? (
            <FollowUpEditor
              key={`${subjectId}:${String(ownerId)}`}
              subjectId={subjectId}
              hasOwner={typeof ownerId === 'string'}
              ports={ports.followUps}
              onChanged={state.refreshFollowUps}
            />
          ) : null}
        </>
      ) : null}
      {ports.startQuote && state.view360 && !state.contactForm && !state.activityForm ? (
        <CustomerQuoteAction
          key={ports.textValue(customer.id)}
          customer={customer}
          view={state.view360}
          start={ports.startQuote}
          close={() => {
            state.open(null);
          }}
        />
      ) : null}
      {/* TD-WF-005 / TD-WF-012：行内表单开着时，提交失败显示在该表单自己的提示区（FormSection 的
          error，紧挨提交按钮）；这里的错误位只留给不经表单的动作。 */}
      {!state.contactForm && !state.activityForm && state.submitError !== '' ? (
        <p class="console-error" role="alert" data-testid="kt-customer-submit-error">
          {state.submitError}
        </p>
      ) : null}
      {state.contactForm ? (
        <FormSection
          title="添加联系人"
          description="联系方式至少提供邮箱或电话之一；归一化后写入客户档案。"
          fields={[
            { name: 'name', label: '姓名', required: true },
            { name: 'title', label: '职务' },
            { name: 'email', label: '邮箱' },
            { name: 'phone', label: '电话' },
            {
              name: 'primary',
              label: '设为主联系人',
              type: 'select',
              required: true,
              options: [
                { value: 'false', label: '否' },
                { value: 'true', label: '是' },
              ],
            } satisfies FormSectionField,
          ]}
          submitLabel="保存联系人"
          error={state.submitError}
          // 把 Promise 交还给 FormSection：提交期间它据此置灰按钮并拦下重复提交（TD-WF-004）。
          onSubmit={(values) => state.runAddContact(values)}
        />
      ) : null}
      {state.activityForm ? (
        <FormSection
          title="添加活动"
          description="活动记录写入客户时间线；发生时间默认为当前时间。"
          fields={
            [
              {
                name: 'activityType',
                label: '活动类型',
                type: 'select',
                required: true,
                options: [
                  { value: '拜访', label: '拜访' },
                  { value: '电话', label: '电话' },
                  { value: '邮件', label: '邮件' },
                  { value: '展会', label: '展会' },
                ],
              } satisfies FormSectionField,
              { name: 'summary', label: '活动摘要', required: true },
              { name: 'occurredAt', label: '发生时间（留空为当前时间）', type: 'date' },
            ] satisfies readonly FormSectionField[]
          }
          submitLabel="保存活动"
          error={state.submitError}
          // 同上：把 Promise 交还给 FormSection。
          onSubmit={(values) => state.runAddActivity(values)}
        />
      ) : null}
      {state.view360 ? (
        <Customer360Detail {...state} />
      ) : (
        <p class="console-hint">客户 360 加载中…</p>
      )}
      {/* TD-WF-014④：添加联系人 / 活动的行内表单开合后，把键盘焦点带回抽屉。 */}
      <FocusAnchor token={`${String(state.contactForm)}|${String(state.activityForm)}`} />
    </DetailDrawer>
  );
};

const CreateDrawer = ({ state }: Readonly<{ state: CustomerPageState }>) => (
  <DetailDrawer title="新建客户" onClose={state.closeForm}>
    <FormSection
      title="新建客户"
      description="客户档案创建后即可关联线索、商机与合同。"
      fields={
        [
          { name: 'name', label: '客户名称', required: true, placeholder: '例如：国际学校' },
          { name: 'customerNumber', label: '客户编号', required: true, placeholder: 'C-2026-001' },
          { name: 'tags', label: '标签（逗号分隔）' },
        ] satisfies readonly FormSectionField[]
      }
      submitLabel="创建客户"
      error={state.submitError}
      onSubmit={(values) => state.runCreate(values)}
    />
  </DetailDrawer>
);

const CustomerView = (state: CustomerPageState) => {
  const visible = filteredCustomers(state);
  const shown = state.ports.loadPage ? visible : visible.slice(0, state.shownCount);
  const mayCreate = state.permissions.has('customer:create');
  const filtered = state.statusFilter !== 'ALL' || state.search !== '';
  return (
    <div class="commercial-console-page crm-ux" data-testid="kt-customer-page">
      <PageHeader
        title="客户管理"
        description="客户档案、联系人、活动与商机全链路"
        actions={
          <>
            <button
              type="button"
              class="secondary"
              data-testid="kt-customer-refresh"
              onClick={() => {
                void state.runRefresh();
              }}
            >
              刷新
            </button>
            {mayCreate ? (
              <button
                type="button"
                class="primary"
                data-testid="kt-customer-create"
                onClick={() => {
                  state.openForm('create');
                }}
              >
                ＋ 新建客户
              </button>
            ) : null}
          </>
        }
      />
      {/* TD-WF-014①：详情抽屉没开着时，写成功的提示显示在页头下方。 */}
      {state.selected ? null : <ConsoleNotice message={state.notice} />}
      <CustomerStatsBar state={state} />
      {state.ports.followUps ? (
        <FollowUpQueue ports={state.ports.followUps} revision={state.followUpRevision} />
      ) : null}
      <div class="crm-toolbar commercial-console-filters">
        {STATUS_FILTERS.map((option) => (
          <button
            key={option}
            type="button"
            class="secondary compact crm-filter"
            aria-pressed={state.statusFilter === option}
            data-testid={`kt-customer-filter-${option.toLowerCase()}`}
            onClick={() => {
              state.setStatusFilter(option);
            }}
          >
            {option === 'ALL' ? '全部' : customerStatusLabel(option)}
          </button>
        ))}
        <input
          type="search"
          maxLength={200}
          placeholder="按名称或编号检索"
          data-testid="kt-customer-search"
          value={state.search}
          onInput={(event) => {
            state.setSearch((event.target as { value?: string }).value ?? '');
          }}
        />
      </div>
      {state.loadError !== '' ? (
        <p class="console-error" role="alert">
          {state.loadError}
        </p>
      ) : null}
      <DataTable
        columns={columns(state)}
        rows={shown}
        rowId={(row) => state.ports.textValue(row.id ?? row.customerNumber, 'row')}
        caption="客户主列表（状态、负责人）"
        loading={state.loading}
        pagination={{
          loadedCount: shown.length,
          hasMore: state.canLoadMore,
          loading: state.loading,
          onLoadMore: () => void state.showMore(),
        }}
        {...(state.loadError === '' ? {} : { error: state.loadError })}
        emptyTitle={filtered ? '没有匹配的客户' : '暂无客户'}
        emptyDescription={filtered ? '换个关键词或状态筛选试试' : '新建客户后会出现在这里'}
      />
      {state.selected ? <CustomerDrawer state={state} /> : null}
      {state.activeForm === 'create' ? <CreateDrawer state={state} /> : null}
    </div>
  );
};

// TD-CRM-006：信用概要加载（宿主未注入端口时不请求）。失败不吞——原因显示在信用概要卡内并提供
// 重试，不写入抽屉的提交错误位，不影响 360 其它分区。
function loadCredit(bundle: CustomerBundle, ports: CustomerConsolePorts, row: CustomerRow): void {
  if (ports.loadCredit === undefined) return;
  bundle.creditError.value = '';
  const id = ports.textValue(row.id ?? row.customerNumber, '');
  ports
    .loadCredit(id)
    .then((summary) => {
      if (bundle.selected.value === row) bundle.credit.value = summary;
    })
    .catch((error: unknown) => {
      if (bundle.selected.value !== row) return;
      bundle.credit.value = undefined;
      bundle.creditError.value = failureMessage(error, '信用概要加载失败');
    });
}

// G2 压平：360 详情加载（选中行变化即异步拉取；失败经提交错误面呈现）。
function loadDetail(bundle: CustomerBundle, ports: CustomerConsolePorts, row: CustomerRow): void {
  const id = ports.textValue(row.id ?? row.customerNumber, '');
  bundle.credit.value = undefined;
  bundle.creditError.value = '';
  ports
    .load360(id)
    .then((view) => {
      if (bundle.selected.value !== row) return;
      bundle.view360.value = view;
      // 360 响应未内嵌信用分区且宿主提供数据通道时，另行加载信用概要。
      if (view === null || Object.keys(recordOf(view.credit)).length > 0) return;
      loadCredit(bundle, ports, row);
    })
    .catch((error: unknown) => {
      fail(error, bundle, '客户 360 加载失败');
    });
}

const fail = (
  error: unknown,
  bundle: Pick<CustomerBundle, 'selected' | 'activeForm' | 'submitError' | 'loadError'>,
  fallback: string,
): void => {
  const message = failureMessage(error, fallback);
  if (bundle.selected.value !== null || bundle.activeForm.value !== null)
    bundle.submitError.value = message;
  else bundle.loadError.value = message;
};

/** 提交成功后重取 360：抽屉仍是同一客户才落位，随后收起对应表单。 */
const reload360 = async (
  bundle: CustomerBundle,
  ports: CustomerConsolePorts,
  form: 'contactForm' | 'activityForm',
): Promise<void> => {
  const customer = bundle.selected.value;
  if (!customer) return;
  const fresh = await ports.load360(ports.textValue(customer.id, ''));
  if (fresh !== null && bundle.selected.value === customer) bundle.view360.value = fresh;
  bundle[form].value = false;
  bundle.submitError.value = '';
};

// 表单未填的可选字段初值是空串而非 undefined：空串必须归一为 null，否则服务端会对 ''
// 做联系方式格式校验并拒绝（"Contact phone is malformed"）。
const blankToNull = (value: string | undefined): string | null =>
  value === undefined || value === '' ? null : value;

const addActivity = async (
  bundle: CustomerBundle,
  ports: CustomerConsolePorts,
  values: Readonly<Record<string, string>>,
): Promise<void> => {
  const customer = bundle.selected.value;
  if (!customer) return;
  bundle.loading.value = true;
  bundle.submitError.value = '';
  try {
    await ports.createActivity(ports.textValue(customer.id, ''), {
      leadId: null,
      type: values.activityType ?? '拜访',
      occurredAt: values.occurredAt
        ? new Date(`${values.occurredAt}T00:00:00`).toISOString()
        : new Date().toISOString(),
      summary: values.summary ?? '',
      details: {},
    });
    await reload360(bundle, ports, 'activityForm');
    bundle.notice.value = '已保存活动';
  } catch (error: unknown) {
    fail(error, bundle, '活动创建失败');
  } finally {
    bundle.loading.value = false;
  }
};

const addContact = async (
  bundle: CustomerBundle,
  ports: CustomerConsolePorts,
  values: Readonly<Record<string, string>>,
): Promise<void> => {
  const customer = bundle.selected.value;
  if (!customer) return;
  bundle.loading.value = true;
  bundle.submitError.value = '';
  try {
    await ports.createContact(ports.textValue(customer.id, ''), {
      name: values.name ?? '',
      // TD-CRM-004：表单未填的可选字段初值是空串，须归一为 null（服务端对 '' 做格式校验并拒绝）。
      title: blankToNull(values.title),
      email: blankToNull(values.email),
      phone: blankToNull(values.phone),
      primary: values.primary === 'true',
    });
    await reload360(bundle, ports, 'contactForm');
    bundle.notice.value = `已保存联系人 ${values.name ?? ''}`;
  } catch (error: unknown) {
    fail(error, bundle, '联系人创建失败');
  } finally {
    bundle.loading.value = false;
  }
};

const refreshCustomers = async (
  bundle: CustomerBundle,
  ports: CustomerConsolePorts,
  sequenceRef: { current: number },
): Promise<void> => {
  const sequence = ++sequenceRef.current;
  bundle.loading.value = true;
  try {
    if (ports.loadPage) {
      const page = await ports.loadPage(bundle.search.value, undefined, bundle.statusFilter.value);
      if (sequence !== sequenceRef.current) return;
      bundle.customers.value = page.items;
      bundle.nextCursor.value = page.nextCursor;
      bundle.serverSummary.value = page.summary;
    } else {
      bundle.customers.value = await ports.refresh();
      if (sequence !== sequenceRef.current) return;
      bundle.nextCursor.value = null;
    }
    bundle.loadError.value = '';
  } catch (error: unknown) {
    if (sequence === sequenceRef.current) fail(error, bundle, '客户加载失败');
  } finally {
    if (sequence === sequenceRef.current) bundle.loading.value = false;
  }
};

const createCustomer = async (
  bundle: CustomerBundle,
  ports: CustomerConsolePorts,
  refresh: () => Promise<void>,
  closeForm: () => void,
  values: Readonly<Record<string, string>>,
): Promise<void> => {
  bundle.loading.value = true;
  bundle.submitError.value = '';
  try {
    await ports.submit('/api/v1/customers', {
      name: values.name ?? '',
      customerNumber: values.customerNumber ?? '',
      ...(values.tags
        ? {
            tags: values.tags
              .split(',')
              .map((tag) => tag.trim())
              .filter(Boolean),
          }
        : {}),
    });
    await refresh();
    closeForm();
    bundle.notice.value = `已创建客户 ${values.name ?? ''}`;
  } catch (error: unknown) {
    fail(error, bundle, '客户创建失败');
  } finally {
    bundle.loading.value = false;
  }
};

const loadMoreCustomers = async (
  bundle: CustomerBundle,
  ports: CustomerConsolePorts,
  sequenceRef: { current: number },
): Promise<void> => {
  if (!ports.loadPage || bundle.nextCursor.value === null || bundle.loading.value) {
    bundle.shownCount.value += 20;
    return;
  }
  const sequence = sequenceRef.current;
  const cursor = bundle.nextCursor.value;
  bundle.loading.value = true;
  try {
    const page = await ports.loadPage(bundle.search.value, cursor, bundle.statusFilter.value);
    if (sequence !== sequenceRef.current) return;
    bundle.customers.value = [...bundle.customers.value, ...page.items];
    bundle.nextCursor.value = page.nextCursor;
    bundle.serverSummary.value = page.summary;
  } catch (error: unknown) {
    if (sequence === sequenceRef.current) fail(error, bundle, '客户加载失败');
  } finally {
    if (sequence === sequenceRef.current) bundle.loading.value = false;
  }
};

export function CustomerConsolePage(ports: CustomerConsolePorts) {
  const bundle: CustomerBundle = {
    customers: signal<readonly CustomerRow[]>([...ports.initialCustomers]),
    statusFilter: signal<CustomerStatusFilter>('ALL'),
    search: signal(''),
    loadError: signal(''),
    submitError: signal(''),
    notice: signal(''),
    loading: signal(false),
    selected: signal<CustomerRow | null>(null),
    view360: signal<Readonly<Record<string, unknown>> | null>(null),
    activeForm: signal<CustomerFormKind>(null),
    contactForm: signal(false),
    activityForm: signal(false),
    activityTypeFilter: signal(''),
    contactsVisible: signal(false),
    highlight: signal(''),
    credit: signal<CustomerCreditSummary | null | undefined>(undefined),
    creditError: signal(''),
    shownCount: signal(20),
    nextCursor: signal(ports.initialNextCursor ?? null),
    serverSummary: signal(ports.initialSummary ?? null),
    followUpRevision: signal(0),
  };
  const closeForm = (): void => {
    bundle.activeForm.value = null;
    bundle.submitError.value = '';
  };
  const resetSubmitError = (): void => {
    bundle.submitError.value = '';
  };

  const pageSequence = { current: 0 };
  const runRefresh = async (): Promise<void> => {
    await refreshCustomers(bundle, ports, pageSequence);
    bundle.followUpRevision.value += 1;
  };

  const runCreate = (values: Readonly<Record<string, string>>): Promise<void> =>
    createCustomer(bundle, ports, runRefresh, closeForm, values);

  const runAddActivity = (values: Readonly<Record<string, string>>): Promise<void> =>
    addActivity(bundle, ports, values);
  const runAddContact = (values: Readonly<Record<string, string>>): Promise<void> =>
    addContact(bundle, ports, values);
  const clearHighlight = (): void => {
    bundle.highlight.value = '';
  };

  const state = (): CustomerPageState => {
    const customers = bundle.customers.value;
    const now = ports.now?.() ?? Date.now();
    return {
      customers,
      stats:
        bundle.serverSummary.value === null
          ? customerStatsOf(customers, now)
          : { ...bundle.serverSummary.value, capped: false },
      highValue:
        ports.highValue === undefined
          ? null
          : {
              label: ports.highValue.label,
              hint: ports.highValue.hint,
              count: ports.highValue.count(customers),
            },
      shownCount: bundle.shownCount.value,
      nextCursor: bundle.nextCursor.value,
      canLoadMore:
        ports.loadPage !== undefined
          ? bundle.nextCursor.value !== null
          : customers.length > bundle.shownCount.value,
      statusFilter: bundle.statusFilter.value,
      search: bundle.search.value,
      loadError: bundle.loadError.value,
      submitError: bundle.submitError.value,
      notice: bundle.notice.value,
      loading: bundle.loading.value,
      selected: bundle.selected.value,
      view360: bundle.view360.value,
      activeForm: bundle.activeForm.value,
      permissions: ports.permissions,
      ports,
      view: bundle.view360.value ?? {},
      now,
      contactsVisible: bundle.contactsVisible.value,
      setContactsVisible: (next) => {
        bundle.contactsVisible.value = next;
      },
      typeFilter: bundle.activityTypeFilter.value,
      onTypeFilter: (next) => {
        bundle.activityTypeFilter.value = next;
      },
      highlight: bundle.highlight.value,
      jumpTo: (targetId) => {
        bundle.highlight.value = targetId;
      },
      clearHighlight,
      canReadOpportunities: ports.permissions.has('opportunity:read'),
      canReadLeads: ports.permissions.has('lead:read'),
      credit: bundle.credit.value,
      creditError: bundle.creditError.value,
      retryCredit: () => {
        const row = bundle.selected.value;
        if (row !== null) loadCredit(bundle, ports, row);
      },
      // 开始下一个动作时清掉上一次的成功提示（与 submitError 同一处）。
      open: (row) => {
        bundle.selected.value = row;
        bundle.activeForm.value = null;
        bundle.submitError.value = '';
        bundle.notice.value = '';
        bundle.activityTypeFilter.value = '';
        // 切换客户时清空上一份 360 与表单：避免新数据到达前闪现上一客户的详情。
        bundle.view360.value = null;
        bundle.contactForm.value = false;
        bundle.activityForm.value = false;
        // 隐私默认：每次打开（或切换客户）联系方式回到遮蔽态。
        bundle.contactsVisible.value = false;
        if (row !== null) loadDetail(bundle, ports, row);
      },
      openForm: (kind) => {
        bundle.activeForm.value = kind;
        bundle.submitError.value = '';
        bundle.notice.value = '';
      },
      contactForm: bundle.contactForm.value,
      openContactForm: () => {
        bundle.contactForm.value = true;
        bundle.activityForm.value = false;
        resetSubmitError();
        bundle.notice.value = '';
      },
      closeContactForm: () => {
        bundle.contactForm.value = false;
        resetSubmitError();
      },
      runAddContact,
      activityForm: bundle.activityForm.value,
      openActivityForm: () => {
        bundle.activityForm.value = true;
        bundle.contactForm.value = false;
        resetSubmitError();
        bundle.notice.value = '';
      },
      closeActivityForm: () => {
        bundle.activityForm.value = false;
        resetSubmitError();
      },
      runAddActivity,
      closeForm,
      setStatusFilter: (next) => {
        bundle.statusFilter.value = next;
        if (ports.loadPage) {
          pageSequence.current += 1;
          void runRefresh();
        }
      },
      setSearch: (next) => {
        bundle.search.value = next;
        if (ports.loadPage) {
          pageSequence.current += 1;
          globalThis.clearTimeout(searchTimer);
          searchTimer = globalThis.setTimeout(() => void runRefresh(), 250);
        }
      },
      showMore: () => loadMoreCustomers(bundle, ports, pageSequence),
      runRefresh,
      followUpRevision: bundle.followUpRevision.value,
      refreshFollowUps: () => {
        bundle.followUpRevision.value += 1;
        const current = bundle.selected.value;
        if (current !== null) loadDetail(bundle, ports, current);
      },
      runCreate,
    };
  };

  let searchTimer: ReturnType<typeof globalThis.setTimeout> | undefined;

  const Page = () => CustomerView(state());
  return Page;
}
