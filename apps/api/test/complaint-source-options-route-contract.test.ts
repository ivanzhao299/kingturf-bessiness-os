import { describe, expect, it, vi } from 'vitest';
import { type AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import { buildApp, type ApiDependencies } from '../src/app.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
const actorId = '22222222-2222-4222-8222-222222222222';
const anchorId = '33333333-3333-4333-8333-333333333333';
const shipmentId = '44444444-4444-4444-8444-444444444444';
const contextActor = { companyId: tenantId, employeeId: actorId };
const anchors = [{ scope: 'TEAM', organizationId: anchorId }] as const;
type Grant = NonNullable<ReturnType<AuthorizationContext['permissions']['get']>>;
const grant: Grant = { scopes: ['TEAM'], fields: null };
const source = {
  shipmentId,
  shipmentNumber: 'SHIP-DELIVERED-1',
  salesOrderId: '55555555-5555-4555-8555-555555555555',
  salesOrderNumber: 'SO-1',
  customerId: '66666666-6666-4666-8666-666666666666',
  customerName: 'Synthetic customer',
  inventoryLotId: '77777777-7777-4777-8777-777777777777',
  lotNumber: 'LOT-1',
  rollNumber: 'ROLL-1',
  deliveredAt: '2026-12-02T10:00:00Z',
};
const inspection = {
  qualityInspectionId: '88888888-8888-4888-8888-888888888888',
  qualityInspectionNumber: 'QI-ROLL-1',
};

function fixture(permissions: readonly (readonly [PermissionKey, Grant])[]) {
  const authorization: AuthorizationContext = {
    actor: contextActor,
    permissions: new Map(permissions),
    scopeAnchors: new Map(permissions.map(([capability]) => [capability, anchors])),
  };
  const repository = {
    listSourceOptions: vi.fn((_context: unknown, includeInspection: boolean) =>
      Promise.resolve([includeInspection ? { ...source, ...inspection } : source]),
    ),
    listCustomerOptions: vi
      .fn()
      .mockResolvedValue([
        { id: source.customerId, customerNumber: 'C-1', name: source.customerName },
      ]),
  };
  const app = buildApp({
    auth: {
      authenticate: vi.fn().mockResolvedValue(authorization),
    } as unknown as ApiDependencies['auth'],
    employees: {} as ApiDependencies['employees'],
    organizations: {} as ApiDependencies['organizations'],
    complaints: repository as unknown as NonNullable<ApiDependencies['complaints']>,
  });
  return { app, repository };
}

describe('complaint source options route', () => {
  it('returns the minimum delivered-source projection under the complaint:create grant', async () => {
    const { app, repository } = fixture([['complaint:create', grant]]);
    const response = await app.dispatch({
      method: 'GET',
      pathname: '/api/v1/complaint-source-options',
      headers: { authorization: 'Bearer fixture' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ items: [{ ...source, ...inspection }] });
    expect(repository.listSourceOptions).toHaveBeenCalledExactlyOnceWith(
      { actor: contextActor, scopes: ['TEAM'], anchors },
      true,
    );
  });

  it('omits the inspection reference from scoped registrars without that field grant', async () => {
    const { app, repository } = fixture([
      ['complaint:create', { ...grant, fields: ['customerId', 'shipmentId'] }],
    ]);
    const response = await app.dispatch({
      method: 'GET',
      pathname: '/api/v1/complaint-source-options',
      headers: { authorization: 'Bearer fixture' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ items: [source] });
    expect(repository.listSourceOptions).toHaveBeenCalledExactlyOnceWith(
      { actor: contextActor, scopes: ['TEAM'], anchors },
      false,
    );
  });

  it('does not expose sources to a complaint reader without create authority', async () => {
    const { app, repository } = fixture([['complaint:read', grant]]);
    const response = await app.dispatch({
      method: 'GET',
      pathname: '/api/v1/complaint-source-options',
      headers: { authorization: 'Bearer fixture' },
    });
    expect(response.statusCode).toBe(403);
    expect(repository.listSourceOptions).not.toHaveBeenCalled();
    expect(repository.listCustomerOptions).not.toHaveBeenCalled();
  });

  it('returns minimal customer identities to complaint registrars without customer-detail authority', async () => {
    const { app, repository } = fixture([['complaint:create', grant]]);
    const response = await app.dispatch({
      method: 'GET',
      pathname: '/api/v1/complaint-customer-options',
      headers: { authorization: 'Bearer fixture' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({
      items: [{ id: source.customerId, customerNumber: 'C-1', name: source.customerName }],
    });
    expect(repository.listCustomerOptions).toHaveBeenCalledExactlyOnceWith({
      actor: contextActor,
      scopes: ['TEAM'],
      anchors,
    });
  });
});
