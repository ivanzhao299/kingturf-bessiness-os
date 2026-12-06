import { describe, expect, it, vi } from 'vitest';
import type { Database, SqlClient } from '@kingturf/database';
import { PostgresAuditRepository } from '../src/platform-repositories.js';
import {
  PostgresEmployeeRepository,
  PostgresOrganizationRepository,
  PostgresSecurityStore,
} from '../src/repositories.js';

describe('PostgreSQL audit scope predicates', () => {
  it('uses explicit typed anchors instead of the actor-relative scope and keeps list parameters ordered', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    const repository = new PostgresAuditRepository({ query } as unknown as Database);

    await repository.list(
      'company',
      { action: 'entry.create', limit: 7 },
      ['SELF', 'TEAM'],
      'actor',
      [{ scope: 'TEAM', organizationId: 'anchor' }],
    );

    const [sql, values] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toContain("organization_type='TEAM' AND typed_anchor");
    expect(sql).toContain("explicit_anchor.organization_type='TEAM'");
    expect(sql).toContain('explicit_anchor.owner_organization_id=a.organization_id');
    expect(values).toEqual(['company', 'actor', 'actor', 'anchor', 'entry.create', 8]);
  });

  it('lets a null explicit typed anchor suppress implicit resolution and preserves find ordering', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    const repository = new PostgresAuditRepository({ query } as unknown as Database);

    await expect(
      repository.find('event', 'company', ['DEPARTMENT'], 'actor', [
        { scope: 'DEPARTMENT', organizationId: null },
      ]),
    ).resolves.toBeNull();

    const [sql, values] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toContain("organization_type='DEPARTMENT' AND typed_anchor");
    expect(sql).toContain("explicit_anchor.organization_type='DEPARTMENT'");
    expect(values).toEqual(['event', 'company', 'actor', null]);
  });

  it('fails closed when a typed scope has no explicit anchor', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    const repository = new PostgresAuditRepository({ query } as unknown as Database);

    await repository.list('company', {}, ['TEAM', 'DEPARTMENT', 'REGION'], 'actor', []);

    const [sql, values] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('a.organization_id=$1 AND FALSE');
    expect(values).toEqual(['company', 51]);
  });
});

