import type { Signal } from '@preact/signals';
import type { LeadConsolePorts, LeadRow, LeadWebsiteInquiry } from './lead-ports';
import { isPoolLead, leadStatusLabel, type LeadTab } from '../../crm/crm-ux';
import { failureMessage } from '../../shared/api-error-message';
import { askConfirm, type ConfirmSignal } from './console-confirm';
import type { LeadFormKind, LeadPageState, LeadStatusFilter } from './lead-console-state';

export type LeadConsoleBundle = Readonly<{
  leads: Signal<readonly LeadRow[]>;
  tab: Signal<LeadTab>;
  statusFilter: Signal<LeadStatusFilter>;
  search: Signal<string>;
  loadError: Signal<string>;
  submitError: Signal<string>;
  notice: Signal<string>;
  loading: Signal<boolean>;
  selected: Signal<LeadRow | null>;
  activeForm: Signal<LeadFormKind>;
  conversionCustomers: Signal<
    readonly Readonly<{ id: string; customerNumber: string; name: string }>[]
  >;
  conversionSearch: Signal<string>;
  websiteInquiry: Signal<LeadWebsiteInquiry | null>;
  websiteInquiryLoading: Signal<boolean>;
  websiteInquirySequence: Signal<number>;
  conversionKey: Signal<string>;
  conversionSearchSequence: Signal<number>;
  shownCount: Signal<number>;
  followUpRevision: Signal<number>;
  directoryRevision: Signal<number>;
  assignmentManualMode: Signal<boolean>;
  directoryState: Signal<'unavailable' | 'idle' | 'loading' | 'ready' | 'error'>;
}>;

export type LeadConsoleActions = Pick<
  LeadPageState,
  | 'openConversion'
  | 'searchConversionCustomers'
  | 'runConversion'
  | 'open'
  | 'openForm'
  | 'closeForm'
  | 'setTab'
  | 'setStatusFilter'
  | 'setSearch'
  | 'runRefresh'
  | 'runCreate'
  | 'confirmRelease'
  | 'runState'
  | 'showMore'
  | 'refreshDirectory'
  | 'setAssignmentManualMode'
>;

type Fail = (error: unknown, fallback: string) => void;
// state wiring follows below

const failFor =
  (bundle: LeadConsoleBundle): Fail =>
  (error, fallback) => {
    const message = failureMessage(error, fallback);
    if (bundle.selected.value !== null || bundle.activeForm.value !== null)
      bundle.submitError.value = message;
    else bundle.loadError.value = message;
  };

const closeLeadForm = (bundle: LeadConsoleBundle): void => {
  bundle.activeForm.value = null;
  bundle.submitError.value = '';
};

const stateNoticeOf = (body: Readonly<Record<string, unknown>>): string => {
  if (body.action === 'claim') return '已认领线索';
  if (body.action === 'release') return '已将线索释放至公海';
  if (body.action === 'transition')
    return `已将线索状态变更为${leadStatusLabel(String(body.status))}`;
  return '已改派线索';
};

const syncSelected = (ports: LeadConsolePorts, bundle: LeadConsoleBundle): void => {
  const current = bundle.selected.value;
  if (current === null || ports.textValue(current.id, '') === '') return;
  const id = ports.textValue(current.id, '');
  bundle.selected.value =
    bundle.leads.value.find((row) => ports.textValue(row.id, '') === id) ?? null;
};

const loadWebsiteInquiry = async (
  ports: LeadConsolePorts,
  bundle: LeadConsoleBundle,
  row: LeadRow,
  fail: Fail,
): Promise<void> => {
  bundle.websiteInquiry.value = null;
  bundle.websiteInquiryLoading.value = false;
  const id = ports.textValue(row.id, '');
  if (
    id === '' ||
    ports.textValue(row.source, '') !== 'WEBSITE' ||
    !ports.permissions.has('lead-website-inquiry:read') ||
    !ports.websiteLeadInquiry
  )
    return;
  const sequence = bundle.websiteInquirySequence.value + 1;
  bundle.websiteInquirySequence.value = sequence;
  bundle.websiteInquiryLoading.value = true;
  try {
    const inquiry = await ports.websiteLeadInquiry(id);
    if (sequence === bundle.websiteInquirySequence.value) bundle.websiteInquiry.value = inquiry;
  } catch (error: unknown) {
    fail(error, '官网询盘详情加载失败');
  } finally {
    if (sequence === bundle.websiteInquirySequence.value)
      bundle.websiteInquiryLoading.value = false;
  }
};

