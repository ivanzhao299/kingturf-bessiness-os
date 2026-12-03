import { describe, expect, it, vi } from 'vitest';
import type { AuthorizationContext } from '@kingturf/domain';
import type { ApiRequest } from '../../src/api-types.ts';
import { integer, permittedDto, string, uuid } from '../../src/app-values.ts';
import { authorizeQuery } from '../../src/policy.ts';
import { capaWorkRoutes } from '../../src/routes/capa-work.ts';
import { dispatchRoutes } from '../../src/routes/types.ts';

const ncrId = '22222222-2222-4222-8222-222222222222';
const row = {
  id: ncrId,
  ncrNumber: 'NCR-2026-001',
  state: 'ACTIONS_IN_PROGRESS',
  complaintVersion: 4,
  severity: 'MAJOR',
  targetAt: '2026-12-15T00:00:00Z',
  complaint: { id: '33333333-3333-4333-8333-333333333333', version: 4, severity: 'MAJOR' },
  ncr: { id: ncrId, state: 'DISPOSITIONED', version: 4, ncrNumber: 'NCR-2026-001' },
  capa: {
    id: '44444444-4444-4444-8444-444444444444',
    capaNumber: 'CAPA-2026-001',
    state: 'ACTIONS_IN_PROGRESS',
    version: 2,
    ownerId: 'employee-1',
    targetAt: '2026-12-15T00:00:00Z',
  },
};

function scopeFor(fields: readonly string[] | null, manage = false) {
  const permissions = new Map([
    ['capa:read', { scopes: ['COMPANY'], fields }],
    ...(manage ? [['capa:manage', { scopes: ['COMPANY'], fields }] as const] : []),
  ]);
  const repository = {
    listCapaWork: vi.fn().mockResolvedValue({ items: [row], nextCursor: null }),
    getCapaWork: vi.fn().mockResolvedValue(row),
  };
  const authorization = {
    actor: { companyId: '11111111-1111-4111-8111-111111111111', employeeId: 'employee-1' },
    permissions,
  } as unknown as AuthorizationContext;
  return {
    repository,
    routes: capaWorkRoutes({
      repository,
      authorization,
      authorize: (capability) => authorizeQuery(authorization, capability),
      permittedDto,
      parsers: { string, uuid, integer },
    }),
  };
}

const requestFor = (overrides: Partial<ApiRequest> = {}): ApiRequest => ({
  method: 'GET',
  pathname: '/api/v1/capa-work',
  ...overrides,
});

describe('CAPA work queue Fastify bridge', () => {
  it('requires capa:read only, keeps list projection narrow, and forwards stable paging inputs', async () => {
    const { repository, routes } = scopeFor(null);
    const response = await dispatchRoutes(
      routes,
      requestFor({ query: { query: 'NCR-2026', limit: '25' } }),
    );
    expect(response?.statusCode).toBe(200);
    expect(response?.body).toEqual({ items: [row], nextCursor: null });
    expect(repository.listCapaWork.mock.calls[0]?.[0]).toEqual({ query: 'NCR-2026', limit: 25 });
    expect(repository.listCapaWork.mock.calls[0]?.[1]).toMatchObject({ scopes: ['COMPANY'] });
    expect(repository.listCapaWork.mock.calls[0]?.[2]).toBeUndefined();
  });

  it('applies capa:read field allowlist to each nested projection', async () => {
    const { routes } = scopeFor(['id', 'ncrNumber', 'capa']);
    const response = await dispatchRoutes(routes, requestFor());
    expect((response?.body as { items: Record<string, unknown>[] }).items[0]).toEqual({
      id: ncrId,
      ncrNumber: 'NCR-2026-001',
      capa: { id: row.capa.id },
    });
  });

  it('uses manage scope only when granted, and validates details/limits', async () => {
    const { repository, routes } = scopeFor(null, true);
    const detail = await dispatchRoutes(
      routes,
      requestFor({ pathname: `/api/v1/capa-work/${ncrId}` }),
    );
    expect(detail?.statusCode).toBe(200);
    expect(repository.getCapaWork).toHaveBeenCalledWith(
      ncrId,
      expect.objectContaining({ scopes: ['COMPANY'] }),
      expect.objectContaining({ scopes: ['COMPANY'] }),
    );

    await expect(dispatchRoutes(routes, requestFor({ query: { limit: '101' } }))).rejects.toThrow();
    await expect(
      dispatchRoutes(routes, requestFor({ query: { query: 'x'.repeat(101) } })),
    ).rejects.toThrow('query exceeds 100 characters');
  });
});
