import type { Signal } from '@preact/signals';
import type { CustomerCreditSummary, CustomerStats } from '../../crm/crm-ux';
import type { Customer360State } from './customer-console-360';
import type { CustomerConsolePorts, CustomerRow } from './customer-ports';

export type CustomerFormKind = 'create' | null;
export type CustomerStatusFilter = 'ALL' | 'PROSPECT' | 'ACTIVE' | 'INACTIVE';
export const STATUS_FILTERS: readonly CustomerStatusFilter[] = [
  'ALL',
  'PROSPECT',
  'ACTIVE',
  'INACTIVE',
];

export type CustomerBundle = Readonly<{
  detailSequence: { current: number };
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
    invalidateDetail: (row: CustomerRow) => void;
    revalidateDetail: (row: CustomerRow) => void;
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
