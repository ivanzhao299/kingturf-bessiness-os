import { z } from 'zod';
import { DomainError } from '@kingturf/domain';
import type { JsonObject } from '@kingturf/types';
import type { ApiRequest } from '../../api-types.ts';
import { idempotency, permittedDto } from '../../app-values.ts';
import { authorizeQuery } from '../../policy.ts';
import { PostgresMrpScheduleChangeRepository } from '../../mrp-schedule-change-repositories.ts';
import type { FastifyRouteGroupApp, FastifyRouteScope } from './registry.ts';

const changeBody = z.strictObject({
  salesOrderLineId: z.uuid(),
  requestedRequiredAt: z.iso.date(),
  reason: z.string().trim().min(1).max(1000),
});
const runParams = z.object({ runId: z.uuid() });
const approvalParams = z.object({ runId: z.uuid(), requestId: z.uuid() });
const rowFields = [
  'id',
  'salesOrderLineId',
  'orderNumber',
  'lineNumber',
  'fromRequiredAt',
  'requestedRequiredAt',
  'reason',
  'status',
  'successorRunId',
  'createdAt',
  'requesterId',
  'approverId',
] as const;
const eligibleFields = [
  'id',
  'orderNumber',
  'lineNumber',
  'itemSku',
  'originalRequiredAt',
  'currentRequiredAt',
  'baseQuantity',
  'baseUnitCode',
] as const;
const approvalReviewFields = [
  'id',
  'orderNumber',
  'lineNumber',
  'fromRequiredAt',
  'requestedRequiredAt',
  'reason',
] as const;
const changeRow = z.object({}).catchall(z.unknown());
const eligibleLine = z.object({}).catchall(z.unknown());
const response = z.object({
  items: z.array(changeRow),
  eligibleLines: z.array(eligibleLine),
});

type MrpScheduleChangeRouteRepository = Pick<
  PostgresMrpScheduleChangeRepository,
  'listScheduleChanges' | 'requestScheduleChange' | 'approveScheduleChange'
>;

const hasScheduleChangeRequestMethod = (
  value: unknown,
): value is Pick<MrpScheduleChangeRouteRepository, 'requestScheduleChange'> => {
  if (typeof value !== 'object' || value === null) return false;
  return 'requestScheduleChange' in value && typeof value.requestScheduleChange === 'function';
};

const repository = (scope: FastifyRouteScope): MrpScheduleChangeRouteRepository => {
  const value = scope.dependencies.mrp;
  if (!value || !hasScheduleChangeRequestMethod(value))
    throw Object.assign(new Error('MRP schedule-change dependency unavailable'), {
      statusCode: 503,
    });
  return value as unknown as MrpScheduleChangeRouteRepository;
};
const fieldsFor = (
  scope: FastifyRouteScope,
  names: readonly string[],
): readonly string[] | null => {
  const allowed = scope.authorization.permissions.get('mrp:read')?.fields;
  return allowed === null || allowed === undefined
    ? null
    : names.filter((name) => name === 'id' || allowed.includes(name));
};
const canReviewApproval = (scope: FastifyRouteScope): boolean => {
  const fields = scope.authorization.permissions.get('mrp:read')?.fields;
  return (
    fields === null ||
    fields === undefined ||
    approvalReviewFields.every((name) => fields.includes(name))
  );
};
const companyContext = (scopes: readonly string[]) => {
  if (!scopes.some((item) => item === 'COMPANY' || item === 'GROUP'))
    throw new DomainError('forbidden', 'Schedule changes require company scope');
};
const mutationDto = (value: JsonObject, fields: readonly string[] | null): JsonObject =>
  permittedDto(value, fields) as JsonObject;
const keyOf = (request: unknown): string => {
  const key = idempotency(request as ApiRequest);
  if (key.length < 8 || key.length > 128 || key.trim() !== key)
    throw new DomainError('invalid_request', 'Idempotency-Key must contain 8 to 128 characters');
  return key;
};

export function registerMrpScheduleChangeRoutes(
  app: FastifyRouteGroupApp,
  scope: FastifyRouteScope,
): void {
  app.get(
    '/api/v1/mrp-runs/:runId/schedule-changes',
    {
      schema: { params: runParams, response: { 200: response } },
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
    },
    async (request) => {
      const read = authorizeQuery(scope.authorization, 'mrp:read');
      companyContext(read.scopes);
      const requestGrant = scope.authorization.permissions.has('mrp:schedule-request')
        ? authorizeQuery(scope.authorization, 'mrp:schedule-request')
        : null;
      const approvalGrant = scope.authorization.permissions.has('mrp:schedule-approve')
        ? authorizeQuery(scope.authorization, 'mrp:schedule-approve')
        : null;
      const value = await repository(scope).listScheduleChanges(
        request.params.runId,
        { actor: scope.authorization.actor, scopes: read.scopes, anchors: read.anchors },
        approvalGrant?.scopes.some((item) => item === 'COMPANY' || item === 'GROUP') === true,
        requestGrant?.scopes.some((item) => item === 'COMPANY' || item === 'GROUP') === true,
      );
      const items = Array.isArray(value.items) ? value.items : [];
      const eligibleLines = Array.isArray(value.eligibleLines) ? value.eligibleLines : [];
      const fields = fieldsFor(scope, rowFields);
      const lineFields = fieldsFor(scope, eligibleFields);
      return {
        items: items.map((item) => {
          const source =
            typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : {};
          const projected: Record<string, unknown> = {
            ...mutationDto(source as JsonObject, fields),
          };
          if ('mayApprove' in source)
            projected.mayApprove = source.mayApprove === true && canReviewApproval(scope);
          return projected;
        }),
        eligibleLines: eligibleLines.map((item) => mutationDto(item as JsonObject, lineFields)),
      };
    },
  );

  app.post(
    '/api/v1/mrp-runs/:runId/schedule-changes',
    {
      schema: { params: runParams, body: changeBody },
      config: { rateLimit: { max: 120, timeWindow: 60_000 } },
    },
    async (request, reply) => {
      const grant = authorizeQuery(
        scope.authorization,
        'mrp:schedule-request',
        Object.keys(request.body),
      );
      const run = authorizeQuery(scope.authorization, 'mrp:read');
      const scopes = grant.scopes.filter((item) => run.scopes.includes(item));
      companyContext(scopes);
      const result = await repository(scope).requestScheduleChange(
        request.params.runId,
        { ...request.body, idempotencyKey: keyOf(request) },
        { actor: scope.authorization.actor, scopes, anchors: grant.anchors },
        scope.correlationId,
      );
      void reply.code(201);
      return mutationDto(result, fieldsFor(scope, rowFields));
    },
  );

  app.post(
    '/api/v1/mrp-runs/:runId/schedule-changes/:requestId/approve',
    {
      schema: { params: approvalParams },
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (request, reply) => {
      const grant = authorizeQuery(scope.authorization, 'mrp:schedule-approve');
      const read = authorizeQuery(scope.authorization, 'mrp:read');
      if (!canReviewApproval(scope))
        throw new DomainError(
          'forbidden',
          'Approval requires access to the schedule-change decision facts',
        );
      const scopes = grant.scopes.filter((item) => read.scopes.includes(item));
      companyContext(scopes);
      const result = await repository(scope).approveScheduleChange(
        request.params.runId,
        request.params.requestId,
        keyOf(request),
        { actor: scope.authorization.actor, scopes, anchors: grant.anchors },
        scope.correlationId,
      );
      void reply.code(201);
      return mutationDto(result, fieldsFor(scope, rowFields));
    },
  );
}
