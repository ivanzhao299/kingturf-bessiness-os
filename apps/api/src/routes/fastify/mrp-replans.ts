import { z } from 'zod';
import { DomainError } from '@kingturf/domain';
import type { JsonObject } from '@kingturf/types';
import type { ApiRequest } from '../../api-types.ts';
import { idempotency, permittedDto } from '../../app-values.ts';
import { authorizeQuery } from '../../policy.ts';
import { PostgresMrpReplanRepository } from '../../mrp-replan-repositories.ts';
import type { FastifyRouteGroupApp, FastifyRouteScope } from './registry.ts';

const bodySchema = z.strictObject({ reason: z.string().trim().min(1).max(1000) });
const runIdParams = z.object({ runId: z.uuid().transform((value) => value.toLowerCase()) });
const replanRow = z
  .object({
    id: z.string(),
    predecessorRunId: z.string(),
    successorRunId: z.string(),
    reason: z.string(),
    createdAt: z.string(),
    correlationId: z.string(),
    canonicalHash: z.string(),
  })
  .partial();

type MrpReplanRouteRepository = Pick<PostgresMrpReplanRepository, 'replan' | 'listReplansForRun'>;

const hasReplanMethod = (value: unknown): value is Pick<MrpReplanRouteRepository, 'replan'> => {
  if (typeof value !== 'object' || value === null) return false;
  return 'replan' in value && typeof value.replan === 'function';
};

const repository = (scope: FastifyRouteScope): MrpReplanRouteRepository => {
  const value = scope.dependencies.mrp;
  if (!value || !hasReplanMethod(value))
    throw Object.assign(new Error('MRP replan dependency unavailable'), { statusCode: 503 });
  return value as unknown as MrpReplanRouteRepository;
};

const mutationDto = (scope: FastifyRouteScope, result: JsonObject): JsonObject => {
  const grant = scope.authorization.permissions.get('mrp:read');
  return permittedDto(result, grant ? grant.fields : ['version']) as JsonObject;
};

export function registerMrpReplanRoutes(app: FastifyRouteGroupApp, scope: FastifyRouteScope): void {
  app.post(
    '/api/v1/mrp-runs/:runId/replans',
    {
      schema: { params: runIdParams, body: bodySchema },
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (request, reply) => {
      const body = request.body;
      const params = request.params;
      const key = idempotency(request as unknown as ApiRequest);
      if (key.length < 8 || key.trim() !== key)
        throw new DomainError(
          'invalid_request',
          'Idempotency-Key must contain 8 to 128 characters',
        );
      const replanGrant = authorizeQuery(scope.authorization, 'mrp:replan', Object.keys(body));
      const runGrant = authorizeQuery(scope.authorization, 'mrp:run', Object.keys(body));
      const scopes = replanGrant.scopes.filter((item) => runGrant.scopes.includes(item));
      if (!scopes.some((item) => item === 'COMPANY' || item === 'GROUP'))
        throw new DomainError(
          'forbidden',
          'MRP replan requires mrp:replan and mrp:run company scope',
        );
      const result = await repository(scope).replan(
        params.runId,
        { reason: body.reason, idempotencyKey: key },
        {
          actor: scope.authorization.actor,
          scopes,
          anchors: replanGrant.anchors,
        },
        scope.correlationId,
      );
      void reply.code(201);
      return mutationDto(scope, result);
    },
  );

  app.get(
    '/api/v1/mrp-runs/:runId/replans',
    {
      schema: {
        params: runIdParams,
        response: { 200: z.object({ items: z.array(replanRow) }) },
      },
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
    },
    async (request) => {
      authorizeQuery(scope.authorization, 'mrp:read');
      const fields = scope.authorization.permissions.get('mrp:read')?.fields ?? null;
      const params = request.params;
      const items = await repository(scope).listReplansForRun(params.runId, {
        actor: scope.authorization.actor,
        scopes: scope.authorization.permissions.get('mrp:read')?.scopes ?? [],
        anchors: scope.authorization.scopeAnchors?.get('mrp:read') ?? [],
      });
      return { items: items.map((item) => permittedDto({ ...item }, fields)) };
    },
  );
}
