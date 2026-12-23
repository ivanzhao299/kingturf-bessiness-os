import { describe, expect, it, vi } from 'vitest';
import type { Actor, ScopeAnchor } from '@kingturf/domain';
import type { Database } from '@kingturf/database';
import type { AuthorizedQuery } from '../src/policy.ts';
import type { DataScope } from '@kingturf/types';
import { PostgresQuoteApprovalTaskRepository } from '../src/quote-approval-task-repositories.ts';
import { quoteApprovalTaskRoutes } from '../src/routes/quote-approval-tasks.ts';
import { dispatchRoutes } from '../src/routes/types.ts';

describe('PostgresQuoteApprovalTaskRepository', () => {
  it('restricts queue to authorized opportunities, exact approval-required states and keyset cursor', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [{ total: '1' }],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            item: { id: 'revision-1', quoteNumber: 'Q-1' },
            cursorId: 'revision-1',
          },
        ],
      });
    const repository = new PostgresQuoteApprovalTaskRepository({ query } as unknown as Database);
    const actor = { companyId: 'company-1', employeeId: 'employee-1' } as Actor;
    const scopes = ['SELF'] as readonly DataScope[];
    const anchors = [] as readonly ScopeAnchor[];
    const page = await repository.list(actor, scopes, anchors, {
      limit: 1,
      cursor: 'revision-anchor',
      query: 'Q-1',
      searchFields: ['id', 'quoteNumber'],
    });

    expect(page).toEqual({
      items: [{ id: 'revision-1', quoteNumber: 'Q-1' }],
      nextCursor: null,
      total: 1,
    });
    const [listSql, listValues] = query.mock.calls[1] as unknown as [string, readonly unknown[]];
    expect(listSql).toContain("r.status IN ('DRAFT','PENDING_APPROVAL')");
    expect(listSql).toContain('spe.approval_required');
    expect(listSql).toContain('cost_sheet_decisions field_decision');
    expect(listSql).toContain("canonical_input->'context'->'fieldProject'->'scope' IS NOT NULL");
    expect(listSql).toContain("'approvalRequired',true");
    expect(listSql).toContain('opportunities o');
    expect(listSql).toContain('ORDER BY r.created_at DESC,r.id DESC');
    expect(listSql).toContain('(r.created_at,r.id)<');
    expect(listSql).toContain('q.quote_number ILIKE');
    expect(listValues).toContain('%Q-1%');
    expect(listValues).toContain('revision-anchor');
    expect(listValues).toContain('employee-1');
  });

  it('fails closed when caller has no data scopes', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ total: '0' }] })
      .mockResolvedValueOnce({ rows: [] });
    const repository = new PostgresQuoteApprovalTaskRepository({ query } as unknown as Database);
    await repository.list({ companyId: 'company-1', employeeId: 'employee-1' }, [], [], {
      limit: 20,
      searchFields: ['id'],
    });
    const [sql] = query.mock.calls[1] as unknown as [string];
    expect(sql).toContain('FALSE');
  });

  it('forwards the public q search parameter as repository query', async () => {
    const list = vi.fn().mockResolvedValue({ items: [], nextCursor: null, total: 0 });
    const actor = { companyId: 'company-1', employeeId: 'employee-1' } as Actor;
    const grant: AuthorizedQuery = {
      context: {
        actor,
        permissions: new Map([
          ['quote:approve', { scopes: ['SELF'] as readonly DataScope[], fields: null }],
        ]),
      },
      scopes: ['SELF'] as readonly DataScope[],
      anchors: [] as readonly ScopeAnchor[],
    };
    const routes = quoteApprovalTaskRoutes({
      repository: { list } as unknown as PostgresQuoteApprovalTaskRepository,
      authorization: grant.context,
      grant,
    });
    await dispatchRoutes(routes, {
      method: 'GET',
      pathname: '/api/v1/quote-approval-tasks',
      query: { limit: '20', q: 'Q-2026' },
    });
    expect(list).toHaveBeenCalledWith(
      actor,
      ['SELF'],
      [],
      expect.objectContaining({ limit: 20, query: 'Q-2026' }),
    );
  });

  it('returns only minimal task fields without quote:read and limits query search to visible fields', async () => {
    const list = vi.fn().mockResolvedValue({
      items: [
        {
          id: 'revision-1',
          quoteNumber: 'Q-1',
          revision: 3,
          status: 'PENDING_APPROVAL',
          customerName: 'Private customer',
          opportunityName: 'Private opportunity',
          total: '9000.00',
        },
      ],
      nextCursor: null,
      total: 1,
    });
    const actor = { companyId: 'company-1', employeeId: 'employee-1' } as Actor;
    const grant: AuthorizedQuery = {
      context: {
        actor,
        permissions: new Map([
          ['quote:approve', { scopes: ['SELF'] as readonly DataScope[], fields: null }],
        ]),
      },
      scopes: ['SELF'] as readonly DataScope[],
      anchors: [] as readonly ScopeAnchor[],
    };
    const response = await dispatchRoutes(
      quoteApprovalTaskRoutes({
        repository: { list } as unknown as PostgresQuoteApprovalTaskRepository,
        authorization: grant.context,
        grant,
      }),
      {
        method: 'GET',
        pathname: '/api/v1/quote-approval-tasks',
        query: { limit: '20', q: 'Q-1', view: 'summary' },
      },
    );

    if (!response) throw new Error('quote approval task route did not respond');
    expect(response.statusCode).toBe(200);
    const body = response.body as { items: readonly Record<string, unknown>[]; total: number };
    expect(body).toMatchObject({
      items: [{ id: 'revision-1', quoteNumber: 'Q-1', revision: 3, status: 'PENDING_APPROVAL' }],
      total: 1,
    });
    expect(body.items[0]).not.toHaveProperty('customerName');
    expect(body.items[0]).not.toHaveProperty('opportunityName');
    expect(body.items[0]).not.toHaveProperty('total');
    expect(list).toHaveBeenCalledWith(
      actor,
      ['SELF'],
      [],
      expect.objectContaining({ view: 'summary', searchFields: ['id', 'quoteNumber'] }),
    );
  });

  it('keeps summary projection narrow even when quote:read is granted and rejects unknown view', async () => {
    const task = {
      id: 'revision-1',
      quoteNumber: 'Q-1',
      revision: 3,
      status: 'PENDING_APPROVAL',
      customerName: 'Customer',
      opportunityName: 'Opportunity',
      total: '9000.00',
    };
    const list = vi.fn().mockResolvedValue({ items: [task], nextCursor: null, total: 1 });
    const actor = { companyId: 'company-1', employeeId: 'employee-1' } as Actor;
    const grant: AuthorizedQuery = {
      context: {
        actor,
        permissions: new Map([
          ['quote:approve', { scopes: ['COMPANY'] as readonly DataScope[], fields: null }],
          ['quote:read', { scopes: ['COMPANY'] as readonly DataScope[], fields: null }],
        ]),
      },
      scopes: ['COMPANY'] as readonly DataScope[],
      anchors: [],
    };
    const routes = quoteApprovalTaskRoutes({
      repository: { list } as unknown as PostgresQuoteApprovalTaskRepository,
      authorization: grant.context,
      grant,
    });
    const response = await dispatchRoutes(routes, {
      method: 'GET',
      pathname: '/api/v1/quote-approval-tasks',
      query: { view: 'summary' },
    });
    if (!response) throw new Error('quote approval task route did not respond');
    const body = response.body as { items: readonly Record<string, unknown>[] };
    expect(body.items).toEqual([
      { id: 'revision-1', quoteNumber: 'Q-1', revision: 3, status: 'PENDING_APPROVAL' },
    ]);
    expect(list).toHaveBeenCalledWith(
      actor,
      ['COMPANY'],
      [],
      expect.objectContaining({ view: 'summary', searchFields: ['id', 'quoteNumber'] }),
    );
    await expect(
      dispatchRoutes(routes, {
        method: 'GET',
        pathname: '/api/v1/quote-approval-tasks',
        query: { view: 'wide' },
      }),
    ).rejects.toThrow(/view must be summary or detail/u);
  });

  it('intersects approval and quote read field scopes without widening either', async () => {
    const list = vi.fn().mockResolvedValue({
      items: [{ id: 'revision-1', quoteNumber: 'Q-1', revision: 3, status: 'DRAFT', total: '2' }],
      nextCursor: null,
      total: 1,
    });
    const actor = { companyId: 'company-1', employeeId: 'employee-1' } as Actor;
    const grant: AuthorizedQuery = {
      context: {
        actor,
        permissions: new Map([
          [
            'quote:approve',
            { scopes: ['SELF'] as readonly DataScope[], fields: ['quoteNumber', 'status'] },
          ],
          [
            'quote:read',
            { scopes: ['SELF'] as readonly DataScope[], fields: ['quoteNumber', 'revision'] },
          ],
        ]),
      },
      scopes: ['SELF'] as readonly DataScope[],
      anchors: [] as readonly ScopeAnchor[],
    };
    const response = await dispatchRoutes(
      quoteApprovalTaskRoutes({
        repository: { list } as unknown as PostgresQuoteApprovalTaskRepository,
        authorization: grant.context,
        grant,
      }),
      { method: 'GET', pathname: '/api/v1/quote-approval-tasks', query: { limit: '20' } },
    );

    if (!response) throw new Error('quote approval task route did not respond');
    const body = response.body as { items: readonly Record<string, unknown>[] };
    expect(body.items).toEqual([{ id: 'revision-1', quoteNumber: 'Q-1' }]);
    expect(list).toHaveBeenCalledWith(
      actor,
      ['SELF'],
      [],
      expect.objectContaining({ searchFields: ['id', 'quoteNumber'] }),
    );
  });

  it('preserves the existing full task DTO for an approver who also has unrestricted quote read', async () => {
    const task = {
      id: 'revision-1',
      quoteNumber: 'Q-1',
      revision: 3,
      status: 'PENDING_APPROVAL',
      customerName: 'Customer',
      opportunityName: 'Opportunity',
      total: '9000.00',
    };
    const list = vi.fn().mockResolvedValue({ items: [task], nextCursor: null, total: 1 });
    const actor = { companyId: 'company-1', employeeId: 'employee-1' } as Actor;
    const grant: AuthorizedQuery = {
      context: {
        actor,
        permissions: new Map([
          ['quote:approve', { scopes: ['SELF'] as readonly DataScope[], fields: null }],
          ['quote:read', { scopes: ['SELF'] as readonly DataScope[], fields: null }],
        ]),
      },
      scopes: ['SELF'] as readonly DataScope[],
      anchors: [] as readonly ScopeAnchor[],
    };
    const response = await dispatchRoutes(
      quoteApprovalTaskRoutes({
        repository: { list } as unknown as PostgresQuoteApprovalTaskRepository,
        authorization: grant.context,
        grant,
      }),
      {
        method: 'GET',
        pathname: '/api/v1/quote-approval-tasks',
        query: { limit: '20', view: 'detail' },
      },
    );

    if (!response) throw new Error('quote approval task route did not respond');
    const body = response.body as { items: readonly Record<string, unknown>[] };
    expect(body.items).toEqual([task]);
    expect(list).toHaveBeenCalledWith(
      actor,
      ['SELF'],
      [],
      expect.objectContaining({ view: 'detail', readScopes: ['SELF'] }),
    );
  });
});
