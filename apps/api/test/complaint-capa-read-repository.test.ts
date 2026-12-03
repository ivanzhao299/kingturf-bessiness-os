import { describe, expect, it, vi } from 'vitest';
import type { Actor } from '@kingturf/domain';
import { PostgresCapaWorkReadRepository } from '../src/complaint-capa-read-repository.ts';

const companyId = '11111111-1111-4111-8111-111111111111';
const actor = { companyId, employeeId: 'employee-1' } as Actor;
const teamAnchor = {
  scope: 'TEAM' as const,
  organizationId: '22222222-2222-4222-8222-222222222222',
};

describe('CAPA work repository parameter boundaries', () => {
  it('binds request filters, cursor, limit, and separate read/manage anchors to fixed slots', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const repository = new PostgresCapaWorkReadRepository({
      query,
    } as unknown as ConstructorParameters<typeof PostgresCapaWorkReadRepository>[0]);
    const readContext = { actor, scopes: ['TEAM'] as const, anchors: [teamAnchor] };
    const manageContext = { actor, scopes: ['TEAM'] as const, anchors: [teamAnchor] };
    const hostileSearch = `NCR%' OR 1=1 --`;
    const cursor = '33333333-3333-4333-8333-333333333333';

    await repository.listCapaWork(
      { query: hostileSearch, ncrId: cursor, cursor, limit: 25 },
      readContext,
      manageContext,
    );

    const [sql, values] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toContain(hostileSearch);
    expect(sql).toContain('$2::text');
    expect(sql).toContain('$3::uuid');
    expect(sql).toContain('$4::integer');
    expect(sql).toContain('$5::uuid');
    expect(sql).toContain('$7::boolean');
    expect(sql).toContain('cp.id IS NOT NULL AND (EXISTS');
    expect(sql).toContain('cp.id IS NULL AND ns.state=');
    expect(values).toEqual([
      companyId,
      hostileSearch,
      cursor,
      26,
      cursor,
      false,
      true,
      teamAnchor.organizationId,
      teamAnchor.organizationId,
    ]);
  });

  it('binds absent filters as null and keeps detail-only action queries behind a boolean slot', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const repository = new PostgresCapaWorkReadRepository({
      query,
    } as unknown as ConstructorParameters<typeof PostgresCapaWorkReadRepository>[0]);
    const context = { actor, scopes: ['COMPANY'] as const, anchors: [] };

    await repository.getCapaWork('44444444-4444-4444-8444-444444444444', context);

    const [sql, values] = query.mock.calls[0] as [string, unknown[]];
    expect(values.slice(0, 7)).toEqual([
      companyId,
      null,
      '44444444-4444-4444-8444-444444444444',
      2,
      null,
      true,
      false,
    ]);
    expect(sql).toContain('CASE WHEN $6::boolean THEN jsonb_build_object(');
    expect(sql).toContain('FROM capa_actions a');
    expect(sql).toContain('FROM capa_verifications v');
  });
});
