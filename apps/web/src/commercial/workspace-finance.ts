import type { AppRoute } from '../shared/navigation';
import type { WorkspaceAssemblyContext } from './workspace-assembly-ports';
import type { FinanceRiskViewContext } from './finance-risk-view-ports';
import { appendArConsole } from './console/ar-host';
import type { FinHostController } from './console/fin-host-kit';
import { appendCollectionConsole } from './console/collection-host';
import { appendPaymentConsole } from './console/payment-host';
import { appendCommissionView } from './commission-view';
import { appendRiskView } from './risk-view';

export function appendWorkspaceFinance(
  context: WorkspaceAssemblyContext<FinHostController>,
  financeRiskViewPorts: FinanceRiskViewContext['ports'],
  riskPolicyControls: HTMLElement | null,
  appRoutes: ReadonlySet<AppRoute>,
): void {
  const { workspace, status, controller, permissions } = context;
  if (controller && permissions.has('ar:read')) {
    appendArConsole({
      workspace,
      status,
      controller,
      permissions,
      ports: financeRiskViewPorts,
      appRoutes,
    });
  }
  if (controller && permissions.has('collection:read')) {
    appendCollectionConsole({
      workspace,
      status,
      controller,
      permissions,
      ports: financeRiskViewPorts,
      appRoutes,
    });
  }
  if (controller && permissions.has('bank-payment:read')) {
    appendPaymentConsole({
      workspace,
      status,
      controller,
      permissions,
      ports: financeRiskViewPorts,
      appRoutes,
    });
  }
  if (
    controller &&
    (permissions.has('commission:read') || permissions.has('commission-policy:read'))
  ) {
    const commissionReadPaths = [
      ...(permissions.has('commission:read')
        ? ['/api/v1/commissions', '/api/v1/commission-periods', '/api/v1/commission-supplements']
        : []),
      ...(permissions.has('commission-policy:read') ? ['/api/v1/commission-policies'] : []),
    ];
    const isCommissionPageActive = () => {
      const panel = workspace.querySelector<HTMLElement>('[data-testid="kt-commission-page"]');
      return panel !== null && workspace.contains(panel) && !panel.hasAttribute('hidden');
    };
    let commissionRefreshQueue = Promise.resolve();
    const reloadCommissionViews = (): Promise<boolean> => {
      const next = commissionRefreshQueue.then(async () => {
        if (!isCommissionPageActive()) return false;
        if (!controller.refreshViews) throw new Error('佣金数据刷新不可用');
        await controller.refreshViews(commissionReadPaths);
        return true;
      });
      commissionRefreshQueue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };
    appendCommissionView({
      workspace,
      status,
      controller,
      permissions,
      ports: financeRiskViewPorts,
      reloadCommissionViews,
      isCommissionPageActive,
    });
  }
  if (controller && (permissions.has('risk:read') || permissions.has('risk-policy:read'))) {
    appendRiskView(
      { workspace, status, controller, permissions, ports: financeRiskViewPorts },
      riskPolicyControls,
    );
  }
}
