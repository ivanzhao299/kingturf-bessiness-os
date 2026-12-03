import { describe, expect, it } from 'vitest';
import { allocateSignedDiscount } from '../src/order-discount-allocation.js';

describe('signed quote discount allocation in Q6 original currency', () => {
  it('allocates positive gross proportionally and preserves exact net total', () => {
    expect(
      allocateSignedDiscount(
        [
          { quoteLineId: 'a', lineNumber: 1, grossTotal: '4.000000' },
          { quoteLineId: 'b', lineNumber: 2, grossTotal: '6.000000' },
        ],
        '1.000000',
      ),
    ).toEqual([
      { quoteLineId: 'a', allocatedDiscount: '0.400000', netTotal: '3.600000' },
      { quoteLineId: 'b', allocatedDiscount: '0.600000', netTotal: '5.400000' },
    ]);
  });

  it('breaks equal remainders by quote line number, not input order', () => {
    expect(
      allocateSignedDiscount(
        [
          { quoteLineId: 'third', lineNumber: 3, grossTotal: '1' },
          { quoteLineId: 'first', lineNumber: 1, grossTotal: '1' },
          { quoteLineId: 'second', lineNumber: 2, grossTotal: '1' },
        ],
        '0.000002',
      ),
    ).toEqual([
      { quoteLineId: 'third', allocatedDiscount: '0.000000', netTotal: '1.000000' },
      { quoteLineId: 'first', allocatedDiscount: '0.000001', netTotal: '0.999999' },
      { quoteLineId: 'second', allocatedDiscount: '0.000001', netTotal: '0.999999' },
    ]);
  });

  it('assigns micro residuals without discounting zero gross lines', () => {
    expect(
      allocateSignedDiscount(
        [
          { quoteLineId: 'zero', lineNumber: 1, grossTotal: '0' },
          { quoteLineId: 'tiny', lineNumber: 2, grossTotal: '0.000001' },
          { quoteLineId: 'larger', lineNumber: 3, grossTotal: '0.000002' },
        ],
        '0.000002',
      ),
    ).toEqual([
      { quoteLineId: 'zero', allocatedDiscount: '0.000000', netTotal: '0.000000' },
      { quoteLineId: 'tiny', allocatedDiscount: '0.000001', netTotal: '0.000000' },
      { quoteLineId: 'larger', allocatedDiscount: '0.000001', netTotal: '0.000001' },
    ]);
  });

  it('rejects an excess discount and duplicate frozen line identities', () => {
    expect(() =>
      allocateSignedDiscount([{ quoteLineId: 'a', lineNumber: 1, grossTotal: '1' }], '1.000001'),
    ).toThrow(/exceeds/u);
    expect(() =>
      allocateSignedDiscount(
        [
          { quoteLineId: 'a', lineNumber: 1, grossTotal: '1' },
          { quoteLineId: 'a', lineNumber: 2, grossTotal: '1' },
        ],
        '0.1',
      ),
    ).toThrow(/unique/u);
  });
});
