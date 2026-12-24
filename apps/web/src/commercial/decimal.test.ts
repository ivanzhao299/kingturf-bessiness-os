import { describe, expect, it } from 'vitest';
import { multiplyPricingDecimals, quoteEconomics, restoreDiscountPercent } from './decimal';

describe('commercial pricing decimals', () => {
  it('restores percentages using the same truncation as quote calculation', () => {
    expect(restoreDiscountPercent('134585.184', '3162.751824')).toBe('2.35');
    expect(restoreDiscountPercent('3', '1')).toBe('33.333334');
    expect(restoreDiscountPercent('100', '0.000001')).toBe('0.000001');
    expect(restoreDiscountPercent('100', '0')).toBe('0');
    for (const [subtotal, discount] of [
      ['134585.184', '3162.751824'],
      ['3', '1'],
      ['100', '0.000001'],
      ['100', '0'],
    ] as const) {
      const percent = restoreDiscountPercent(subtotal, discount);
      if (percent === null) throw new Error('折扣无法还原');
      expect(quoteEconomics([{ quantity: '1', unitPrice: subtotal }], percent, '0').discount).toBe(
        discount,
      );
    }
  });

  it('respects the four-place field quote contract after truncation', () => {
    expect(restoreDiscountPercent('1.234567', '0.029012', 4)).toBe('2.35');
    expect(restoreDiscountPercent('100', '0.000001', 4)).toBeNull();
    expect(restoreDiscountPercent('100', '0.0001', 4)).toBe('0.0001');
  });

  it('requires an explicit percentage when a stored discount cannot be reproduced', () => {
    expect(restoreDiscountPercent('1000000', '0.000001')).toBeNull();
    expect(restoreDiscountPercent('0', '0')).toBeNull();
    expect(restoreDiscountPercent('100', '100')).toBeNull();
    expect(restoreDiscountPercent('100', '-1')).toBeNull();
    expect(restoreDiscountPercent('100', undefined)).toBeNull();
    expect(restoreDiscountPercent('100', '0.0000001')).toBeNull();
  });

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
