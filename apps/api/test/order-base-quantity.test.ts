import { describe, expect, it } from 'vitest';
import { orderBaseQuantity } from '../src/order-base-quantity.js';

describe('Q6 order base quantity from Q12 unit conversion', () => {
  it('uses meaningful seventh through twelfth factor digits and truncates the product to Q6', () => {
    expect(orderBaseQuantity('10', '1.234567890123')).toBe('12.345678');
    expect(orderBaseQuantity('1000000', '1.0000001')).toBe('1000000.100000');
    expect(orderBaseQuantity('4', '1.000000000001')).toBe('4.000000');
  });

  it('rejects quantity precision beyond Q6 and conversion precision beyond Q12', () => {
    expect(() => orderBaseQuantity('1.0000001', '1')).toThrow(/conversion is invalid/u);
    expect(() => orderBaseQuantity('1', '1.1234567890123')).toThrow(/conversion is invalid/u);
    expect(() => orderBaseQuantity('1', '1000000000000')).toThrow(/conversion is invalid/u);
    expect(() => orderBaseQuantity('1000000000000000000', '1')).toThrow(/conversion is invalid/u);
    expect(() => orderBaseQuantity('1', '0')).toThrow(/Converted base quantity must be positive/u);
  });
});
