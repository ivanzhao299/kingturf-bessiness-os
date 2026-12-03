import { describe, expect, it } from 'vitest';
import {
  allocationsFor,
  amountToMicros,
  microsToAmount,
  reconciliationPreview,
  type ReconciliationSnapshot,
} from '../src/reconciliation-allocation.ts';

const snapshot: ReconciliationSnapshot = {
  payment: {
    id: 'payment-1',
    customer_id: 'customer-1',
    currency: 'CNY',
    remaining_amount: '100.000001',
  },
  candidates: [
    {
      id: 'oldest',
      document_number: 'INV-1',
      due_at: '2026-01-01T00:00:00.000Z',
      created_at: '2026-01-02T00:00:00.000Z',
      remaining_amount: '40.000001',
    },
    {
      id: 'next',
      document_number: 'INV-2',
      due_at: '2026-02-01T00:00:00.000Z',
      created_at: '2026-02-02T00:00:00.000Z',
      remaining_amount: '70.000000',
    },
  ],
};

describe('exact FIFO reconciliation preview arithmetic', () => {
  it('allocates in due-date order with six-place integer arithmetic', () => {
    expect(allocationsFor(snapshot)).toEqual([
      { openItemId: 'oldest', amount: '40.000001', order: 1 },
      { openItemId: 'next', amount: '60.000000', order: 2 },
    ]);
    const result = reconciliationPreview(snapshot, 'a'.repeat(64));
    expect(result).toMatchObject({
      paymentRemainingAmount: '100.000001',
      remainingAmount: '0.000000',
      allocations: [
        { openItemId: 'oldest', amount: '40.000001', order: 1 },
        { openItemId: 'next', amount: '60.000000', order: 2 },
      ],
    });
    expect(result).not.toHaveProperty('candidates');
    expect(JSON.stringify(result)).not.toContain('INV-1');
  });

  it('round-trips valid amounts without accepting excess scale or signs', () => {
    expect(microsToAmount(amountToMicros('9007199254740993.000001'))).toBe(
      '9007199254740993.000001',
    );
    expect(() => amountToMicros('1.0000001')).toThrow(/unsupported scale/u);
    expect(() => amountToMicros('-1.000000')).toThrow(/unsupported scale/u);
  });
});
