import { describe, expect, it, vi } from 'vitest';
import type { AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiRequest } from '../../src/api-types.ts';
import type { ApiDependencies } from '../../src/app.ts';
import { dispatchFastifyRouteGroup } from '../../src/routes/fastify/registry.ts';

const tenant = '11111111-1111-4111-8111-111111111111';
const runId = '33333333-3333-4333-8333-333333333333';
const actor = { companyId: tenant, employeeId: 'e-1' };
const correlationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const receipt = {
  id: '99999999-9999-4999-8999-999999999999',
  predecessorRunId: runId,
  successorRunId: '88888888-8888-4888-8888-888888888888',
  run: {
    id: '88888888-8888-4888-8888-888888888888',
    runNumber: 'RPL-TEST-001',
    status: 'COMPUTED',
    asOf: '2026-01-01T00:00:00Z',
    horizonEnd: '2026-03-01',
    freezeUntil: '2026-01-01',
    inputHash: 'a'.repeat(64),
    calculationCount: 1,
    proposalCount: 1,
  },
  cancelledProposalIds: ['44444444-4444-4444-8444-444444444444'],
  reason: 'Capacity changed',
  canonicalHash: 'b'.repeat(64),
};
const history = [
  {
    id: receipt.id,
    predecessorRunId: runId,
    successorRunId: receipt.successorRunId,
    reason: 'Capacity changed',
    createdAt: '2026-12-03T00:00:00Z',
    correlationId,
    canonicalHash: receipt.canonicalHash,
  },
];
type Grant = { scopes: string[]; fields: readonly string[] | null };

const harness = (
  capabilities: readonly PermissionKey[] = ['mrp:run', 'mrp:replan', 'mrp:read'],
  readFields: readonly string[] | null = null,
) => {
  const permissions = new Map<PermissionKey, Grant>(
    capabilities.map((capability) => [
      capability,
      { scopes: ['COMPANY'], fields: capability === 'mrp:read' ? readFields : null },
    ]),
  );
  const replan = vi.fn().mockResolvedValue(receipt);
  const listReplansForRun = vi.fn().mockResolvedValue(history);
  const dependencies = {
    mrp: { replan, listReplansForRun },
    commercial: {},
    logger: { write: vi.fn() },
  } as unknown as ApiDependencies;
  return {
    replan,
    listReplansForRun,
    scope: {
      authorization: { actor, permissions } as unknown as AuthorizationContext,
      dependencies,
      correlationId,
    },
  };
};

const request = (overrides: Partial<ApiRequest> & { pathname: string }): ApiRequest => ({
  method: 'GET',
  headers: { 'x-correlation-id': correlationId },
  ...overrides,
});
const responseBody = (response: { body: unknown } | null) =>
  response?.body as Record<string, unknown>;

describe('J04 MRP replan API contract', () => {
  it('requires both run and replan capability and forwards the authenticated actor context', async () => {
    const setup = harness();
    const response = await dispatchFastifyRouteGroup(
      request({
        method: 'POST',
        pathname: `/api/v1/mrp-runs/${runId}/replans`,
        headers: { 'idempotency-key': 'j04-replan-key-001', 'x-correlation-id': correlationId },
        body: { reason: 'Capacity changed' },
      }),
      setup.scope,
    );
    expect(response?.statusCode).toBe(201);
    expect(responseBody(response)).toEqual(receipt);
    expect(setup.replan).toHaveBeenCalledWith(
      runId,
      { reason: 'Capacity changed', idempotencyKey: 'j04-replan-key-001' },
      { actor, scopes: ['COMPANY'], anchors: [] },
      correlationId,
    );

    for (const capabilities of [['mrp:run'] as const, ['mrp:replan'] as const]) {
      const denied = await dispatchFastifyRouteGroup(
        request({
          method: 'POST',
          pathname: `/api/v1/mrp-runs/${runId}/replans`,
          headers: { 'idempotency-key': 'j04-replan-key-002', 'x-correlation-id': correlationId },
          body: { reason: 'Capacity changed' },
        }),
        harness(capabilities).scope,
      );
      expect(denied?.statusCode).toBe(403);
    }
  });

  it('validates an opaque idempotency key and records history by either run id', async () => {
    const setup = harness();
    const invalidKey = await dispatchFastifyRouteGroup(
      request({
        method: 'POST',
        pathname: `/api/v1/mrp-runs/${runId}/replans`,
        headers: { 'idempotency-key': 'short', 'x-correlation-id': correlationId },
        body: { reason: 'Capacity changed' },
      }),
      setup.scope,
    );
    expect(invalidKey?.statusCode).toBe(400);
    expect(setup.replan).not.toHaveBeenCalled();

    const historyResponse = await dispatchFastifyRouteGroup(
      request({ pathname: `/api/v1/mrp-runs/${runId}/replans` }),
      setup.scope,
    );
    expect(historyResponse?.statusCode).toBe(200);
    expect(responseBody(historyResponse)).toEqual({ items: history });
    expect(setup.listReplansForRun).toHaveBeenCalledWith(runId, {
      actor,
      scopes: ['COMPANY'],
      anchors: [],
    });

    const fieldLimitedHistory = await dispatchFastifyRouteGroup(
      request({ pathname: `/api/v1/mrp-runs/${runId}/replans` }),
      harness(['mrp:read'], ['reason']).scope,
    );
    expect(responseBody(fieldLimitedHistory)).toEqual({
      items: [{ id: history[0]?.id, reason: 'Capacity changed' }],
    });

    const deniedRead = await dispatchFastifyRouteGroup(
      request({ pathname: `/api/v1/mrp-runs/${runId}/replans` }),
      harness(['mrp:run', 'mrp:replan']).scope,
    );
    expect(deniedRead?.statusCode).toBe(403);
  });
});
