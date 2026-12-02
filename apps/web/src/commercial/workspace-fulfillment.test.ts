import { beforeEach, describe, expect, it, vi } from 'vitest';
import { appendWorkspaceFulfillment } from './workspace-fulfillment';
import { appendShipmentConsole } from './console/shipment-host';
import type { CommercialPermission } from './permissions';

vi.mock('../shared/workspace-list-tools', () => ({ installWorkspaceListTools: vi.fn() }));
vi.mock('./console/production-order-host', () => ({ appendProductionOrderConsole: vi.fn() }));
vi.mock('./production-cost-view', () => ({ appendProductionCostView: vi.fn() }));
vi.mock('./console/shipment-host', () => ({ appendShipmentConsole: vi.fn() }));

const contextOf = (permissions: readonly CommercialPermission[]) => {
  const workspace = {} as HTMLElement;
  const status = {} as HTMLElement;
  return {
    context: {
      workspace,
      status,
      controller: {} as never,
      permissions: new Set<CommercialPermission>(permissions),
    },
    ports: {} as never,
    workspace,
  };
};

describe('shipment workspace access', () => {
  beforeEach(() => {
    vi.mocked(appendShipmentConsole).mockClear();
  });

  it('mounts a request-only workspace without granting shipment ledger access', () => {
    const { context, ports } = contextOf(['shipment:request']);
    appendWorkspaceFulfillment(context, ports);

    expect(appendShipmentConsole).toHaveBeenCalledOnce();
    expect(appendShipmentConsole).toHaveBeenCalledWith(
      expect.objectContaining({ permissions: new Set(['shipment:request']) }),
    );
  });

  it('does not mount a shipment workspace for unrelated permissions', () => {
    const { context, ports } = contextOf(['production:report']);
    appendWorkspaceFulfillment(context, ports);

    expect(appendShipmentConsole).not.toHaveBeenCalled();
  });

  it('continues to mount read-only shipment workspaces', () => {
    const { context, ports } = contextOf(['shipment:read']);
    appendWorkspaceFulfillment(context, ports);

    expect(appendShipmentConsole).toHaveBeenCalledOnce();
  });
});
