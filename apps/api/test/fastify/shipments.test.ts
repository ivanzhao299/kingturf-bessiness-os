import { describe, expect, it, vi } from 'vitest';
import type { AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiRequest } from '../../src/api-types.ts';
import type { ApiDependencies } from '../../src/app.ts';
import { dispatchFastifyRouteGroup } from '../../src/routes/fastify/registry.ts';

const tenant = '11111111-1111-4111-8111-111111111111';
const actor = { companyId: tenant, employeeId: '22222222-2222-4222-8222-222222222222' };
const shipment = {
  id: '33333333-3333-4333-8333-333333333333',
  request_number: 'REL-1',
  orderNumber: 'SO-1',
  productionOrderNumber: 'WO-1',
  lotNumber: 'LOT-1',
  state: 'READY',
};
const repository = {
  listShipmentPage: vi.fn().mockResolvedValue({ items: [shipment], nextCursor: null }),
  shipmentCounts: vi.fn().mockResolvedValue({ READY: 1 }),
};
const dependencies = { shipments: repository, commercial: {} } as unknown as ApiDependencies;
const request = (query: Record<string, string> = {}): ApiRequest => ({
  method: 'GET',
  pathname: '/api/v1/shipment-releases',
  headers: { 'x-correlation-id': 'shipment-field-permission' },
  query,
});
const scope = (fields: readonly string[] | null) => {
  const permissions = new Map<
    PermissionKey,
    { scopes: readonly ['COMPANY']; fields: readonly string[] | null }
  >([['shipment:read', { scopes: ['COMPANY'], fields }]]);
  return {
    authorization: { actor, permissions } as unknown as AuthorizationContext,
    dependencies,
    correlationId: 'shipment-field-permission',
  };
};

describe('shipment field permissions on Fastify reads', () => {
  it('blocks state and search filters when their fields are outside the grant', async () => {
    const response = await dispatchFastifyRouteGroup(
      request({ state: 'READY' }),
      scope(['request_number']),
    );
    expect(response?.statusCode).toBe(403);
    expect(repository.listShipmentPage).not.toHaveBeenCalled();

    const search = await dispatchFastifyRouteGroup(
      request({ query: 'SO-1' }),
      scope(['request_number']),
    );
    expect(search?.statusCode).toBe(403);
    expect(repository.listShipmentPage).not.toHaveBeenCalled();
  });

  it('projects list rows to fields explicitly granted', async () => {
    const response = await dispatchFastifyRouteGroup(
      request({ limit: '10' }),
      scope(['request_number', 'state']),
    );
    expect(response?.statusCode).toBe(200);
    expect(response?.body).toMatchObject({
      items: [{ id: shipment.id, request_number: shipment.request_number, state: shipment.state }],
      nextCursor: null,
    });
    expect((response?.body as { items: Record<string, unknown>[] }).items[0]).not.toHaveProperty(
      'orderNumber',
    );
  });
});
