import { describe, expect, it, vi } from 'vitest';
import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { ApiDependencies, ApiRequest } from '../../src/app.ts';
import { dispatchFastifyRouteGroup } from '../../src/routes/fastify/registry.ts';
import { ReconciliationPreviewConflict } from '../../src/qtc-repositories.ts';

const tenant = '11111111-1111-4111-8111-111111111111';
const paymentId = '77777777-7777-4777-8777-777777777777';
const fingerprint = 'a'.repeat(64);
const preview = {
  paymentId,
  currency: 'CNY',
  paymentRemainingAmount: '100.000000',
  previewFingerprint: fingerprint,
  algorithm: 'due_at,created_at,id',
  allocations: [
    { openItemId: '88888888-8888-4888-8888-888888888888', amount: '100.000000', order: 1 },
  ],
  remainingAmount: '0.000000',
};
const actor = { companyId: tenant, employeeId: 'e-1' };
const scopeFor = (
  overrides: Record<string, unknown> = {},
  grants: Readonly<Record<string, { scopes: string[]; fields: readonly string[] | null }>> = {
    'reconciliation:run': { scopes: ['COMPANY'], fields: null },
    'reconciliation:read': { scopes: ['COMPANY'], fields: null },
    'bank-payment:read': { scopes: ['COMPANY'], fields: null },
    'ar:read': { scopes: ['COMPANY'], fields: null },
  },
) => ({
  authorization: {
    actor,
    permissions: new Map(Object.entries(grants)),
  } as unknown as AuthorizationContext,
  dependencies: { quoteToCash: overrides, commercial: {} } as unknown as ApiDependencies,
  correlationId: 'corr-1',
});
const request = (
  pathname: string,
  body: Record<string, unknown>,
  headers?: Record<string, string>,
): ApiRequest => ({
  method: 'POST',
  pathname,
  body,
  headers: { 'x-correlation-id': 'corr-1', ...headers },
});

describe('reconciliation preview/confirm bridge contract', () => {
  it('returns an authorized, deterministic FIFO preview without writing', async () => {
    const previewReconciliation = vi.fn().mockResolvedValue(preview);
    const reconcile = vi.fn();
    const response = await dispatchFastifyRouteGroup(
      request('/api/v1/reconciliation-previews', { paymentId }),
      scopeFor({ previewReconciliation, reconcile }),
    );
    expect(response).toEqual({ statusCode: 200, body: preview });
    expect(previewReconciliation).toHaveBeenCalledWith(paymentId, {
      actor,
      scopes: ['COMPANY'],
      anchors: [],
      paymentRead: { actor, scopes: ['COMPANY'], anchors: [] },
      arRead: { actor, scopes: ['COMPANY'], anchors: [] },
    });
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('requires the displayed fingerprint to confirm and returns a refreshed preview on stale state', async () => {
    const reconcile = vi.fn().mockRejectedValue(new ReconciliationPreviewConflict(preview));
    const response = await dispatchFastifyRouteGroup(
      request(
        '/api/v1/reconciliation-runs',
        { paymentId, previewFingerprint: fingerprint },
        { 'idempotency-key': 'confirm-1' },
      ),
      scopeFor({ reconcile, previewReconciliation: vi.fn() }),
    );
    expect(response?.statusCode).toBe(409);
    expect(response?.body).toMatchObject({
      error: { code: 'conflict', correlationId: 'corr-1' },
      preview,
    });
    expect(reconcile).toHaveBeenCalledWith(
      { paymentId, previewFingerprint: fingerprint },
      'confirm-1',
      {
        actor,
        scopes: ['COMPANY'],
        anchors: [],
        paymentRead: { actor, scopes: ['COMPANY'], anchors: [] },
        arRead: { actor, scopes: ['COMPANY'], anchors: [] },
      },
      'corr-1',
    );
  });

  it('rejects malformed fingerprints and missing idempotency keys before repository access', async () => {
    const reconcile = vi.fn();
    const scope = scopeFor({ reconcile, previewReconciliation: vi.fn() });
    const malformed = await dispatchFastifyRouteGroup(
      request(
        '/api/v1/reconciliation-runs',
        { paymentId, previewFingerprint: 'nope' },
        { 'idempotency-key': 'confirm-1' },
      ),
      scope,
    );
    const missingKey = await dispatchFastifyRouteGroup(
      request('/api/v1/reconciliation-runs', { paymentId, previewFingerprint: fingerprint }),
      scope,
    );
    expect(malformed?.statusCode).toBe(400);
    expect(missingKey?.statusCode).toBe(400);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('requires independently authorized AR and payment amount fields before reading', async () => {
    const previewReconciliation = vi.fn();
    const response = await dispatchFastifyRouteGroup(
      request('/api/v1/reconciliation-previews', { paymentId }),
      scopeFor(
        { previewReconciliation },
        {
          'reconciliation:run': { scopes: ['COMPANY'], fields: null },
          'bank-payment:read': { scopes: ['COMPANY'], fields: ['currency'] },
          'ar:read': { scopes: ['COMPANY'], fields: ['currency', 'remaining_amount'] },
        },
      ),
    );
    expect(response?.statusCode).toBe(403);
    expect(previewReconciliation).not.toHaveBeenCalled();
  });

  it('preserves ordinary domain failures', async () => {
    const reconcile = vi.fn().mockRejectedValue(new DomainError('not_found', 'Payment not found'));
    const response = await dispatchFastifyRouteGroup(
      request(
        '/api/v1/reconciliation-runs',
        { paymentId, previewFingerprint: fingerprint },
        { 'idempotency-key': 'confirm-1' },
      ),
      scopeFor({ reconcile, previewReconciliation: vi.fn() }),
    );
    expect(response?.statusCode).toBe(404);
  });
});
