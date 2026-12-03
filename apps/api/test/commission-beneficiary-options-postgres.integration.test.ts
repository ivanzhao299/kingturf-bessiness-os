import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiDependencies } from '../src/app.js';
import { PostgresCommissionRepository } from '../src/commission-repositories.js';
import { dispatchFastifyRouteGroup } from '../src/routes/fastify/registry.js';
import { ownedPostgres } from './fixtures/owned-postgres.js';

const API_PATH = '/api/v1/commission-beneficiary-options';
type Option = Readonly<{ id: string; employeeNumber: string; displayName: string }>;

describe('commission beneficiary options on real PostgreSQL', () => {
  let owned: Awaited<ReturnType<typeof ownedPostgres>>;
  let commissions: PostgresCommissionRepository;
  let activeOne: Option;
  let activeTwo: Option;

  beforeAll(async () => {
    owned = await ownedPostgres('commission_beneficiary');
    commissions = new PostgresCommissionRepository(owned.db);
    const addEmployee = async (
      employeeNumber: string,
      displayName: string,
      options: Readonly<{
        companyId?: string;
        organizationId?: string;
        active?: boolean;
        deleted?: boolean;
      }> = {},
    ): Promise<Option> => {
      const id = randomUUID();
      await owned.db.query(
        `INSERT INTO employees
           (id,company_id,organization_id,employee_number,display_name,normalized_email,active,deleted_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,CASE WHEN $8 THEN now() ELSE NULL END)`,
        [
          id,
          options.companyId ?? owned.company,
          options.organizationId ?? owned.team,
          employeeNumber,
          displayName,
          `${employeeNumber.toLowerCase()}@commission.test`,
          options.active ?? true,
          options.deleted ?? false,
        ],
      );
      return { id, employeeNumber, displayName };
    };
    activeOne = await addEmployee('COMM-001', 'Commission Alpha');
    activeTwo = await addEmployee('COMM-002', 'Commission Bravo');
    await addEmployee('COMM-INACTIVE', 'Commission Inactive', { active: false });
    await addEmployee('COMM-DELETED', 'Commission Deleted', { deleted: true });
    await addEmployee('COMM-FOREIGN', 'Commission Foreign', {
      companyId: owned.otherCompany,
      organizationId: owned.otherTeam,
    });
  }, 60_000);

  afterAll(async () => {
    await owned.close();
  });

  const scopeFor = (
    permissions: readonly PermissionKey[],
    fields: readonly string[] | null = null,
  ) => {
    const grant = { scopes: ['COMPANY'] as const, fields };
    const authorization: AuthorizationContext = {
      actor: owned.context.actor,
      permissions: new Map<PermissionKey, typeof grant>(
        permissions.map((permission) => [permission, grant]),
      ),
      scopeAnchors: new Map(permissions.map((permission) => [permission, []])),
    };
    return {
      authorization,
      dependencies: { commissions, commercial: {} } as unknown as ApiDependencies,
      correlationId: 'commission-beneficiary-postgres-test',
    };
  };

  it('returns only active same-company candidates with a fixed projection and query-bound paging', async () => {
    const scope = scopeFor(['commission:accrue']);
    const first = await dispatchFastifyRouteGroup(
      {
        method: 'GET',
        pathname: API_PATH,
        headers: { authorization: 'Bearer commission-test' },
        query: { query: 'Commission', limit: '1' },
      },
      scope,
    );
    if (!first) throw new Error('Beneficiary option route was not claimed by Fastify');
    expect(first.statusCode).toBe(200);
    const firstPage = first.body as {
      items: Option[];
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(firstPage.items).toEqual([activeOne]);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.nextCursor).toBeTruthy();
    expect(Object.keys(firstPage.items[0] ?? {}).sort()).toEqual([
      'displayName',
      'employeeNumber',
      'id',
    ]);

    const second = await dispatchFastifyRouteGroup(
      {
        method: 'GET',
        pathname: API_PATH,
        headers: { authorization: 'Bearer commission-test' },
        query: { query: 'Commission', limit: '1', cursor: firstPage.nextCursor ?? '' },
      },
      scope,
    );
    if (!second) throw new Error('Beneficiary option cursor route was not claimed by Fastify');
    expect(second.statusCode).toBe(200);
    expect(second.body).toMatchObject({
      items: [activeTwo],
      hasMore: false,
      nextCursor: null,
    });
    const mismatch = await dispatchFastifyRouteGroup(
      {
        method: 'GET',
        pathname: API_PATH,
        headers: { authorization: 'Bearer commission-test' },
        query: { query: 'Other', limit: '1', cursor: firstPage.nextCursor ?? '' },
      },
      scope,
    );
    if (!mismatch) throw new Error('Beneficiary option cursor route was not claimed by Fastify');
    expect(mismatch.statusCode).toBe(400);
  });

  it('does not treat employee:read as commission accrual authority', async () => {
    const response = await dispatchFastifyRouteGroup(
      {
        method: 'GET',
        pathname: API_PATH,
        headers: { authorization: 'Bearer employee-reader' },
      },
      scopeFor(['employee:read']),
    );
    if (!response) throw new Error('Beneficiary option route was not claimed by Fastify');
    expect(response.statusCode).toBe(403);
  });

  it('requires the beneficiaryEmployeeId field grant even when commission accrual is authorized', async () => {
    const response = await dispatchFastifyRouteGroup(
      {
        method: 'GET',
        pathname: API_PATH,
        headers: { authorization: 'Bearer commission-test' },
      },
      scopeFor(['commission:accrue'], ['id']),
    );
    if (!response) throw new Error('Beneficiary option route was not claimed by Fastify');
    expect(response.statusCode).toBe(403);
  });
});
