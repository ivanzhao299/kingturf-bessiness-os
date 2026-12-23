import { describe, expect, it } from 'vitest';
import {
  writeRateLimitForRoute,
  writeRateLimitGroup,
  writeRateLimitKey,
} from '../src/middleware/write-rate-limit.ts';

describe('Fastify write rate-limit grouping', () => {
  it('separates costly business operation groups, and keys each group by tenant and employee', () => {
    const quote = '/api/v1/quotes';
    const quoteEvaluation = '/api/v1/quotes/policy-evaluation';
    const bankPayment = '/api/v1/bank-payments';
    const shipment = '/api/v1/shipments/:id/dispatch';

    expect(writeRateLimitGroup(quote)).toBe('quote-write');
    expect(writeRateLimitGroup(quoteEvaluation)).toBe('quote-evaluation');
    expect(writeRateLimitGroup(bankPayment)).toBe('bank-payment');
    expect(writeRateLimitGroup(shipment)).toBe('shipment-fulfillment');
    expect(writeRateLimitForRoute(quoteEvaluation)).toBeLessThan(writeRateLimitForRoute(quote));

    const actor = { companyId: 'tenant-1', employeeId: 'employee-1' };
    expect(writeRateLimitKey(actor, '/api/v1/quotes/:revisionId/customer-print', 'GET')).not.toBe(
      writeRateLimitKey(actor, quote, 'POST'),
    );
    expect(writeRateLimitKey(actor, quote)).not.toBe(writeRateLimitKey(actor, bankPayment));
    expect(writeRateLimitKey(actor, quote)).not.toBe(
      writeRateLimitKey({ ...actor, employeeId: 'employee-2' }, quote),
    );
    expect(writeRateLimitKey(actor, quote)).not.toBe(
      writeRateLimitKey({ ...actor, companyId: 'tenant-2' }, quote),
    );
  });

  it('keeps all contact endpoints in their existing shared actor bucket', () => {
    const actor = { companyId: 'tenant-1', employeeId: 'employee-1' };
    const list = '/api/v1/customers/:customerId/contacts';
    const detail = '/api/v1/customers/:customerId/contacts/:contactId';
    expect(writeRateLimitGroup(list)).toBe(writeRateLimitGroup(detail));
    expect(writeRateLimitKey(actor, list, 'GET')).toBe(writeRateLimitKey(actor, detail, 'GET'));
    expect(writeRateLimitKey(actor, list, 'GET')).toBe(writeRateLimitKey(actor, detail, 'POST'));
  });

  it('separates read and mutation buckets while retaining actor and operation grouping', () => {
    const actor = { companyId: 'tenant-1', employeeId: 'employee-1' };
    const shipmentSource = '/api/v1/shipment-request-sources';
    const shipmentList = '/api/v1/shipment-releases';
    const warehouseIssue = '/api/v1/warehouse-issues';
    expect(writeRateLimitKey(actor, shipmentSource, 'GET')).not.toBe(
      writeRateLimitKey(actor, warehouseIssue, 'POST'),
    );
    expect(writeRateLimitKey(actor, shipmentList, 'GET')).not.toBe(
      writeRateLimitKey(actor, shipmentList, 'POST'),
    );
    expect(writeRateLimitKey(actor, shipmentList, 'GET')).toBe(
      writeRateLimitKey(actor, `${shipmentList}/:id`, 'GET'),
    );
    expect(writeRateLimitKey(actor, shipmentList, 'GET')).not.toBe(
      writeRateLimitKey(actor, '/api/v1/unclassified', 'GET'),
    );
    expect(writeRateLimitKey(actor, shipmentList, 'POST')).toBe(
      writeRateLimitKey(actor, '/api/v1/unclassified', 'POST'),
    );
    expect(writeRateLimitForRoute(shipmentList)).toBe(120);
    expect(writeRateLimitKey(actor, shipmentSource, 'GET')).not.toBe(
      writeRateLimitKey({ ...actor, employeeId: 'employee-2' }, shipmentSource, 'GET'),
    );
  });
});
