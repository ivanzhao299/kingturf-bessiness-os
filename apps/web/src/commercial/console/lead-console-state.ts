import type { Signal } from '@preact/signals';
import type { LeadConsolePorts, LeadRow, LeadWebsiteInquiry } from './lead-ports';
import type { LeadTab } from '../../crm/crm-ux';

export type LeadFormKind = 'create' | 'transition' | 'assign' | 'convert' | null;
export type LeadStatusFilter = 'ALL' | 'CLAIMED' | 'QUALIFIED' | 'DISQUALIFIED' | 'CONVERTED';

export type LeadPageState = Readonly<{
  leads: readonly LeadRow[];
  shownCount: number;
  /** 当前生效分栏（不在可用分栏内时回落到首个可用分栏）。 */
  tab: LeadTab;
  tabs: readonly LeadTab[];
  statusFilter: LeadStatusFilter;
  search: string;
  loadError: string;
  submitError: string;
  // TD-WF-014①：最近一次写操作的成功提示。
  notice: string;
  loading: boolean;
  selected: LeadRow | null;
  activeForm: LeadFormKind;
  conversionCustomers: readonly Readonly<{ id: string; customerNumber: string; name: string }>[];
  conversionSearch: string;
  websiteInquiry: LeadWebsiteInquiry | null;
  websiteInquiryLoading: boolean;
  openConversion: (row: LeadRow) => void;
  searchConversionCustomers: (query: string) => Promise<void>;
  runConversion: (row: LeadRow, values: Readonly<Record<string, string>>) => Promise<void>;
  /** 相对时间基准（宿主注入；缺省系统时钟）。 */
  now: number;
  permissions: ReadonlySet<string>;
  ports: LeadConsolePorts;
  directoryRevision: number;
  assignmentManualMode: boolean;
  directoryState: Signal<'unavailable' | 'idle' | 'loading' | 'ready' | 'error'>;
  open: (row: LeadRow | null) => void;
  openForm: (kind: LeadFormKind) => void;
  closeForm: () => void;
  setTab: (next: LeadTab) => void;
  setStatusFilter: (next: LeadStatusFilter) => void;
  setSearch: (next: string) => void;
  runRefresh: () => Promise<void>;
  followUpRevision: number;
  refreshFollowUps: () => void;
  runCreate: (values: Readonly<Record<string, string>>) => Promise<void>;
  confirmRelease: (row: LeadRow, version: number) => void;
  runState: (row: LeadRow, body: Record<string, unknown>) => Promise<void>;
  showMore: () => void;
  refreshDirectory: (cursor?: string) => Promise<void>;
  setAssignmentManualMode: (manual: boolean) => void;
}>;
