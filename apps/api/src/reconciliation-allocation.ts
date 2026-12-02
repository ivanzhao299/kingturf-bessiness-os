import { DomainError } from '@kingturf/domain';
import type { JsonObject } from '@kingturf/types';

export type ReconciliationPayment = Readonly<{
  id: string;
  customer_id: string;
  currency: string;
  remaining_amount: string;
}>;
export type ReconciliationCandidate = Readonly<{
  id: string;
  document_number: string;
  due_at: string;
  created_at: string;
  remaining_amount: string;
}>;
export type ReconciliationAllocation = Readonly<{
  openItemId: string;
  amount: string;
  order: number;
}>;
export type ReconciliationSnapshot = Readonly<{
  payment: ReconciliationPayment;
  candidates: readonly ReconciliationCandidate[];
}>;

// PostgreSQL numeric(24,6) values are transported as strings. Keep all FIFO
// arithmetic in integer micro-units so fingerprints and allocation amounts do
// not depend on JavaScript's binary floating-point representation.
export function amountToMicros(value: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/u.exec(value);
  if (!match) throw new DomainError('conflict', 'Ledger amount has an unsupported scale');
  return BigInt(match[1] ?? '0') * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0'));
}

export function microsToAmount(value: bigint): string {
  if (value < 0n) throw new DomainError('conflict', 'Ledger amount became negative');
  const whole = value / 1_000_000n;
  const fractional = String(value % 1_000_000n).padStart(6, '0');
  return `${whole.toString()}.${fractional}`;
}

export function allocationsFor(
  snapshot: ReconciliationSnapshot,
): readonly ReconciliationAllocation[] {
  let remaining = amountToMicros(snapshot.payment.remaining_amount);
  const allocations: ReconciliationAllocation[] = [];
  for (const candidate of snapshot.candidates) {
    if (remaining <= 0n) break;
    const amount = amountToMicros(candidate.remaining_amount);
    if (amount <= 0n) continue;
    const applied = amount < remaining ? amount : remaining;
    allocations.push({
      openItemId: candidate.id,
      amount: microsToAmount(applied),
      order: allocations.length + 1,
    });
    remaining -= applied;
  }
  return allocations;
}

export function reconciliationPreview(
  snapshot: ReconciliationSnapshot,
  fingerprint: string,
): JsonObject {
  const allocations = allocationsFor(snapshot);
  const allocated = allocations.reduce(
    (sum, allocation) => sum + amountToMicros(allocation.amount),
    0n,
  );
  const remaining = amountToMicros(snapshot.payment.remaining_amount) - allocated;
  return {
    paymentId: snapshot.payment.id,
    currency: snapshot.payment.currency,
    paymentRemainingAmount: snapshot.payment.remaining_amount,
    previewFingerprint: fingerprint,
    algorithm: 'due_at,created_at,id',
    allocations: allocations.map(({ openItemId, amount, order }) => ({
      openItemId,
      amount,
      order,
    })),
    remainingAmount: microsToAmount(remaining),
  };
}
