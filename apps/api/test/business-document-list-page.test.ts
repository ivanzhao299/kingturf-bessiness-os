import { describe, expect, it, vi } from 'vitest';
import type { AuthorizationContext } from '@kingturf/domain';
import type { PostgresBusinessDocumentRepository } from '../src/business-document-repositories.ts';
import { dispatchRoutes } from '../src/routes/types.ts';
import { businessDocumentListReadRoutes } from '../src/routes/business-document-reads.ts';

const actor = {
  companyId: '11111111-1111-4111-8111-111111111111',
  employeeId: '22222222-2222-4222-8222-222222222222',
};
const document = {
  id: '33333333-3333-4333-8333-333333333333',
  title: 'Private quotation',
  route: 'quotes',
};
type ListPage = PostgresBusinessDocumentRepository['listPage'];
const makeRoutes = (fields: readonly string[] | null, listPage: ListPage) => {
  const list = vi.fn().mockResolvedValue([document]);
  const repository = { list, listPage };
  const authorization = {
    actor,
    permissions: new Map([['business-document:read', { scopes: ['COMPANY'], fields }]]),
  } as unknown as AuthorizationContext;
  return {
    routes: businessDocumentListReadRoutes({
      repository: () => repository,
      authorization,
      grant: { scopes: ['COMPANY'], anchors: [] } as never,
    }),
    list,
  };
};

describe('business documents paginated register', () => {
  it('preserves the legacy envelope while enforcing a read field allowlist on its rows', async () => {
    const listPage = vi.fn<ListPage>();
    const { routes, list } = makeRoutes(['id'], listPage);
    const response = await dispatchRoutes(routes, {
      method: 'GET',
      pathname: '/api/v1/business-documents',
    });
    expect(listPage).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledOnce();
    expect(response?.body).toEqual({ items: [{ id: document.id }] });
  });

  it('validates explicit page queries and never searches a hidden title field', async () => {
    const listPage = vi.fn<ListPage>().mockResolvedValue({
      items: [document],
      nextCursor: null,
      total: 17,
    });
    const { routes, list } = makeRoutes(['id'], listPage);
    const response = await dispatchRoutes(routes, {
      method: 'GET',
      pathname: '/api/v1/business-documents',
      query: { route: 'quotes', limit: '8', q: 'Private' },
    });
    expect(list).not.toHaveBeenCalled();
    expect(listPage).toHaveBeenCalledWith(
      'quotes',
      { actor, scopes: ['COMPANY'] },
      { limit: 8, query: 'Private', searchTitle: false },
    );
    expect(response?.body).toEqual({
      items: [{ id: document.id }],
      nextCursor: null,
      total: 17,
    });
  });

  it('rejects invalid limits before querying the repository', async () => {
    const listPage = vi.fn<ListPage>();
    const { routes } = makeRoutes(null, listPage);
    await expect(
      dispatchRoutes(routes, {
        method: 'GET',
        pathname: '/api/v1/business-documents',
        query: { limit: '101' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(listPage).not.toHaveBeenCalled();
  });
});
