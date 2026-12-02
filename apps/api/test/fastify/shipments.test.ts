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
  confirmShipment: vi.fn(),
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

const dispatchScope = () => ({
  authorization: {
    actor,
    permissions: new Map([
      ['shipment:dispatch', { scopes: ['COMPANY'], fields: null }],
      ['shipment:read', { scopes: ['COMPANY'], fields: null }],
    ]),
  } as unknown as AuthorizationContext,
  dependencies,
  correlationId: 'shipment-confirm-conflict',
});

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

describe('shipment confirmation allocation conflicts', () => {
  it('maps a late database allocation guard to a business conflict response', async () => {
    repository.confirmShipment.mockRejectedValueOnce(
      Object.assign(new Error('shipment allocations exceed posted issue quantity'), {
        code: 'P0001',
      }),
    );
    const response = await dispatchFastifyRouteGroup(
      {
        method: 'POST',
        pathname: `/api/v1/shipment-releases/${shipment.id}/shipments`,
        headers: { 'x-correlation-id': 'shipment-confirm-conflict' },
        body: {
          shipmentNumber: 'SHIP-CONFLICT',
          warehouseIssueId: '44444444-4444-4444-8444-444444444444',
          quantity: '7',
          carrierName: 'Synthetic carrier',
          trackingNumber: 'SHIP-CONFLICT-TRACK',
          idempotencyKey: 'SHIP-CONFLICT',
        },
      },
      dispatchScope(),
    );
    expect(response?.statusCode).toBe(409);
    expect(response?.body).toMatchObject({
      error: { code: 'conflict', message: '该出库单的可分配数量已被其他运单占用，请刷新后重试。' },
    });
  });
});

describe('shipment route rate limits', () => {
  it('caps bounded source reads at 60/minute before repository access', async () => {
    const listShipmentRequestSources = vi.fn().mockResolvedValue({ items: [], nextCursor: null });
    const listShipmentPage = vi.fn().mockResolvedValue({ items: [], nextCursor: null });
    const scope = {
      authorization: {
        actor: { companyId: tenant, employeeId: 'shipment-source-read-rate-test' },
        permissions: new Map([
          ['shipment:request', { scopes: ['COMPANY'], fields: null }],
          ['shipment:read', { scopes: ['COMPANY'], fields: null }],
        ]),
      } as unknown as AuthorizationContext,
      dependencies: {
        shipments: { listShipmentRequestSources, listShipmentPage },
        commercial: {},
      } as unknown as ApiDependencies,
      correlationId: 'shipment-source-rate-limit',
    };
    const request = {
      method: 'GET',
      pathname: '/api/v1/shipment-request-sources',
      headers: { 'x-correlation-id': scope.correlationId },
    } as ApiRequest;

    for (let attempt = 0; attempt < 60; attempt++)
      expect((await dispatchFastifyRouteGroup(request, scope))?.statusCode).toBe(200);
    const limited = await dispatchFastifyRouteGroup(request, scope);

    expect(limited?.statusCode).toBe(429);
    expect(listShipmentRequestSources).toHaveBeenCalledTimes(60);
    const list = await dispatchFastifyRouteGroup(
      { ...request, pathname: '/api/v1/shipment-releases', query: { limit: '10' } },
      scope,
    );
    expect(list?.statusCode).toBe(200);
    expect(listShipmentPage).toHaveBeenCalledOnce();
  }, 20_000);

  it('caps warehouse issue writes at 30/minute before repository access', async () => {
    const createWarehouseIssue = vi.fn().mockResolvedValue({ id: shipment.id, version: 1 });
    const scope = {
      authorization: {
        actor: { companyId: tenant, employeeId: 'warehouse-issue-rate-test' },
        permissions: new Map([
          ['warehouse:issue', { scopes: ['COMPANY'], fields: null }],
          ['shipment:read', { scopes: ['COMPANY'], fields: null }],
        ]),
      } as unknown as AuthorizationContext,
      dependencies: {
        shipments: { createWarehouseIssue },
        commercial: {},
      } as unknown as ApiDependencies,
      correlationId: 'warehouse-issue-rate-limit',
    };
    const request = {
      method: 'POST',
      pathname: '/api/v1/warehouse-issues',
      headers: { 'x-correlation-id': scope.correlationId },
      body: {
        issueNumber: 'ISSUE-RATE-TEST',
        releaseRequestId: shipment.id,
        locationId: '44444444-4444-4444-8444-444444444444',
        reason: 'rate limit contract',
        idempotencyKey: 'ISSUE-RATE-TEST',
      },
    } as ApiRequest;

    for (let attempt = 0; attempt < 30; attempt++)
      expect((await dispatchFastifyRouteGroup(request, scope))?.statusCode).toBe(200);
    const limited = await dispatchFastifyRouteGroup(request, scope);

    expect(limited?.statusCode).toBe(429);
    expect(createWarehouseIssue).toHaveBeenCalledTimes(30);
  }, 20_000);
});
