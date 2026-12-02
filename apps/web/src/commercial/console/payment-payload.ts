const trimmed = (value: string | undefined): string => (value ?? '').trim();

export function paymentIntakePayload(values: Readonly<Record<string, string>>) {
  return {
    customerId: trimmed(values.customerId),
    currency: values.currency === undefined ? 'CNY' : trimmed(values.currency),
    amount: trimmed(values.amount),
    receivedAt: new Date(`${trimmed(values.receivedAt)}T12:00:00.000Z`).toISOString(),
    bankReference: trimmed(values.bankReference),
    rawPayload: { payer: trimmed(values.payer), source: 'MANUAL_BANK_RECEIPT' },
  };
}

export const reconciliationPayload = (paymentId: string, previewFingerprint?: string) => ({
  paymentId,
  ...(previewFingerprint ? { previewFingerprint } : {}),
});

export function parseReconciliationPreview(value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('核销预览格式无效');
  const row = value as Record<string, unknown>;
  if (
    typeof row.paymentId !== 'string' ||
    typeof row.currency !== 'string' ||
    typeof row.paymentRemainingAmount !== 'string' ||
    typeof row.previewFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(row.previewFingerprint) ||
    typeof row.algorithm !== 'string' ||
    typeof row.remainingAmount !== 'string' ||
    !Array.isArray(row.allocations) ||
    !row.allocations.every(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Record<string, unknown>).openItemId === 'string' &&
        typeof (item as Record<string, unknown>).amount === 'string' &&
        Number.isInteger((item as Record<string, unknown>).order),
    )
  )
    throw new Error('核销预览格式无效');
  return row as unknown as import('./payment-ports').ReconciliationPreview;
}
