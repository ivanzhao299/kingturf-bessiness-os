import { describe, expect, it } from 'vitest';
import {
  canonicalHash,
  parseBatch,
  parseRecord,
  capabilityFor,
} from '../../src/business-data/model.ts';
import { dispatchBusinessData } from '../../src/business-data/routes.ts';

const record = {
  kind: 'sale',
  currency: 'CNY',
  source: { fileHash: 'a'.repeat(64), sheet: '销售流水', rowKey: '17' },
  payload: {
    date: '2026-11-13',
    document: 'TEST-17',
    customer: null,
    product: '合成草坪',
    specification: null,
    quantity: '2',
    unit: null,
    amountGroup: null,
  },
};
describe('business data source boundaries', () => {
  it('preserves unknown customer and missing group rather than zero or a fabricated party', () => {
    const result = parseRecord(record);
    expect(result.payload.customer).toBeNull();
    expect(result.payload.amountGroup).toBeNull();
    expect(result.payload).not.toHaveProperty('amount');
  });
  it('rejects money on physical sales rows to prevent merged-group double counting', () => {
    expect(() =>
      parseRecord({ ...record, payload: { ...record.payload, amount: '10' } }),
    ).toThrow();
  });
  it('only permits CNY', () => {
    expect(() => parseRecord({ ...record, currency: 'USD' })).toThrow();
  });
  it('rejects bad dates, exponent numbers and negative quantities', () => {
    for (const payload of [{ date: '2026-02-30' }, { quantity: '1e3' }, { quantity: '-2' }])
      expect(() =>
        parseRecord({ ...record, payload: { ...record.payload, ...payload } }),
      ).toThrow();
  });
  it('rejects duplicate source rows inside a single batch', () => {
    expect(() => parseBatch({ records: [record, record] })).toThrow();
  });
  it('canonical hashes ignore property insertion order but distinguish exact decimals', () => {
    expect(canonicalHash({ b: 2, a: 1 })).toBe(canonicalHash({ a: 1, b: 2 }));
    expect(canonicalHash({ amount: '0.100001' })).not.toBe(canonicalHash({ amount: '0.100002' }));
  });
  it('receipt drafts can never claim confirmed payment', () => {
    const receipt = {
      ...record,
      kind: 'receipt',
      payload: {
        date: '2026-11-13',
        customer: '合成客户',
        amount: '10.10',
        evidence: null,
        status: 'PENDING',
      },
    };
    expect(parseRecord(receipt).payload.status).toBe('PENDING');
    expect(() =>
      parseRecord({ ...receipt, payload: { ...receipt.payload, status: 'CONFIRMED' } }),
    ).toThrow();
    expect(capabilityFor('receipt')).toBe('business-data:finance-draft');
    expect(capabilityFor('sale')).toBe('business-data:maintain');
  });
  it('denies an ordinary/system account without a business grant before persistence disclosure', async () => {
    await expect(
      dispatchBusinessData(
        { method: 'GET', pathname: '/api/v1/business-data/records', query: { kind: 'sale' } },
        undefined,
        { actor: { companyId: 'company', employeeId: 'employee' }, permissions: new Map() },
        'correlation',
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });
});
