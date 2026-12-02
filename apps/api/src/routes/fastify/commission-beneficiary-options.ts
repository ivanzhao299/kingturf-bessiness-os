import { DomainError } from '@kingturf/domain';
import { z } from 'zod';
import { authorizeQuery } from '../../policy.ts';
import type { FastifyRouteGroupApp, FastifyRouteScope } from './registry.ts';

const PATH = '/api/v1/commission-beneficiary-options';
const querySchema = z.object({
  query: z.string().trim().max(100).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const pageSchema = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      employeeNumber: z.string(),
      displayName: z.string(),
    }),
  ),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});

export function registerCommissionBeneficiaryOptionRoutes(
  app: FastifyRouteGroupApp,
  scope: FastifyRouteScope,
): void {
  app.get(
    PATH,
    {
      schema: { querystring: querySchema, response: { 200: pageSchema } },
      config: { rateLimit: { max: 120, timeWindow: 60_000 } },
    },
    async (request) => {
      const grant = authorizeQuery(scope.authorization, 'commission:accrue', [
        'beneficiaryEmployeeId',
      ]);
      if (!grant.scopes.includes('COMPANY') && !grant.scopes.includes('GROUP'))
        throw new DomainError('forbidden', 'Commission beneficiaries require company scope');
      const repository = scope.dependencies.commissions;
      if (!repository)
        throw Object.assign(new Error('Commission repository unavailable'), { statusCode: 503 });
      const query = request.query;
      return repository.listBeneficiaryOptions(
        {
          actor: scope.authorization.actor,
          scopes: grant.scopes,
          anchors: grant.anchors,
        },
        {
          query: query.query ?? '',
          ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
          limit: query.limit ?? 50,
        },
      );
    },
  );
}
