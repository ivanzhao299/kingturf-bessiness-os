import { signal } from '@preact/signals';
import type { TargetedKeyboardEvent } from 'preact';
import { DataTable, PageHeader, StatusBadge, type DataTableColumn } from '@kingturf/ui';
import type { LeadConsolePorts, LeadRow, LeadWebsiteInquiry } from './lead-ports';
import { FollowUpQueue } from './crm-follow-up-panel';
import { LeadDrawer, CreateDrawer } from './lead-console-drawers';
import type { LeadFormKind, LeadPageState, LeadStatusFilter } from './lead-console-state';
import { createLeadConsoleActions, type LeadConsoleBundle } from './lead-console-actions';
import {
  LeadOwnerCell,
  LeadTitleCell,
  LeadUpdatedCell,
  leadOwnerText,
  type LeadCardContext,
} from './lead-console-cards';
import { isPoolLead, leadStatusLabel, leadStatusTone, type LeadTab } from '../../crm/crm-ux';
import { ConsoleConfirmDialog, createConfirm } from './console-confirm';
import { ConsoleNotice } from './console-notice';

// U3-CRM-1（ADR-0014 分域重写）：线索控制台——原 vanilla lead-records 能力面等价迁移
// （新建/认领/变更状态/分配改派/释放公海；列表/搜索/分页/详情抽屉）。
// CRM-UX：公海/私海分栏 + 线索卡富化（来源图标/负责人头像/最近更新）。写路径、载荷
// 与权限门不变；分栏只是同一份可见线索（CrmController.leads = 公海 ∪ 已分配）的两种视图。
const TAB_LABELS: Readonly<Record<LeadTab, string>> = { POOL: '公海', PRIVATE: '私海' };
const TAB_TEST_IDS: Readonly<Record<LeadTab, string>> = {
  POOL: 'kt-lead-tab-pool',
  PRIVATE: 'kt-lead-tab-private',
};
const PRIVATE_STATUS_FILTERS: readonly LeadStatusFilter[] = [
  'ALL',
  'CLAIMED',
  'QUALIFIED',
  'DISQUALIFIED',
  'CONVERTED',
];

/**
 * 可用分栏：有读权限即常显（空态照常呈现）；无权限但当前可见数据里已有该类线索时也显示
 *（如仅 lead:read 的角色在 COMPANY 范围下仍能看到公海行），保证没有任何可见线索因分栏而丢失。
 */
const leadTabs = (
  permissions: ReadonlySet<string>,
  leads: readonly LeadRow[],
): readonly LeadTab[] => {
  const hasPool = permissions.has('lead-pool:read') || leads.some(isPoolLead);
  const hasPrivate = permissions.has('lead:read') || leads.some((row) => !isPoolLead(row));
  return [...(hasPool ? ['POOL' as const] : []), ...(hasPrivate ? ['PRIVATE' as const] : [])];
};

const tabRows = (state: LeadPageState): readonly LeadRow[] =>
  state.leads.filter((row) => isPoolLead(row) === (state.tab === 'POOL'));

const filteredLeads = (state: LeadPageState): readonly LeadRow[] =>
  tabRows(state).filter((row) => {
    if (
      state.tab === 'PRIVATE' &&
      state.statusFilter !== 'ALL' &&
      row.status !== state.statusFilter
    )
      return false;
    if (state.search === '') return true;
    const haystack =
      `${state.ports.textValue(row.title, '')}${state.ports.textValue(row.source, '')}${state.ports.textValue(row.status, '')}${leadStatusLabel(row.status)}`.toLowerCase();
    return haystack.includes(state.search.toLowerCase());
  });

const emptyCopy = (
  state: LeadPageState,
  tabCount: number,
): Readonly<{ title: string; description: string }> => {
  if (tabCount > 0) return { title: '没有匹配的线索', description: '换个关键词或状态筛选试试' };
  return state.tab === 'POOL'
    ? { title: '公海暂无线索', description: '新线索默认进入公海，具备权限的同事可以直接认领' }
    : { title: '暂无已认领线索', description: '认领公海线索后会出现在这里' };
};

const cardContext = (state: LeadPageState): LeadCardContext => ({
  employeeChoices: state.ports.employeeChoices,
  now: state.now,
  open: (row) => {
    state.open(row);
  },
});

