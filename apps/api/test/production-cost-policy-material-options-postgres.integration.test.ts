import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import { buildApp, type ApiDependencies } from '../src/app.js';
import { PostgresManufacturingRepository } from '../src/manufacturing-repositories.js';
import { PostgresProductionCostRepository } from '../src/production-cost-repositories.js';
import { ownedPostgres } from './fixtures/owned-postgres.js';

import { repositoryWithoutMethods } from './fixtures/repository-mock.js';
type Item = Readonly<{ id: string; itemId: string }>;
const identifier = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('Fixture item identifier is missing');
  return value;
};
const API_PATH = '/api/v1/production-cost-policy-material-options';

describe('production cost policy material options on real PostgreSQL', () => {
  let owned: Awaited<ReturnType<typeof ownedPostgres>>;
  let manufacturing: PostgresManufacturingRepository;
  let costs: PostgresProductionCostRepository;
  let raw: Item;
  let semi: Item;
  let packaging: Item;
  let foreignRaw: Item;

  beforeAll(async () => {
    owned = await ownedPostgres('cost_policy_material');
    manufacturing = new PostgresManufacturingRepository(owned.db);
    costs = new PostgresProductionCostRepository(owned.db);
    const createItem = async (
      sku: string,
      itemType: string,
      context = owned.context,
      publish = true,
    ): Promise<Item> => {
      const created = await manufacturing.createItem(
        {
          sku,
          name: `${sku} name`,
          itemType,
          baseUnitCode: itemType === 'RAW_MATERIAL' ? 'KG' : 'M2',
          specification: {},
          effectiveAt: '2026-01-01T00:00:00Z',
          publish,
        },
        context,
        randomUUID(),
      );
      return { id: identifier(created.id), itemId: identifier(created.itemId) };
    };
    const product = await createItem('COST-FG-1', 'FINISHED_GOOD');
    raw = await createItem('COST-RM-1', 'RAW_MATERIAL');
    semi = await createItem('COST-SF-1', 'SEMI_FINISHED');
    packaging = await createItem('COST-PKG-1', 'PACKAGING');
    await createItem('COST-DRAFT-1', 'RAW_MATERIAL', owned.context, false);
    foreignRaw = await createItem('COST-FOREIGN-1', 'RAW_MATERIAL', owned.otherContext);
    await createItem('COST-UNUSED-SF-1', 'SEMI_FINISHED');
    await manufacturing.createBom(
      {
        code: 'COST-BOM-1',
        name: 'Cost option eligibility',
        productItemId: product.itemId,
        productItemVersionId: product.id,
        outputQuantity: '1',
        effectiveAt: '2026-01-01T00:00:00Z',
        publish: true,
        lines: [raw, semi, packaging].map((item) => ({
          componentItemVersionId: item.id,
          quantity: '1',
          scrapBasisPoints: 0,
          substitutes: [],
        })),
      },
      owned.context,
      randomUUID(),
    );
  }, 60_000);

  afterAll(async () => {
    await owned.close();
  });

  it('serves bounded published raw materials and BOM components to a cost accountant without item-read permission', async () => {
    const policyGrant = { scopes: ['COMPANY'] as const, fields: null };
    const authorization: AuthorizationContext = {
      actor: owned.context.actor,
      permissions: new Map<PermissionKey, typeof policyGrant>([
        ['manufacturing-cost:policy', policyGrant],
      ]),
      scopeAnchors: new Map([['manufacturing-cost:policy', []]]),
    };
    const app = buildApp({
      auth: {
        authenticate: () => Promise.resolve(authorization),
      } as unknown as ApiDependencies['auth'],
      organizations: {} as ApiDependencies['organizations'],
      employees: {} as ApiDependencies['employees'],
      commercial: repositoryWithoutMethods<NonNullable<ApiDependencies['commercial']>>(),
      productionCosts: costs,
    });
    const request = (query?: Readonly<Record<string, string>>) =>
      app.dispatch({
        method: 'GET',
        pathname: API_PATH,
        headers: { authorization: 'Bearer cost-policy-test' },
        ...(query ? { query } : {}),
      });

    const first = await request({ limit: '2' });
    expect(first.statusCode).toBe(200);
    expect(first.body).toMatchObject({ hasMore: true });
    const firstPage = first.body as {
      items: Record<string, unknown>[];
      nextCursor: string;
      hasMore: boolean;
    };
    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.nextCursor).toBeTruthy();
    const second = await request({ limit: '2', cursor: firstPage.nextCursor });
    expect(second.statusCode).toBe(200);
    const secondPage = second.body as {
      items: Record<string, unknown>[];
      nextCursor: string | null;
      hasMore: boolean;
    };
    expect(secondPage.hasMore).toBe(false);
    expect(secondPage.nextCursor).toBeNull();
    const items = [...firstPage.items, ...secondPage.items];
    expect(items.map((item) => item.sku)).toEqual(['COST-PKG-1', 'COST-RM-1', 'COST-SF-1']);
    expect(items.map((item) => item.id)).toContain(raw.id);
    expect(items.map((item) => item.id)).toContain(semi.id);
    expect(items.map((item) => item.id)).toContain(packaging.id);
    expect(
      items.every(
        (item) =>
          Object.keys(item).sort().join(',') === 'baseUnitCode,id,itemType,name,sku,version',
      ),
    ).toBe(true);
    const searches = await request({ query: 'COST-SF' });
    expect(searches.statusCode).toBe(200);
    expect(searches.body).toMatchObject({
      items: [{ id: semi.id, sku: 'COST-SF-1', itemType: 'SEMI_FINISHED' }],
      hasMore: false,
      nextCursor: null,
    });
    const badCursor = await request({ cursor: 'foreign-query-cursor' });
    expect(badCursor.statusCode).toBe(400);
    expect((badCursor.body as { error?: { code?: string } }).error?.code).toBe('invalid_request');
    const denied = await app.dispatch({
      method: 'GET',
      pathname: API_PATH,
      headers: { authorization: 'Bearer cost-policy-test' },
      query: { limit: '101' },
    });
    expect(denied.statusCode).toBe(400);
  });

  it('keeps the repository tenant-bounded and rejects users without cost-policy permission', async () => {
    const companyOptions = await costs.listPolicyMaterialOptions(owned.context, {
      query: 'COST',
      limit: 100,
    });
    expect(companyOptions.items.map((item) => item.sku)).toEqual([
      'COST-PKG-1',
      'COST-RM-1',
      'COST-SF-1',
    ]);
    const otherTenantOptions = await costs.listPolicyMaterialOptions(owned.otherContext, {
      query: 'COST',
      limit: 100,
    });
    expect(otherTenantOptions.items.map((item) => item.id)).toEqual([foreignRaw.id]);
    expect(otherTenantOptions.items.map((item) => item.sku)).not.toContain('COST-RM-1');

    const restricted = new Map<PermissionKey, { scopes: readonly ['COMPANY']; fields: string[] }>([
      ['manufacturing-cost:policy', { scopes: ['COMPANY'], fields: ['policyName'] }],
    ]);
    for (const permissions of [new Map(), restricted]) {
      const authorization: AuthorizationContext = { actor: owned.context.actor, permissions };
      const app = buildApp({
        auth: {
          authenticate: () => Promise.resolve(authorization),
        } as unknown as ApiDependencies['auth'],
        organizations: {} as ApiDependencies['organizations'],
        employees: {} as ApiDependencies['employees'],
        commercial: repositoryWithoutMethods<NonNullable<ApiDependencies['commercial']>>(),
        productionCosts: costs,
      });
      const response = await app.dispatch({
        method: 'GET',
        pathname: API_PATH,
        headers: { authorization: 'Bearer cost-policy-test' },
      });
      expect(response.statusCode).toBe(403);
    }
  });
});
