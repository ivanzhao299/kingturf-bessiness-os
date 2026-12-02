import { describe, expect, it } from 'vitest';
import {
  manufacturingCostProduct,
  manufacturingCostProductPerHour,
  sumManufacturingCosts,
} from '../src/production-cost-decimal.js';

describe('manufacturing Q6 amount calculation', () => {
  it('rounds each amount half away from zero before summing', () => {
    const parts = Array.from({ length: 3 }, () => manufacturingCostProductPerHour('2', '1'));
    expect(parts).toEqual(['0.033333', '0.033333', '0.033333']);
    expect(sumManufacturingCosts(parts)).toBe('0.099999');
  });

  it('rounds positive and negative half-micro boundaries away from zero', () => {
    expect(manufacturingCostProduct('0.000001', '0.5')).toBe('0.000001');
    expect(manufacturingCostProduct('-0.000001', '0.5')).toBe('-0.000001');
  });

  it('keeps decimal products exact at six places', () => {
    expect(manufacturingCostProduct('0.333333', '0.333333')).toBe('0.111111');
  });

  it('normalizes negative zero and rejects values beyond the persisted scale', () => {
    expect(manufacturingCostProduct('-0.000000', '5')).toBe('0.000000');
    expect(sumManufacturingCosts(['-0.000001', '0.000001'])).toBe('0.000000');
    expect(() => manufacturingCostProduct('0.0000001', '1')).toThrow(RangeError);
  });
});
