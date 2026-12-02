import { z } from 'zod';
import { authorizeQuery } from '../../policy.ts';
import type { FastifyRouteGroupApp, FastifyRouteScope } from './registry.ts';

const querySchema = z.object({
  query: z.string().trim().max(100).optional(),
});
const responseSchema = z.object({
  items: z.array(z.object({ id: z.uuid(), orderNumber: z.string() })),
  hasMore: z.boolean(),
});

export function registerRiskEvaluationOrderRoutes(
  app: FastifyRouteGroupApp,
  scope: FastifyRouteScope,
): void {
  app.get(
    '/api/v1/risk-evaluation-order-options',
    {
      schema: { querystring: querySchema, response: { 200: responseSchema } },
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
    },
    async (request) => {
      const grant = authorizeQuery(scope.authorization, 'risk:evaluate', ['salesOrderId']);
      const repository = scope.dependencies.risks;
      if (!repository)
        throw Object.assign(new Error('Risk repository unavailable'), { statusCode: 503 });
      return repository.listEvaluationOrderOptions(
        { actor: scope.authorization.actor, scopes: grant.scopes, anchors: grant.anchors },
        request.query.query ?? '',
        25,
      );
    },
  );
}
