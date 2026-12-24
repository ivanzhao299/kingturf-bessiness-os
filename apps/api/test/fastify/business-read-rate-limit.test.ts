import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { ApiDependencies } from '../../src/app.ts';
import { ContactRateLimitStore } from '../../src/middleware/contact-rate-limit-store.ts';
import { writeRateLimitKey } from '../../src/middleware/write-rate-limit.ts';
import {
  dispatchFastifyRouteGroup,
  type FastifyRouteScope,
} from '../../src/routes/fastify/registry.ts';

// Independent inventory of the public templates, including both registrations
// of the credit and lead list helpers. IDs must never split the actor's quota.
const routes = [
  'opportunities',
  'technical-solutions',
  'technical-solutions/:revisionId',
  'quotes',
  'quotes/:revisionId',
  'cost-matrices',
  'cost-matrices/:modelId',
  'ctrs',
  'ctrs/:ctrId',
  'sales-policies',
  'sales-policies/:definitionId',
  'credit-limits',
  'credit-decisions',
  'credit-decisions/:decisionId',
  'leads',
  'leads/pool',
  'leads/:leadId',
  'customers/:customerId',
  'customers/:customerId/360',
  'customers/:customerId/activities',
  'customers/:customerId/activities/:activityId',
  'suppliers',
  'suppliers/:supplierId',
  'procurement-rfqs',
  'procurement-rfqs/:rfqId',
  'purchase-orders',
  'purchase-orders/:orderId',
  'goods-receipts',
  'goods-receipts/:receiptId',
  'manufacturing-items',
  'manufacturing-items/:itemId',
  'manufacturing-boms',
  'manufacturing-boms/:bomId',
  'manufacturing-routings',
  'manufacturing-routings/:routingId',
  'supplier-quotes',
  'supplier-quotes/:quoteId',
  'inventory-movement-sources',
];

const actor = () => ({ companyId: randomUUID(), employeeId: randomUUID() });
function scope(who: ReturnType<typeof actor>, commercial: object = {}): FastifyRouteScope {
  return {
    authorization: {
      actor: who,
      permissions: new Map([['quote:read', { scopes: ['COMPANY'], fields: null }]]),
    },
    dependencies: { commercial } as ApiDependencies,
    correlationId: 'business-read',
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  ['leads', 'leads/pool', 'leads/:leadId'],
  ['credit-limits', 'credit-decisions', 'credit-decisions/:decisionId'],
  ['manufacturing-items', 'manufacturing-boms', 'manufacturing-routings'],
  ['customers', 'customers/:customerId', 'customers/:customerId/360'],
])('shares the read counter within %s and related views', (first, second, third) => {
  const who = actor();
  const key = (route: string) => writeRateLimitKey(who, '/api/v1/' + route, 'GET');
  expect(key(first)).toBe(key(second));
  expect(key(first)).toBe(key(third));
});

it.each(routes)('enforces the shared read quota before dispatching GET %s', async (route) => {
  const who = actor();
  const template = '/api/v1/' + route;
  const key = writeRateLimitKey(who, template, 'GET');
  expect(key).not.toContain('other-write');
  expect(key).not.toBe(writeRateLimitKey(who, template, 'POST'));
  const max = route === 'inventory-movement-sources' ? 60 : 120;
  // Seed the actual process-wide counter, avoiding thousands of app rebuilds.
  const store = new ContactRateLimitStore();
  for (let i = 1; i <= max; i++)
    store.incr(
      key,
      (error, result) => {
        expect(error).toBeNull();
        expect(result?.current).toBe(i);
      },
      60_000,
      max,
    );
  const increment = vi.spyOn(ContactRateLimitStore.prototype, 'incr');
  const pathname = template.replace(/:[A-Za-z]+/gu, () => randomUUID());
  const res = await dispatchFastifyRouteGroup({ method: 'GET', pathname }, scope(who));
  expect(res?.statusCode).toBe(429);
  expect(increment).toHaveBeenCalledExactlyOnceWith(key, expect.any(Function), 60_000, max);
  expect(res?.body).toMatchObject({
    error: { code: 'rate_limited', correlationId: 'business-read' },
  });
  expect(Number(res?.headers?.['retry-after'])).toBeGreaterThan(0);
});

it('shares quote reads across revisions while isolating print, employees and tenants', async () => {
  const who = actor();
  const listQuotePage = vi.fn().mockResolvedValue({ items: [], nextCursor: null });
  const findQuoteRevision = vi.fn().mockResolvedValue(null);
  const read = (user = who, path = '/api/v1/quotes') =>
    dispatchFastifyRouteGroup(
      { method: 'GET', pathname: path },
      scope(user, { listQuotePage, findQuoteRevision }),
    );
  for (let i = 0; i < 120; i++) expect((await read())?.statusCode).toBe(200);
  expect((await read(who, '/api/v1/quotes/' + randomUUID()))?.statusCode).toBe(429);
  expect(findQuoteRevision).not.toHaveBeenCalled();
  expect(listQuotePage).toHaveBeenCalledTimes(120);
  expect((await read({ ...who, employeeId: randomUUID() }))?.statusCode).toBe(200);
  expect((await read({ ...who, companyId: randomUUID() }))?.statusCode).toBe(200);
  expect(writeRateLimitKey(who, '/api/v1/quotes', 'GET')).not.toBe(
    writeRateLimitKey(who, '/api/v1/quotes/:revisionId/customer-print', 'GET'),
  );
}, 30_000);
