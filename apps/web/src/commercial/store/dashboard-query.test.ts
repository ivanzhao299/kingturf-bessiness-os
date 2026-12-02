import { describe, expect, it } from 'vitest';
import { dashboardQuery } from './dashboard-query';

describe('dashboard period query', () => {
  it('uses an inclusive displayed end date and an exclusive API end', () => {
    expect(
      dashboardQuery({ currency: 'USD', from: '2026-12-31', through: '2027-01-01' }).toString(),
    ).toContain('to=2027-01-02T00%3A00%3A00.000Z');
  });

  it('accepts JPY, which is present in the shared commercial currency dictionary', () => {
    expect(
      dashboardQuery({ currency: 'JPY', from: '2026-01-01', through: '2026-12-31' }).get(
        'currency',
      ),
    ).toBe('JPY');
  });

  it('rejects an inverted period and invalid currency', () => {
    expect(() =>
      dashboardQuery({ currency: 'CNY', from: '2027-01-01', through: '2026-12-31' }),
    ).toThrow(/起止日期/u);
    expect(() =>
      dashboardQuery({ currency: 'US', from: '2026-01-01', through: '2026-12-31' }),
    ).toThrow(/币种/u);
  });
});
