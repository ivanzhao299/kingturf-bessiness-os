import type { FinLedgerUpdates } from './fin-host-kit';
import type { FinChoice } from './ar-ports';
import type { FinPage, FinQuery, FinRow } from './fin-kit';

export const PAYMENT_PATH = '/api/v1/bank-payments';
export const RECONCILIATION_PATH = '/api/v1/reconciliation-runs';
export type PaymentTab = 'payments' | 'reconciliations';
export type ReconciliationPreview = Readonly<{
  paymentId: string;
  currency: string;
  paymentRemainingAmount: string;
  previewFingerprint: string;
  algorithm: string;
  allocations: readonly Readonly<{ openItemId: string; amount: string; order: number }>[];
  remainingAmount: string;
}>;

export type PaymentPorts = Readonly<{
  ledgerUpdates?: FinLedgerUpdates;
  permissions: ReadonlySet<string>;
  customers: readonly FinChoice[];
  fetchPage: (tab: PaymentTab, query: FinQuery) => Promise<FinPage>;
  loadDetail: (tab: PaymentTab, id: string) => Promise<FinRow | null>;
  previewReconciliation: (paymentId: string) => Promise<ReconciliationPreview>;
  submitReconciliation: (
    payload: Record<string, unknown>,
    idempotencyKey: string,
  ) => Promise<Record<string, unknown>>;
  submit: (path: string, payload: Record<string, unknown>) => Promise<void>;
  refresh: () => Promise<void>;
}>;
