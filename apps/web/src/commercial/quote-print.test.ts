import { describe, expect, it } from 'vitest';
import { customerQuoteDateText } from './quote-print';

describe('customer quote print dates', () => {
  it('keeps the selected validity date in UTC and displays issue time in Beijing', () => {
    expect(customerQuoteDateText('2026-06-30T23:59:59.000Z', 'valid-until')).toBe('2026-06-30');
    expect(customerQuoteDateText('2026-06-30T23:59:59.000Z', 'issued')).toBe('2026/7/1');
  });

  it('returns no date for an invalid timestamp', () => {
    expect(customerQuoteDateText('invalid', 'issued')).toBe('');
    expect(customerQuoteDateText('invalid', 'valid-until')).toBe('');
  });
});
