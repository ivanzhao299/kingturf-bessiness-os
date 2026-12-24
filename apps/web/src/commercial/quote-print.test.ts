import { describe, expect, it } from 'vitest';
import { customerQuoteDateText, printIssuedQuote } from './quote-print';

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

describe('customer quote print validation', () => {
  const quote = {
    quoteNumber: 'Q-01',
    revision: 1,
    status: 'ISSUED',
    issuedAt: '2026-06-01T00:00:00Z',
    validUntil: '2026-06-30T23:59:59Z',
    currency: 'CNY',
    subtotal: '134585.184000',
    discount: '3162.751824',
    total: '131422.432176',
    fieldProject: false,
    lines: [
      {
        description: '人造草坪系统',
        quantity: '1500',
        unitCode: 'M2',
        unitPrice: '72.123456',
        total: '108185.184000',
      },
    ],
  };

  it('rejects an incomplete line before opening a print document', () => {
    expect(() => {
      printIssuedQuote({ ...quote, lines: [{ ...quote.lines[0], total: '' }] }, {} as Window);
    }).toThrow('签发报价行项目不完整');
  });

  it('rejects an unissued revision before opening a print document', () => {
    expect(() => {
      printIssuedQuote({ ...quote, status: 'DRAFT' }, {} as Window);
    }).toThrow('签发报价缺少完整客户打印字段');
  });
});
