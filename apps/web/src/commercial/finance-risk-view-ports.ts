import type { SalesViewController } from './sales-view-ports';
import type { Employee } from '../crm/types';
import type { CommercialPermission } from './permissions';

export type FinanceRiskViewContext = Readonly<{
  workspace: HTMLElement;
  status: HTMLElement;
  /** Refresh the mounted commission workbench after an authorized data reload. */
  refreshCommission?: (() => Promise<boolean>) | undefined;
  /** Read only commission views authorized for the current session. */
  reloadCommissionViews?: (() => Promise<boolean>) | undefined;
  /** Guard status and DOM writes against a route change while a request is in flight. */
  isCommissionPageActive?: (() => boolean) | undefined;
  /** Remember which commission action should regain keyboard focus after a scoped refresh. */
  rememberCommissionFocus?: ((focusId: string) => void) | undefined;
  controller: Pick<SalesViewController, 'customers' | 'views' | 'message' | 'submit' | 'load'> & {
    employees: readonly Employee[];
    currentEmployeeId?: string | undefined;
    refreshViews?: ((paths: readonly string[]) => Promise<void>) | undefined;
    api?: Readonly<{ get?: (path: string) => Promise<Record<string, unknown>> }>;
  };
  permissions: ReadonlySet<CommercialPermission>;
  ports: Readonly<{
    recordValue: (value: unknown) => Record<string, unknown>;
    recordText: (
      record: Record<string, unknown>,
      camel: string,
      snake: string,
      fallback?: string,
    ) => string;
    textValue: (value: unknown, fallback: string) => string;
    displayMoney: (currency: unknown, value: unknown) => string;
    decimalValue: (value: number) => string;
    currencyLabel: (value: unknown) => string;
    businessStateLabel: (value: unknown, fallback?: string) => string;
    commissionNextAction: (state: string) => string;
    riskRuleLabel: (value: unknown) => string;
  }>;
}>;
