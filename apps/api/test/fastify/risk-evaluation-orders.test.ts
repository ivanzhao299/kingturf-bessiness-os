import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { PermissionKey } from '@kingturf/types';
import type { ApiDependencies } from '../../src/app.ts';
import { dispatchFastifyRouteGroup } from '../../src/routes/fastify/registry.ts';

it('authorizes risk order options by evaluation and returns only order identities', async () => {
  const actor = { companyId: randomUUID(), employeeId: randomUUID() };
  const order = { id: randomUUID(), orderNumber: 'SO-ELIGIBLE' };
  const listEvaluationOrderOptions = vi.fn().mockResolvedValue({
    items: [{ ...order, customerName: 'Customer private field' }],
    hasMore: false,
  });
  const dependencies = {
    risks: { listEvaluationOrderOptions },
    commercial: {},
  } as unknown as ApiDependencies;
  const request = {
    method: 'GET' as const,
    pathname: '/api/v1/risk-evaluation-order-options',
    headers: {},
    query: { query: ' SO-ELIGIBLE ' },
  };
  const dispatch = (capability: PermissionKey) =>
    dispatchFastifyRouteGroup(request, {
      authorization: {
        actor,
        permissions: new Map([[capability, { scopes: ['SELF'], fields: null }]]),
      },
      dependencies,
      correlationId: randomUUID(),
    });
  expect((await dispatch('sales-order:read'))?.statusCode).toBe(403);
  expect(listEvaluationOrderOptions).not.toHaveBeenCalled();
  const allowed = await dispatch('risk:evaluate');
  expect(allowed?.statusCode).toBe(200);
  expect(allowed?.body).toEqual({ items: [order], hasMore: false });
  expect(listEvaluationOrderOptions).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ actor, scopes: ['SELF'] }),
    'SO-ELIGIBLE',
    25,
  );
});
