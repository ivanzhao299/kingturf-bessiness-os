import { el } from '../dom';
import { installWorkspaceListTools } from '../shared/workspace-list-tools';
import type { WorkspaceAssemblyContext } from './workspace-assembly-ports';
import type { FulfillmentViewContext } from './fulfillment-view-ports';
import { appendProductionOrderConsole } from './console/production-order-host';
import type { ProductionOrderHostContext } from './console/production-order-host';
import { appendProductionCostView, type ProductionCostViewContext } from './production-cost-view';
import { appendShipmentConsole } from './console/shipment-host';

// 工单区已迁 Preact 控制台（U3-MFG-4），其宿主需要 controller.api.get 走桥轨分页与详情；
// 发货控制台共用该读取端口，成本区仍沿用原工作区。
export function appendWorkspaceFulfillment(
  context: WorkspaceAssemblyContext<
    ProductionOrderHostContext['controller'] &
      Pick<ProductionCostViewContext['controller'], 'refreshViews'>
  >,
  fulfillmentViewPorts: FulfillmentViewContext['ports'],
): void {
  const { workspace, status, controller, permissions } = context;
  if (controller && permissions.has('production:read')) {
    // 面板与其 data-testid / 路由标记（.production-workbench → production-orders）保持不变。
    const panel = el('section', 'production-workbench');
    panel.setAttribute('data-testid', 'production-workbench');
    panel.append(
      el('p', 'eyebrow', '车间执行'),
      el('h2', '', '生产工单与车间执行'),
      el('p', 'commercial-help', '生产工单、报工、用料与成品入库'),
    );
    // U3-MFG-4：工单卡片迁移至 Preact 控制台（状态汇总 / 主表 / 详情与流转抽屉）；原
    // vanilla 卡片视图退役（裁定 17 语义）。U3-MFG-5：工序报工 / 领退料 / 成品卷入库三张
    // 表单迁入控制台抽屉，vanilla 表单（production-actions.ts）随之退役。
    appendProductionOrderConsole(
      { workspace, status, controller, permissions, ports: fulfillmentViewPorts },
      panel,
    );
    workspace.append(panel);
  }
  if (controller && permissions.has('manufacturing-cost:read')) {
    appendProductionCostView({
      workspace,
      status,
      controller,
      permissions,
      ports: fulfillmentViewPorts,
      onListUpdated: () => {
        const shell = workspace.closest<HTMLElement>('.app-shell');
        if (shell) installWorkspaceListTools(shell, { reuseDrawer: true });
      },
    });
  }
  if (controller && (permissions.has('shipment:read') || permissions.has('shipment:request'))) {
    appendShipmentConsole({
      workspace,
      status,
      controller,
      permissions,
      ports: fulfillmentViewPorts,
    });
  }
}
