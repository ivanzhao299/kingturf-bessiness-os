import { describe, expect, it, vi } from 'vitest';
import type { Actor, ScopeAnchor } from '@kingturf/domain';
import type { DataScope, JsonObject } from '@kingturf/types';
import type { QtcDb } from '../src/qtc-write-support.ts';
import { PostgresQuoteToCashRepository } from '../src/qtc-repositories.ts';

describe('credit decision quote label projection', () => {
  it('joins only the linked same-tenant quote number and revision under credit read', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        {
          item: {
            id: 'decision-1',
            quote_revision_id: 'revision-1',
            quoteNumber: 'Q-T1-001',
            quoteRevision: 3,
          } satisfies JsonObject,
        },
      ],
    });
    const db = { query, transaction: vi.fn() } as unknown as QtcDb;
    const repository = new PostgresQuoteToCashRepository(db);
    const actor = {
      companyId: 'tenant-1',
      employeeId: 'employee-1',
      organizationId: null,
      departmentId: null,
      regionId: null,
      role: 'credit-approver',
    } as Actor;
    const rows = await repository.list('credit', {
      actor,
      scopes: ['COMPANY'] as readonly DataScope[],
      anchors: [] as readonly ScopeAnchor[],
    });

    expect(rows).toEqual([
      {
        id: 'decision-1',
        quote_revision_id: 'revision-1',
        quoteNumber: 'Q-T1-001',
        quoteRevision: 3,
      },
    ]);
    const [sql] = query.mock.calls[0] as [string, readonly unknown[]];
    expect(sql).toContain('LEFT JOIN quote_revisions qr ON qr.id=d.quote_revision_id');
    expect(sql).toContain('LEFT JOIN quotes q ON q.id=qr.quote_id');
    expect(sql).toContain("'quoteNumber',q.quote_number,'quoteRevision',qr.revision");
    expect(sql).not.toContain('to_jsonb(q)');
  });
});
