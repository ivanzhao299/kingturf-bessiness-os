import { describe, expect, it, vi } from 'vitest';
import type { AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiDependencies, ApiRequest } from '../../src/app.ts';
import { dispatchFastifyRouteGroup } from '../../src/routes/fastify/registry.ts';

const tenant = '11111111-1111-4111-8111-111111111111';
const runId = '33333333-3333-4333-8333-333333333333';
const requestId = '44444444-4444-4444-8444-444444444444';
const lineId = '55555555-5555-4555-8555-555555555555';
const actor = { companyId: tenant, employeeId: 'e-1' };
const correlationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
type Grant = { scopes: string[]; fields: readonly string[] | null };

const harness = (
  capabilities: readonly PermissionKey[] = ['mrp:read', 'mrp:schedule-approve'],
  readFields: readonly string[] | null = null,
) => {
  const permissions = new Map<PermissionKey, Grant>(
    capabilities.map((capability) => [
      capability,
      { scopes: ['COMPANY'], fields: capability === 'mrp:read' ? readFields : null },
    ]),
  );
  const listScheduleChanges = vi.fn().mockResolvedValue({
    items: [
      {
        id: requestId,
        salesOrderLineId: lineId,
        orderNumber: 'SO-1',
        lineNumber: 2,
        fromRequiredAt: '2026-12-10',
        requestedRequiredAt: '2026-12-01',
        reason: 'Confirmed planning update',
        status: 'PENDING',
        mayApprove: true,
      },
    ],
    eligibleLines: [],
  });
  const approveScheduleChange = vi.fn().mockResolvedValue({
    id: requestId,
    predecessorRunId: runId,
    successorRunId: '88888888-8888-4888-8888-888888888888',
    status: 'APPROVED',
  });
  const requestScheduleChange = vi.fn().mockResolvedValue({
    id: requestId,
    salesOrderLineId: lineId,
    fromRequiredAt: '2026-12-10',
    requestedRequiredAt: '2026-12-01',
    status: 'PENDING',
  });
  const dependencies = {
    mrp: { listScheduleChanges, approveScheduleChange, requestScheduleChange },
    commercial: {},
    logger: { write: vi.fn() },
  } as unknown as ApiDependencies;
  return {
    listScheduleChanges,
    approveScheduleChange,
    requestScheduleChange,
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
const body = (response: { body: unknown } | null) => response?.body as Record<string, unknown>;

describe('J04 schedule-change Fastify permissions and decision context', () => {
  it('hides mayApprove and rejects approval when read fields omit the decision facts', async () => {
    const setup = harness(['mrp:read', 'mrp:schedule-approve'], ['id', 'reason']);
    const get = await dispatchFastifyRouteGroup(
      request({ pathname: `/api/v1/mrp-runs/${runId}/schedule-changes` }),
      setup.scope,
    );
    expect(body(get)).toEqual({
      items: [{ id: requestId, reason: 'Confirmed planning update', mayApprove: false }],
      eligibleLines: [],
    });
    const post = await dispatchFastifyRouteGroup(
      request({
        method: 'POST',
        pathname: `/api/v1/mrp-runs/${runId}/schedule-changes/${requestId}/approve`,
        headers: { 'idempotency-key': 'schedule-approve-test', 'x-correlation-id': correlationId },
      }),
      setup.scope,
    );
    expect(post?.statusCode).toBe(403);
    expect(setup.approveScheduleChange).not.toHaveBeenCalled();
  });

  it('allows a separate approver only with both capabilities and the complete decision facts', async () => {
    const setup = harness();
    const get = await dispatchFastifyRouteGroup(
      request({ pathname: `/api/v1/mrp-runs/${runId}/schedule-changes` }),
      setup.scope,
    );
    expect(body(get)).toMatchObject({ items: [{ id: requestId, mayApprove: true }] });
    const post = await dispatchFastifyRouteGroup(
      request({
        method: 'POST',
        pathname: `/api/v1/mrp-runs/${runId}/schedule-changes/${requestId}/approve`,
        headers: { 'idempotency-key': 'schedule-approve-test', 'x-correlation-id': correlationId },
      }),
      setup.scope,
    );
    expect(post?.statusCode).toBe(201);
    expect(setup.approveScheduleChange).toHaveBeenCalledWith(
      runId,
      requestId,
      'schedule-approve-test',
      { actor, scopes: ['COMPANY'], anchors: [] },
      correlationId,
    );
    const missingCapability = await dispatchFastifyRouteGroup(
      request({
        method: 'POST',
        pathname: `/api/v1/mrp-runs/${runId}/schedule-changes/${requestId}/approve`,
        headers: { 'idempotency-key': 'schedule-approve-test', 'x-correlation-id': correlationId },
      }),
      harness(['mrp:read']).scope,
    );
    expect(missingCapability?.statusCode).toBe(403);
  });

  it('lets a request-capable planner request without relying on mrp:run or approval capability', async () => {
    const setup = harness(['mrp:read', 'mrp:schedule-request']);
    const post = await dispatchFastifyRouteGroup(
      request({
        method: 'POST',
        pathname: `/api/v1/mrp-runs/${runId}/schedule-changes`,
        headers: { 'idempotency-key': 'schedule-request-test', 'x-correlation-id': correlationId },
        body: {
          salesOrderLineId: lineId,
          requestedRequiredAt: '2026-12-01',
          reason: 'Customer date confirmed',
        },
      }),
      setup.scope,
    );
    expect(post?.statusCode).toBe(201);
    expect(setup.requestScheduleChange).toHaveBeenCalledWith(
      runId,
      {
        salesOrderLineId: lineId,
        requestedRequiredAt: '2026-12-01',
        reason: 'Customer date confirmed',
        idempotencyKey: 'schedule-request-test',
      },
      { actor, scopes: ['COMPANY'], anchors: [] },
      correlationId,
    );
  });
});
