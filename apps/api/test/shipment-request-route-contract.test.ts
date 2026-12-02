import { describe, expect, it, vi } from 'vitest';
import { type AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import { buildApp, type ApiDependencies } from '../src/app.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
const actorId = '22222222-2222-4222-8222-222222222222';
const lineId = '33333333-3333-4333-8333-333333333333';
const rollId = '44444444-4444-4444-8444-444444444444';
const correlationId = '55555555-5555-4555-8555-555555555555';
const actor = { companyId: tenantId, employeeId: actorId };
const anchors = [{ scope: 'COMPANY', organizationId: tenantId }] as const;
type Grant = NonNullable<ReturnType<AuthorizationContext['permissions']['get']>>;
const grant: Grant = { scopes: ['COMPANY'], fields: null };
const context: AuthorizationContext = {
  actor,
  permissions: new Map<PermissionKey, Grant>([
    ['shipment:request', grant],
    ['shipment:read', grant],
  ]),
  scopeAnchors: new Map([
    ['shipment:request', anchors],
    ['shipment:read', anchors],
  ]),
};
const result = { id: '66666666-6666-4666-8666-666666666666', version: 1 };

function fixture() {
  const repository = { requestForRoll: vi.fn().mockResolvedValue(result) };
  const app = buildApp({
    auth: {
      authenticate: vi.fn().mockResolvedValue(context),
    } as unknown as ApiDependencies['auth'],
    employees: {} as ApiDependencies['employees'],
    organizations: {} as ApiDependencies['organizations'],
    shipments: repository as unknown as NonNullable<ApiDependencies['shipments']>,
  });
  const dispatch = (body: unknown) =>
    app.dispatch({
      method: 'POST',
      pathname: '/api/v1/shipment-releases',
      body,
      headers: {
        authorization: 'Bearer fixture',
        'x-correlation-id': correlationId,
      },
    });
  return { app, repository, dispatch };
}

describe('D7 shipment request route contract', () => {
  it('binds a request to the selected order line and production roll', async () => {
    const f = fixture();
    const input = {
      requestNumber: 'SHIP-REQUEST-1',
      salesOrderLineId: lineId,
      productionRollId: rollId,
      reason: 'Ship the allocated finished roll',
      idempotencyKey: 'SHIP-REQUEST-KEY-1',
    };
    const response = await f.dispatch(input);
    expect(response.statusCode).toBe(201);
    expect(response.body).toEqual(result);
    expect(f.repository.requestForRoll).toHaveBeenCalledExactlyOnceWith(
      input,
      { actor, scopes: ['COMPANY'], anchors },
      correlationId,
    );
  });

  it('rejects the historical caller-supplied quantity/lot payload before repository writes', async () => {
    const f = fixture();
    const response = await f.dispatch({
      requestNumber: 'SHIP-REQUEST-LEGACY',
      salesOrderId: tenantId,
      productionOrderId: actorId,
      finishedLotId: rollId,
      requestedQuantity: '1',
      requiredPaymentAmount: '0',
      reason: 'Legacy payload without persisted line allocation',
      idempotencyKey: 'SHIP-REQUEST-LEGACY-KEY',
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).toMatchObject({ error: { code: 'invalid_request' } });
    expect(f.repository.requestForRoll).not.toHaveBeenCalled();
  });
});
