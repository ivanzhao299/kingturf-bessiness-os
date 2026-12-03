import { z } from 'zod';
import { authorizeQuery } from '../../policy.ts';
import type { FastifyRouteGroupApp, FastifyRouteScope } from './registry.ts';

const querystring = z.object({
  query: z.string().trim().max(100).default(''),
  limit: z
    .string()
    .regex(/^\d+$/u)
    .transform(Number)
    .pipe(z.number().int().min(1).max(100))
    .default(50),
  cursor: z.string().max(512).optional(),
});

export function registerProductionCostPolicyMaterialOptionsRoutes(
  app: FastifyRouteGroupApp,
  scope: FastifyRouteScope,
): void {
  app.get(
    '/api/v1/production-cost-policy-material-options',
    { schema: { querystring }, config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request) => {
      const { query, limit, cursor } = request.query;
      const grant = authorizeQuery(scope.authorization, 'manufacturing-cost:policy', [
        'materialRates',
      ]);
      const repository = scope.dependencies.productionCosts;
      if (!repository)
        throw Object.assign(new Error('Production cost dependency unavailable'), {
          statusCode: 503,
        });
      return repository.listPolicyMaterialOptions(
        { actor: scope.authorization.actor, scopes: grant.scopes, anchors: grant.anchors },
        { query, limit, ...(cursor === undefined ? {} : { cursor }) },
      );
    },
  );
}
