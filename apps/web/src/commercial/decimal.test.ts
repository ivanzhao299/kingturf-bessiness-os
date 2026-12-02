import { describe, expect, it } from 'vitest';
import { multiplyPricingDecimals, quoteEconomics } from './decimal';

describe('commercial pricing decimals', () => {
  it('matches the API six-place truncation vector for quote creation and revision', () => {
    expect(multiplyPricingDecimals('0.333333', '0.333333')).toBe('0.11111');
    expect(
      quoteEconomics([{ quantity: '0.333333', unitPrice: '0.333333' }], '10', '0.000001'),
    ).toEqual({
      subtotal: '0.11111',
      discount: '0.011111',
      total: '0.099999',
      margin: '0.099998',
      marginBasisPoints: 9999,
      discountBasisPoints: 1000,
    });
  });

  it('truncates each line before summing, including negative adjustment rows', () => {
    expect(
      quoteEconomics(
        [
          { quantity: '0.333333', unitPrice: '0.333333' },
          { quantity: '0.333333', unitPrice: '0.333333' },
        ],
        '0',
        '0',
      ).subtotal,
    ).toBe('0.22222');
    expect(multiplyPricingDecimals('-0.333333', '0.333333')).toBe('-0.11111');
  });

  it('rejects values outside the six-decimal input contract', () => {
    expect(() => multiplyPricingDecimals('0.0000001', '1')).toThrow(/六位小数/u);
    expect(() => quoteEconomics([{ quantity: '1', unitPrice: '1' }], '100', '0')).toThrow(
      /大于零/u,
    );
  });

  it('rejects basis points outside the domain supported range before Number conversion', () => {
    expect(() =>
      quoteEconomics([{ quantity: '1', unitPrice: '0.000001' }], '0', '0.000012'),
    ).toThrow('报价基点超出支持范围');
  });
});