const columns = (state: LeadPageState): readonly DataTableColumn<LeadRow>[] => [
  {
    key: 'title',
    header: '线索标题',
    field: (row) => state.ports.textValue(row.title, '线索'),
    render: (row) => <LeadTitleCell row={row} context={cardContext(state)} />,
  },
  {
    key: 'status',
    header: '状态',
    field: (row) => state.ports.textValue(row.status, 'POOL'),
    render: (row) => {
      const status = state.ports.textValue(row.status, 'POOL');
      return <StatusBadge tone={leadStatusTone(status)}>{leadStatusLabel(status)}</StatusBadge>;
    },
  },
  {
    key: 'owner',
    header: '负责人',
    field: (row) => leadOwnerText(row, state.ports.employeeChoices),
    render: (row) => <LeadOwnerCell row={row} context={cardContext(state)} />,
  },
  {
    key: 'updatedAt',
    header: '最近更新',
    field: (row) => state.ports.textValue(row.updatedAt, ''),
    render: (row) => <LeadUpdatedCell row={row} context={cardContext(state)} />,
  },
  {
    key: 'createdAt',
    header: '创建时间',
    field: (row) => state.ports.textValue(row.createdAt, ''),
    render: (row) => state.ports.textValue(row.createdAt, '—').slice(0, 10),
  },
  {
    key: 'actions',
    header: '操作',
    field: () => '查看',
    render: (row) => (
      <button
        type="button"
        class="secondary compact"
        data-testid="kt-lead-open"
        onClick={() => {
          state.open(row);
        }}
      >
        查看
      </button>
    ),
  },
];

const neighborTab = (
  key: string,
  tabs: readonly LeadTab[],
  current: LeadTab,
): LeadTab | undefined => {
  const index = tabs.indexOf(current);
  if (key === 'ArrowRight') return tabs[index + 1];
  if (key === 'ArrowLeft') return tabs[index - 1];
  if (key === 'Home') return tabs[0];
  if (key === 'End') return tabs[tabs.length - 1];
  return undefined;
};

/** 公海/私海分栏（WAI-ARIA tabs：方向键/Home/End 切换并跟随焦点）。仅一个分栏可用时不渲染。 */
const LeadTabs = ({ state }: Readonly<{ state: LeadPageState }>) => {
  if (state.tabs.length < 2) return null;
  const counts: Readonly<Record<LeadTab, number>> = {
    POOL: state.leads.filter(isPoolLead).length,
    PRIVATE: state.leads.length - state.leads.filter(isPoolLead).length,
  };
  const onKeyDown = (event: TargetedKeyboardEvent<HTMLButtonElement>, current: LeadTab): void => {
    const next = neighborTab(event.key, state.tabs, current);
    if (next === undefined) return;
    event.preventDefault();
    state.setTab(next);
    const host = event.currentTarget as HTMLElement;
    host.parentElement?.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus();
  };
  return (
    <div class="crm-tabs" role="tablist" aria-label="线索分栏" data-testid="kt-lead-tabs">
      {state.tabs.map((tab) => (
        <button
          key={tab}
          type="button"
          role="tab"
          class="crm-tab"
          id={TAB_TEST_IDS[tab]}
          data-tab={tab}
          aria-selected={state.tab === tab}
          aria-controls="kt-lead-panel"
          tabIndex={state.tab === tab ? 0 : -1}
          data-testid={TAB_TEST_IDS[tab]}
          onClick={() => {
            state.setTab(tab);
          }}
          onKeyDown={(event) => {
            onKeyDown(event, tab);
          }}
        >
          {TAB_LABELS[tab]}
          <span class="crm-tab-count">{String(counts[tab])}</span>
        </button>
      ))}
    </div>
  );
};

const PAGE_COPY: Readonly<Record<LeadTab, Readonly<{ title: string; description: string }>>> = {
  POOL: { title: '线索公海', description: '尚未被认领的线索，具备权限的销售人员可以直接认领' },
  PRIVATE: {
    title: '销售线索',
    description: '已认领的线索在这里按状态推进；可认领的线索见「公海」',
  },
};

