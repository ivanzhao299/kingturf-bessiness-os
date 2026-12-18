import type { CrmApi, FollowUpPorts } from '../../crm/types';

// U3-CRM-1：线索控制台端口层——视图数据/提交/认领经最小面
//（页面不依赖 CrmController，行为测试注入 double）。
export type LeadRow = Readonly<Record<string, unknown>>;
export type LeadWebsiteInquiry = Readonly<{
  externalRef: string;
  contactName: string;
  companyName: string | null;
  contact: string;
  country: string | null;
  application: string;
  projectBrief: string | null;
  locale: 'zh' | 'en';
  sourcePage: string | null;
  receivedAt: string;
}>;

export type LeadConsolePorts = Readonly<{
  permissions: ReadonlySet<string>;
  initialLeads: readonly LeadRow[];
  poolMode: boolean;
  employeeChoices: readonly Readonly<{ value: string; label: string }>[];
  assignmentChoices?: readonly Readonly<{ value: string; label: string }>[];
  employeeDirectoryState?: 'unavailable' | 'idle' | 'loading' | 'ready' | 'error';
  employeeNextCursor?: string | null;
  employeeRetryCursor?: string | null;
  retryEmployeeDirectory?: (cursor?: string) => Promise<void>;
  textValue: (value: unknown, fallback?: string) => string;
  submit: (
    path: string,
    payload: Record<string, unknown>,
    method?: 'POST' | 'PATCH' | 'PUT',
  ) => Promise<Readonly<Record<string, unknown>> | null>;
  refresh: () => Promise<readonly LeadRow[]>;
  searchConversionCustomers?: (
    leadId: string,
    query: string,
  ) => Promise<readonly Readonly<{ id: string; customerNumber: string; name: string }>[]>;
  convertLead?: (
    lead: LeadRow,
    input: Readonly<{
      customerId: string;
      opportunityName: string;
      value: string;
      currency: string;
      probabilityBasisPoints: number;
      expectedCloseDate: string;
      reason: string;
    }>,
    idempotencyKey: string,
  ) => Promise<
    Readonly<{ leadId: string; customerId: string; opportunityId: string; status: string }>
  >;
  websiteLeadInquiry?: (leadId: string) => Promise<LeadWebsiteInquiry | null>;

  // CRM-UX（可选，宿主未注入时取系统时钟）：卡片「最近更新」相对时间的基准，单测注入固定值。
  now?: () => number;
  activities?: Pick<CrmApi, 'listLeadActivities' | 'createLeadActivity'>;
  followUps?: FollowUpPorts;
}>;
