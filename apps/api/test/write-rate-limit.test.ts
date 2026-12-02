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
    expect(writeRateLimitKey(actor, quote)).not.toBe(writeRateLimitKey(actor, bankPayment));
    expect(writeRateLimitKey(actor, quote)).not.toBe(
      writeRateLimitKey({ ...actor, employeeId: 'employee-2' }, quote),
    );
    expect(writeRateLimitKey(actor, quote)).not.toBe(
      writeRateLimitKey({ ...actor, companyId: 'tenant-2' }, quote),
    );
  });

  it('keeps all contact endpoints in their existing shared actor bucket', () => {
    expect(writeRateLimitGroup('/api/v1/customers/:customerId/contacts')).toBe(
      writeRateLimitGroup('/api/v1/customers/:customerId/contacts/:contactId'),
    );
  });
});