const LeadView = (state: LeadPageState) => {
  const visible = filteredLeads(state);
  const shown = visible.slice(0, state.shownCount);
  const mayCreate = state.permissions.has('lead:create');
  const pool = state.tab === 'POOL';
  const empty = emptyCopy(state, tabRows(state).length);
  return (
    <div class="commercial-console-page crm-ux" data-testid="kt-lead-page">
      <PageHeader
        title={PAGE_COPY[state.tab].title}
        description={PAGE_COPY[state.tab].description}
        actions={
          <>
            <button
              type="button"
              class="secondary"
              data-testid="kt-lead-refresh"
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
                data-testid="kt-lead-create"
                onClick={() => {
                  state.openForm('create');
                }}
              >
                ＋ 新建线索
              </button>
            ) : null}
          </>
        }
      />
      {/* TD-WF-014①：详情抽屉没开着时，写成功的提示显示在页头下方。 */}
      {state.ports.followUps && !pool ? (
        <FollowUpQueue ports={state.ports.followUps} revision={state.followUpRevision} />
      ) : null}
      {state.selected ? null : <ConsoleNotice message={state.notice} />}
      <div class="crm-toolbar commercial-console-filters">
        <LeadTabs state={state} />
        {pool
          ? null
          : PRIVATE_STATUS_FILTERS.map((option) => (
              <button
                key={option}
                type="button"
                class="secondary compact crm-filter"
                aria-pressed={state.statusFilter === option}
                data-testid={`kt-lead-filter-${option.toLowerCase()}`}
                onClick={() => {
                  state.setStatusFilter(option);
                }}
              >
                {option === 'ALL' ? '全部' : leadStatusLabel(option)}
              </button>
            ))}
        <input
          type="search"
          placeholder="搜索线索标题、来源或状态"
          data-testid="kt-lead-search"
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
      <div role="tabpanel" id="kt-lead-panel" aria-labelledby={TAB_TEST_IDS[state.tab]}>
        <DataTable
          columns={columns(state)}
          rows={shown}
          rowId={(row) => state.ports.textValue(row.id ?? row.title, 'row')}
          caption={
            pool ? '公海线索列表（来源、负责人与最近更新）' : '销售线索主列表（状态、来源与负责人）'
          }
          loading={state.loading}
          pagination={{
            loadedCount: shown.length,
            hasMore: visible.length > shown.length,
            loading: false,
            onLoadMore: () => {
              state.showMore();
            },
          }}
          {...(state.loadError === '' ? {} : { error: state.loadError })}
          emptyTitle={empty.title}
          emptyDescription={empty.description}
        />
      </div>
      {state.selected ? <LeadDrawer state={state} /> : null}
      {state.activeForm === 'create' ? <CreateDrawer state={state} /> : null}
    </div>
  );
};

export function LeadConsolePage(ports: LeadConsolePorts) {
  const confirmation = createConfirm();
  const defaultTab: LeadTab =
    ports.poolMode || !ports.permissions.has('lead:read') ? 'POOL' : 'PRIVATE';
  const bundle: LeadConsoleBundle = {
    leads: signal<readonly LeadRow[]>([...ports.initialLeads]),
    tab: signal(defaultTab),
    statusFilter: signal('ALL'),
    search: signal(''),
    loadError: signal(''),
    submitError: signal(''),
    notice: signal(''),
    loading: signal(false),
    selected: signal<LeadRow | null>(null),
    activeForm: signal<LeadFormKind>(null),
    conversionCustomers: signal([]),
    conversionSearch: signal(''),
    websiteInquiry: signal<LeadWebsiteInquiry | null>(null),
    websiteInquiryLoading: signal(false),
    websiteInquirySequence: signal(0),
    conversionKey: signal(''),
    conversionSearchSequence: signal(0),
    shownCount: signal(20),
    followUpRevision: signal(0),
    directoryRevision: signal(0),
    assignmentManualMode: signal(false),
    directoryState: signal(ports.employeeDirectoryState ?? 'unavailable'),
  };
  const actions = createLeadConsoleActions(ports, bundle, confirmation);
  const state = (): LeadPageState => {
    const tabs = leadTabs(ports.permissions, bundle.leads.value);
    return {
      leads: bundle.leads.value,
      shownCount: bundle.shownCount.value,
      followUpRevision: bundle.followUpRevision.value,
      refreshFollowUps: () => {
        bundle.followUpRevision.value += 1;
      },
      directoryRevision: bundle.directoryRevision.value,
      assignmentManualMode: bundle.assignmentManualMode.value,
      directoryState: bundle.directoryState,
      tab: tabs.includes(bundle.tab.value) ? bundle.tab.value : (tabs[0] ?? bundle.tab.value),
      tabs,
      statusFilter: bundle.statusFilter.value,
      search: bundle.search.value,
      loadError: bundle.loadError.value,
      submitError: bundle.submitError.value,
      notice: bundle.notice.value,
      loading: bundle.loading.value,
      selected: bundle.selected.value,
      activeForm: bundle.activeForm.value,
      conversionCustomers: bundle.conversionCustomers.value,
      conversionSearch: bundle.conversionSearch.value,
      websiteInquiry: bundle.websiteInquiry.value,
      websiteInquiryLoading: bundle.websiteInquiryLoading.value,
      ...actions,
      now: ports.now?.() ?? Date.now(),
      permissions: ports.permissions,
      ports,
    };
  };
  const Page = () => (
    <>
      {LeadView(state())}
      <ConsoleConfirmDialog pending={confirmation} />
    </>
  );
  return Page;
}