const createReadActions = (
  ports: LeadConsolePorts,
  bundle: LeadConsoleBundle,
  fail: Fail,
): Pick<LeadConsoleActions, 'runRefresh'> => ({
  runRefresh: async (): Promise<void> => {
    bundle.loading.value = true;
    try {
      bundle.leads.value = await ports.refresh();
      bundle.followUpRevision.value += 1;
      bundle.loadError.value = '';
      syncSelected(ports, bundle);
    } catch (error: unknown) {
      fail(error, '线索加载失败');
    } finally {
      bundle.loading.value = false;
    }
  },
});

const createWriteActions = (
  ports: LeadConsolePorts,
  bundle: LeadConsoleBundle,
  confirmation: ConfirmSignal,
  fail: Fail,
): Pick<LeadConsoleActions, 'runCreate' | 'runState' | 'confirmRelease'> => {
  const runState = async (row: LeadRow, body: Record<string, unknown>): Promise<void> => {
    bundle.loading.value = true;
    bundle.submitError.value = '';
    bundle.notice.value = '';
    try {
      await ports.submit(
        `/api/v1/leads/${ports.textValue(row.id, '')}/state`,
        { ...body, lead: row },
        'PUT',
      );
      bundle.leads.value = await ports.refresh();
      syncSelected(ports, bundle);
      if (bundle.selected.value !== null)
        await loadWebsiteInquiry(ports, bundle, bundle.selected.value, fail);
      closeLeadForm(bundle);
      bundle.notice.value = stateNoticeOf(body);
      bundle.followUpRevision.value += 1;
    } catch (error: unknown) {
      fail(error, '线索状态流转失败');
    } finally {
      bundle.loading.value = false;
    }
  };

  return {
    runCreate: async (values): Promise<void> => {
      bundle.loading.value = true;
      bundle.submitError.value = '';
      try {
        await ports.submit('/api/v1/leads', {
          title: values.title ?? '',
          source: values.source ?? '',
          customerId: null,
          pool: true,
        });
        bundle.leads.value = await ports.refresh();
        if (ports.permissions.has('lead-pool:read') || bundle.leads.value.some(isPoolLead))
          bundle.tab.value = 'POOL';
        closeLeadForm(bundle);
        bundle.notice.value = `已创建线索「${values.title ?? ''}」`;
      } catch (error: unknown) {
        fail(error, '线索创建失败');
      } finally {
        bundle.loading.value = false;
      }
    },
    runState,
    confirmRelease: (row, version): void => {
      bundle.notice.value = '';
      bundle.submitError.value = '';
      askConfirm(confirmation, {
        title: '释放公海',
        message: `线索「${ports.textValue(row.title, '当前线索')}」将解除现有负责人，可由其他销售认领。`,
        confirmLabel: '确认释放',
        destructive: true,
        run: () =>
          runState(row, { action: 'release', expectedVersion: version, reason: '释放至线索公海' }),
      });
    },
  };
};

