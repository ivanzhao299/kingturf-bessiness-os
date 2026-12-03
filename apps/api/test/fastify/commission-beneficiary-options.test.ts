import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiRequest } from '../../src/api-types.ts';
import type { ApiDependencies } from '../../src/app.ts';
import { dispatchFastifyRouteGroup } from '../../src/routes/fastify/registry.ts';

const tenant = '11111111-1111-4111-8111-111111111111';
const option = {
  id: '22222222-2222-4222-8222-222222222222',
  employeeNumber: 'BEN-001',
  displayName: 'Beneficiary One',
};
const repository = {
  listBeneficiaryOptions: vi.fn().mockResolvedValue({
    items: [option],
    nextCursor: null,
    hasMore: false,
  }),
};
const dependencies = {
  commissions: repository,
  commercial: {},
} as unknown as ApiDependencies;
const request = (query: Record<string, string> = {}): ApiRequest => ({
  method: 'GET',
  pathname: '/api/v1/commission-beneficiary-options',
  headers: { 'x-correlation-id': 'commission-beneficiary-rate-limit' },
  query,
});
const scopeFor = (employeeId: string) => ({
  authorization: {
    actor: { companyId: tenant, employeeId },
    permissions: new Map<PermissionKey, { scopes: readonly ['COMPANY']; fields: null }>([
      ['commission:accrue', { scopes: ['COMPANY'], fields: null }],
    ]),
  } as unknown as AuthorizationContext,
  dependencies,
  correlationId: 'commission-beneficiary-rate-limit',
});

describe('commission beneficiary options Fastify HTTP rate limits', () => {
  it('caps one employee at 120 requests/minute and keeps another employee in an independent bucket', async () => {
    const firstActor = scopeFor(`commission-picker-rate-${randomUUID()}`);
    let last: Awaited<ReturnType<typeof dispatchFastifyRouteGroup>> = null;
    for (let attempt = 0; attempt < 121; attempt++)
      last = await dispatchFastifyRouteGroup(request(), firstActor);

    expect(last?.statusCode).toBe(429);
    expect(Number(last?.headers?.['retry-after'])).toBeGreaterThan(0);
    expect(Number(last?.headers?.['retry-after'])).toBeLessThanOrEqual(60);
    expect(last?.body).toMatchObject({
      error: { code: 'rate_limited', correlationId: firstActor.correlationId },
    });
    expect(repository.listBeneficiaryOptions).toHaveBeenCalledTimes(120);

    const secondActor = scopeFor(`commission-picker-rate-${randomUUID()}`);
    const independent = await dispatchFastifyRouteGroup(request(), secondActor);
    expect(independent?.statusCode).toBe(200);
    expect(independent?.body).toEqual({ items: [option], nextCursor: null, hasMore: false });
    expect(repository.listBeneficiaryOptions).toHaveBeenCalledTimes(121);
  });
});
