import { describe, expect, it, vi } from 'vitest';
import type { AuthorizationContext } from '@kingturf/domain';
import type { ApiDependencies } from '../../src/app.ts';
import type { ApiRequest } from '../../src/api-types.ts';
import { dispatchFastifyRouteGroup } from '../../src/routes/fastify/registry.ts';

const revisionId = '33333333-3333-4333-8333-333333333333';
const printPayload = {
  quoteNumber: 'Q-2026-001',
  revision: 2,
  status: 'ISSUED' as const,
  issuedAt: '2026-12-21T07:00:00.000Z',
  validUntil: '2026-12-31T15:59:59.000Z',
  currency: 'CNY',
  subtotal: '1000.500000',
  discount: '50.250000',
  total: '950.250000',
  lines: [
    {
      description: '草坪系统',
      quantity: '10.5',
      unitCode: 'M2',
      unitPrice: '95.285714',
      total: '1000.500000',
    },
  ],
  fieldProject: false,
};
const fields = Object.keys(printPayload);

const scope = (
  readFields: readonly string[] | null,
  findIssuedQuoteCustomerPrint = vi.fn().mockResolvedValue(printPayload),
) => ({
  authorization: {
    actor: { companyId: '11111111-1111-4111-8111-111111111111', employeeId: 'employee-1' },
    permissions: new Map([['quote:read', { scopes: ['COMPANY'], fields: readFields }]]),
  } as unknown as AuthorizationContext,
  dependencies: {
    commercial: { findIssuedQuoteCustomerPrint },
  } as unknown as ApiDependencies,
  correlationId: 'corr-print-1',
});

const request = (path = `/api/v1/quotes/${revisionId}/customer-print`): ApiRequest => ({
  method: 'GET',
  pathname: path,
});

describe('quote customer print route', () => {
  it('returns the narrow customer projection from the selected revision', async () => {
    const find = vi.fn().mockResolvedValue(printPayload);
    const current = scope(null, find);
    const response = await dispatchFastifyRouteGroup(request(), current);
    expect(response?.statusCode).toBe(200);
    expect(response?.body).toEqual(printPayload);
    expect(find).toHaveBeenCalledWith(revisionId, current.authorization.actor, ['COMPANY'], []);
  });

  it('denies print when field authorization omits any required customer field', async () => {
    const find = vi.fn();
    const response = await dispatchFastifyRouteGroup(
      request(),
      scope(
        fields.filter((field) => field !== 'total'),
        find,
      ),
    );
    expect(response?.statusCode).toBe(403);
    expect(find).not.toHaveBeenCalled();
  });

  it('returns not found for an unissued or out-of-scope revision', async () => {
    const response = await dispatchFastifyRouteGroup(
      request(),
      scope(null, vi.fn().mockResolvedValue(null)),
    );
    expect(response?.statusCode).toBe(404);
  });
});
