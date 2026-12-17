import type { CrmApi } from '../crm/types';
import { recordValue, textValue } from '../shared/business-format';
import { setAppRoute } from '../shared/navigation';
import { quoteDrafts } from './related-record';

export type QuoteDraft = Readonly<{
  customerId: string;
  customerName: string;
  opportunityId: string;
  opportunityName: string;
  contacts: readonly { name: string; primary: boolean }[];
}>;

export type QuoteLauncher = Readonly<{
  open: (draft: QuoteDraft) => void;
  readCustomer: CrmApi['customer360'];
}>;

export function quoteLauncherFor(
  permissions: ReadonlySet<string>,
  crm: Pick<CrmApi, 'customer360'>,
  workspace: () => HTMLElement | null,
): QuoteLauncher | undefined {
  const required = [
    'customer:read',
    'customer-360:read',
    'opportunity:read',
    'quote:read',
    'quote:create',
    'sales-policy:evaluate',
    'sales-policy:read',
    'cost:read',
    'technical-solution:read',
    'ctr:read',
  ];
  if (!required.every((permission) => permissions.has(permission))) return undefined;
  return {
    readCustomer: (id) => crm.customer360(id),
    open(draft) {
      const target = workspace();
      if (!target?.isConnected) return;
      quoteDrafts.reveal(target, 'quotes', draft);
      setAppRoute('quotes');
    },
  };
}

export function quoteOpportunities(view: Readonly<Record<string, unknown>>, customerId: string) {
  if (
    !customerId ||
    recordValue(view.customer).id !== customerId ||
    !Array.isArray(view.opportunities)
  )
    return [];
  return view.opportunities
    .map(recordValue)
    .filter(
      (row) => typeof row.id === 'string' && row.id.trim() !== '' && row.customerId === customerId,
    );
}

// 只带入授权视图已有的姓名，电话、邮箱及整个 360 对象不跨页传递。
export function draftFor(
  customerId: string,
  view: Readonly<Record<string, unknown>>,
  opportunity: Readonly<Record<string, unknown>>,
): QuoteDraft {
  const customer = recordValue(view.customer);
  const opportunityId = textValue(opportunity.id, '');
  if (
    opportunity.customerId !== customerId ||
    !quoteOpportunities(view, customerId).some((row) => row.id === opportunityId)
  )
    throw new Error('无法核对客户与商机关联，请刷新或核对可见范围');
  const contacts = Array.isArray(view.contacts) ? view.contacts.map(recordValue) : [];
  return {
    customerId,
    customerName:
      textValue(customer.name, '') || textValue(customer.customerNumber, '') || customerId,
    opportunityId,
    opportunityName: textValue(opportunity.name, '') || opportunityId,
    contacts: contacts
      .filter((row) => !row.customerId || row.customerId === customerId)
      .map((row) => ({ name: textValue(row.name, '').trim(), primary: row.primary === true }))
      .filter((row) => row.name !== ''),
  };
}