const createConversionActions = (
  ports: LeadConsolePorts,
  bundle: LeadConsoleBundle,
  fail: Fail,
): Pick<LeadConsoleActions, 'openConversion' | 'searchConversionCustomers' | 'runConversion'> => {
  const searchConversionCustomers = async (query: string): Promise<void> => {
    bundle.conversionSearch.value = query;
    const sequence = bundle.conversionSearchSequence.value + 1;
    bundle.conversionSearchSequence.value = sequence;
    const leadId = ports.textValue(bundle.selected.value?.id, '');
    if (query.trim().length < 2 || leadId === '' || !ports.searchConversionCustomers) {
      bundle.conversionCustomers.value = [];
      return;
    }
    try {
      const customers = await ports.searchConversionCustomers(leadId, query.trim());
      if (sequence === bundle.conversionSearchSequence.value)
        bundle.conversionCustomers.value = customers;
    } catch (error: unknown) {
      fail(error, '客户选项加载失败');
    }
  };

  return {
    openConversion: (row): void => {
      bundle.selected.value = row;
      bundle.activeForm.value = 'convert';
      bundle.submitError.value = '';
      bundle.notice.value = '';
      bundle.conversionCustomers.value = [];
      const linkedCustomerId = ports.textValue(row.customerId, '');
      const inquiryCompany = ports.textValue(bundle.websiteInquiry.value?.companyName, '').trim();
      const initialSearch =
        linkedCustomerId !== '' ? linkedCustomerId.slice(0, 2) : inquiryCompany.slice(0, 2);
      bundle.conversionSearch.value = initialSearch;
      bundle.conversionKey.value = crypto.randomUUID();
      void searchConversionCustomers(initialSearch);
    },
    searchConversionCustomers,
    runConversion: async (row, values): Promise<void> => {
      if (!ports.convertLead) throw new Error('线索转化暂不可用');
      bundle.loading.value = true;
      bundle.submitError.value = '';
      bundle.notice.value = '';
      try {
        const result = await ports.convertLead(
          row,
          {
            customerId: values.customerId ?? '',
            opportunityName: values.opportunityName ?? '',
            value: values.value ?? '',
            currency: values.currency ?? '',
            probabilityBasisPoints: Number(values.probabilityBasisPoints ?? ''),
            expectedCloseDate: values.expectedCloseDate ?? '',
            reason: values.reason ?? '',
          },
          bundle.conversionKey.value,
        );
        bundle.leads.value = await ports.refresh();
        syncSelected(ports, bundle);
        closeLeadForm(bundle);
        bundle.notice.value = '已转为商机 ' + result.opportunityId;
      } catch (error: unknown) {
        fail(error, '线索转化失败');
      } finally {
        bundle.loading.value = false;
      }
    },
  };
};

const createViewActions = (
  ports: LeadConsolePorts,
  bundle: LeadConsoleBundle,
  fail: Fail,
): Pick<
  LeadConsoleActions,
  'open' | 'openForm' | 'closeForm' | 'setTab' | 'setStatusFilter' | 'setSearch' | 'showMore'
> => ({
  open: (row): void => {
    bundle.selected.value = row;
    bundle.activeForm.value = null;
    bundle.submitError.value = '';
    bundle.notice.value = '';
    if (row === null) {
      bundle.websiteInquirySequence.value += 1;
      bundle.websiteInquiry.value = null;
      bundle.websiteInquiryLoading.value = false;
    } else {
      void loadWebsiteInquiry(ports, bundle, row, fail);
    }
  },
  openForm: (kind): void => {
    bundle.activeForm.value = kind;
    bundle.assignmentManualMode.value = false;
    bundle.submitError.value = '';
    bundle.notice.value = '';
  },
  closeForm: () => {
    closeLeadForm(bundle);
  },
  setTab: (next) => {
    bundle.tab.value = next;
  },
  setStatusFilter: (next) => {
    bundle.statusFilter.value = next;
  },
  setSearch: (next) => {
    bundle.search.value = next;
  },
  showMore: () => {
    bundle.shownCount.value = bundle.shownCount.value + 20;
  },
});

export function createLeadConsoleActions(
  ports: LeadConsolePorts,
  bundle: LeadConsoleBundle,
  confirmation: ConfirmSignal,
): LeadConsoleActions {
  const fail = failFor(bundle);
  const view = createViewActions(ports, bundle, fail);
  const refreshDirectory = async (cursor?: string): Promise<void> => {
    if (!ports.retryEmployeeDirectory || bundle.directoryState.value === 'loading') return;
    bundle.directoryState.value = 'loading';
    try {
      await ports.retryEmployeeDirectory(cursor);
    } catch {
      // The directory port records access denial or failure for this request.
    } finally {
      bundle.directoryState.value = ports.employeeDirectoryState ?? 'unavailable';
      bundle.directoryRevision.value += 1;
    }
  };
  return {
    ...createReadActions(ports, bundle, fail),
    ...createWriteActions(ports, bundle, confirmation, fail),
    ...createConversionActions(ports, bundle, fail),
    ...view,
    openForm: (kind) => {
      view.openForm(kind);
      if (kind === 'assign' && bundle.directoryState.value === 'idle') void refreshDirectory();
    },
    refreshDirectory,
    setAssignmentManualMode: (manual) => {
      bundle.assignmentManualMode.value = manual;
    },
  };
}
