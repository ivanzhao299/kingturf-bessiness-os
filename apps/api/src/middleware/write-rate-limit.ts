import type { FastifyRequest } from 'fastify';

export type WriteRateLimitActor = Readonly<{ companyId: string; employeeId: string }>;

/** Map route templates to bounded business-operation buckets, never entity IDs. */
export function writeRateLimitGroup(route: string): string {
  if (route === '/api/v1/commission-beneficiary-options') return 'commission-beneficiary-options';
  if (route.startsWith('/api/v1/customers/:customerId/contacts')) return 'customer-contacts';
  if (route === '/api/v1/quotes/policy-evaluation') return 'quote-evaluation';
  if (route.startsWith('/api/v1/quotes')) return 'quote-write';
  if (route.startsWith('/api/v1/bank-payments')) return 'bank-payment';
  if (route.startsWith('/api/v1/reconciliation-')) return 'reconciliation';
  if (
    route.startsWith('/api/v1/shipments') ||
    route.startsWith('/api/v1/shipment-returns') ||
    route.startsWith('/api/v1/shipment-return-') ||
    route.startsWith('/api/v1/shipment-request-sources')
  )
    return 'shipment-fulfillment';
  if (
    route.startsWith('/api/v1/warehouse-issues') ||
    route.startsWith('/api/v1/warehouse-issue-locations')
  )
    return 'warehouse-issue';
  if (route.startsWith('/api/v1/purchase-orders')) return 'purchase-order';
  if (route.startsWith('/api/v1/procurement-rfqs')) return 'procurement-rfq';
  if (route.startsWith('/api/v1/goods-receipts')) return 'goods-receipt';
  if (route.startsWith('/api/v1/suppliers')) return 'supplier';
  if (route.startsWith('/api/v1/supplier-quotes')) return 'supplier-quote';
  if (route.startsWith('/api/v1/credit-')) return 'credit-review';
  if (route === '/api/v1/mrp-runs') return 'mrp-run';
  if (route.startsWith('/api/v1/mrp-proposals')) return 'mrp-proposal';
  if (route === '/api/v1/mrp-policies') return 'mrp-policy';
  if (route === '/api/v1/mrp-demands') return 'mrp-demand';
  if (route.startsWith('/api/v1/mrp-')) return 'mrp-planning';
  if (route.startsWith('/api/v1/production-orders') && route.includes('/materials'))
    return 'production-materials';
  if (route.startsWith('/api/v1/production-orders') && route.includes('/finished-rolls'))
    return 'production-output';
  if (route.startsWith('/api/v1/production-orders') && route.includes('/operation-reports'))
    return 'production-report';
  if (route.startsWith('/api/v1/production-orders')) return 'production-order';
  if (route.startsWith('/api/v1/manufacturing-')) return 'manufacturing-master';
  if (route.startsWith('/api/v1/inventory-')) return 'inventory';
  if (
    route.startsWith('/api/v1/complaint') ||
    route.startsWith('/api/v1/ncrs') ||
    route.startsWith('/api/v1/capas') ||
    route.startsWith('/api/v1/capa-actions')
  )
    return 'complaint';
  if (route.startsWith('/api/v1/quality-') || route.startsWith('/api/v1/lot-traceability'))
    return 'quality';
  if (route.startsWith('/api/v1/collection-') || route.startsWith('/api/v1/legal-handoffs'))
    return 'collections';
  if (route.startsWith('/api/v1/customers/:customerId/activities')) return 'customer-activity';
  if (route.startsWith('/api/v1/customers')) return 'customer';
  if (route.startsWith('/api/v1/leads')) return 'lead';
  if (route.startsWith('/api/v1/ctrs') || route.startsWith('/api/v1/ctr-versions')) return 'ctr';
  if (route.startsWith('/api/v1/technical-solutions')) return 'technical-solution';
  if (route.startsWith('/api/v1/cost-matrices')) return 'cost-matrix';
  if (route.startsWith('/api/v1/sales-policies')) return 'sales-policy';
  if (route.startsWith('/api/v1/ar-open-items')) return 'accounts-receivable';
  return 'other-write';
}

function readRateLimitGroup(route: string): string {
  if (route === '/api/v1/shipment-releases' || route === '/api/v1/shipment-releases/:id')
    return 'shipment-release-read';
  if (route === '/api/v1/opportunities') return 'opportunity-read';
  if (route === '/api/v1/purchase-orders/proposal-sources')
    return 'purchase-order-proposal-sources';
  // Listing and inspecting quotes must not consume the customer print allowance.
  if (route === '/api/v1/quotes' || route === '/api/v1/quotes/:revisionId') return 'quote-read';
  return writeRateLimitGroup(route);
}

export function writeRateLimitKey(
  actor: WriteRateLimitActor,
  route: string,
  method = 'POST',
): string {
  const isRead = ['GET', 'HEAD', 'OPTIONS'].includes(method);
  const group = isRead ? readRateLimitGroup(route) : writeRateLimitGroup(route);
  // Contact list/detail/create/update intentionally keep one shared bucket, matching
  // their existing route-level quota. Other domains get independent bounded read and
  // write buckets, so read-heavy source lookups cannot consume a mutation budget.
  const traffic = group === 'customer-contacts' ? 'shared' : isRead ? 'read' : 'write';
  return `${actor.companyId}:${actor.employeeId}:${traffic}:${group}`;
}

export function writeRateLimitRequestKeyGenerator(
  actor: WriteRateLimitActor,
): (request: FastifyRequest) => string {
  return (request) =>
    writeRateLimitKey(
      actor,
      request.routeOptions.url ?? request.url.split('?')[0] ?? request.url,
      request.method,
    );
}

export function writeRateLimitForRoute(route: string): number {
  const group = writeRateLimitGroup(route);
  if (group === 'quote-evaluation' || group === 'reconciliation') return 10;
  if (group === 'mrp-run') return 30;
  if (group === 'bank-payment' || group === 'shipment-fulfillment') return 30;
  if (group === 'quote-write') return 30;
  // Existing fixture suites reuse a fixed synthetic actor across multiple tests.
  // A bounded 120/minute quota still caps burst writes while allowing ordinary
  // operational batches; high-cost actions above retain tighter per-operation caps.
  return 120;
}
