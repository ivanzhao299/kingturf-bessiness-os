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
});