describe('PostgreSQL authorization repositories', () => {
  it('casts custom DataScope arrays to driver-safe text arrays', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [{ employee_id: 'employee', company_id: 'company' }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [{ id: 'session' }], rowCount: 1 }) // successful activity refresh
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const transaction = vi.fn(async (work: (tx: SqlClient) => Promise<unknown>) => work({ query }));
    await new PostgresSecurityStore({ transaction } as unknown as Database).resolveSession(
      'hash',
      new Date(),
      new Date(Date.now() - 60_000),
    );
    expect((query.mock.calls[2] as [string])[0]).toContain('g.data_scopes::text[] data_scopes');
  });
  it('rejects cross-company organization updates before opening a transaction', async () => {
    const query = vi.fn();
    const transaction = vi.fn();
    const repository = new PostgresOrganizationRepository({ query, transaction });
    await expect(
      repository.update(
        'target',
        'company-b',
        { name: 'Adversarial' },
        1,
        { employeeId: 'actor', companyId: 'company-a' },
        '00000000-0000-4000-8000-000000000001',
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(transaction).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('includes DataScope and destination organization ownership in employee updates', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // per-tenant advisory lock
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // no reserved admins in legacy fixture
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }); // update rejected by version/scope
    const transaction = vi.fn(async (work: (tx: SqlClient) => Promise<unknown>) =>
      work({ query } as SqlClient),
    );
    const repository = new PostgresEmployeeRepository({
      query,
      transaction,
    } as unknown as Database);
    await expect(
      repository.update(
        'target',
        'company',
        { organizationId: 'destination' },
        1,
        { employeeId: 'actor', companyId: 'company' },
        ['SELF'],
        [],
        '00000000-0000-4000-8000-000000000001',
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(query.mock.calls[0]?.[0]).toContain('pg_advisory_xact_lock');
    const [sql, values] = query.mock.calls[2] as [string, unknown[]];
    expect(sql).toContain('e.id=$9');
    expect(sql).toContain('o.owner_organization_id=$2');
    expect(values).toEqual([
      'target',
      'company',
      null,
      null,
      'destination',
      null,
      'actor',
      1,
      'actor',
      'actor',
      'company',
    ]);
  });

  it('deterministically unions scopes and field allowlists from multiple roles', async () => {
    const transaction = vi.fn(async (work: (tx: SqlClient) => Promise<unknown>) =>
      work({
        query: vi
          .fn()
          .mockResolvedValueOnce({
            rows: [{ employee_id: 'employee', company_id: 'company' }],
            rowCount: 1,
          })
          .mockResolvedValueOnce({ rows: [{ id: 'session' }], rowCount: 1 }) // activity refresh
          .mockResolvedValueOnce({
            rows: [
              {
                capability: 'employee:update',
                field_allowlist: ['displayName'],
                data_scopes: ['SELF'],
              },
              {
                capability: 'employee:update',
                field_allowlist: ['email'],
                data_scopes: ['COMPANY', 'SELF'],
              },
            ],
            rowCount: 2,
          })
          .mockResolvedValueOnce({ rows: [], rowCount: 0 }),
      }),
    );
    const store = new PostgresSecurityStore({ transaction } as unknown as Database);
    const now = new Date();
    const result = await store.resolveSession('hash', now, new Date(now.getTime() - 60_000));
    expect(result?.permissions.get('employee:update')).toEqual({
      fields: ['displayName', 'email'],
      scopes: ['COMPANY', 'SELF'],
    });
  });

  it('treats any unrestricted field grant as unrestricted when roles are merged', async () => {
    const transaction = vi.fn(async (work: (tx: SqlClient) => Promise<unknown>) =>
      work({
        query: vi
          .fn()
          .mockResolvedValueOnce({
            rows: [{ employee_id: 'employee', company_id: 'company' }],
            rowCount: 1,
          })
          .mockResolvedValueOnce({ rows: [{ id: 'session' }], rowCount: 1 }) // activity refresh
          .mockResolvedValueOnce({
            rows: [
              {
                capability: 'employee:read',
                field_allowlist: ['displayName'],
                data_scopes: ['SELF'],
              },
              { capability: 'employee:read', field_allowlist: null, data_scopes: ['TEAM'] },
            ],
            rowCount: 2,
          })
          .mockResolvedValueOnce({ rows: [], rowCount: 0 }),
      }),
    );
    const store = new PostgresSecurityStore({ transaction } as unknown as Database);
    expect(
      (
        await store.resolveSession('hash', new Date(), new Date(Date.now() - 60_000))
      )?.permissions.get('employee:read'),
    ).toEqual({ fields: null, scopes: ['SELF', 'TEAM'] });
  });

  it('keeps persisted typed anchors separate from role scopes', async () => {
    const transaction = vi.fn(async (work: (tx: SqlClient) => Promise<unknown>) =>
      work({
        query: vi
          .fn()
          .mockResolvedValueOnce({
            rows: [{ employee_id: 'employee', company_id: 'company' }],
            rowCount: 1,
          })
          .mockResolvedValueOnce({ rows: [{ id: 'session' }], rowCount: 1 }) // activity refresh
          .mockResolvedValueOnce({
            rows: [{ capability: 'employee:read', field_allowlist: null, data_scopes: ['SELF'] }],
            rowCount: 1,
          })
          .mockResolvedValueOnce({
            rows: [{ capability: 'employee:read', scope: 'TEAM', scope_organization_id: 'team' }],
            rowCount: 1,
          }),
      }),
    );
    const result = await new PostgresSecurityStore({
      transaction,
    } as unknown as Database).resolveSession('hash', new Date(), new Date(Date.now() - 60_000));
    expect(result?.permissions.get('employee:read')?.scopes).toEqual(['SELF']);
    expect(result?.scopeAnchors?.get('employee:read')).toEqual([
      { scope: 'TEAM', organizationId: 'team' },
    ]);
  });
});
