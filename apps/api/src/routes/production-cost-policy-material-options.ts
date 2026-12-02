import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { ApiDependencies } from '../app.ts';
import type { authorizeQuery } from '../policy.ts';
import { defineRoute, type RouteDefinition } from './types.ts';

type Repository = NonNullable<ApiDependencies['productionCostPolicyMaterials']>;
type List = Repository['listOptions'];
type Input = Readonly<Parameters<List>[1]>;
type ScopeContext = Readonly<Parameters<List>[0]>;
type Context = Readonly<{
  repository: Pick<Repository, 'listOptions'>;
  authorization: AuthorizationContext;
  authorizeQuery: typeof authorizeQuery;
}>;

export function productionCostPolicyMaterialOptionRoutes(
  context: Context,
): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) =>
        pathname === '/api/v1/production-cost-policy-material-options' ? { params: [] } : null,
      validate: (request): Readonly<{ scope: ScopeContext; input: Input }> => {
        const query = request.query?.query?.trim() ?? '';
        if (query.length > 100)
          throw new DomainError('invalid_request', 'query must be at most 100 characters');
        const rawLimit = request.query?.limit;
        const limit = rawLimit === undefined ? 50 : Number(rawLimit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100)
          throw new DomainError('invalid_request', 'limit must be an integer from 1 to 100');
        const cursor = request.query?.cursor;
        if (cursor !== undefined && cursor.length > 512)
          throw new DomainError('invalid_request', 'cursor is too long');
        const grant = context.authorizeQuery(context.authorization, 'manufacturing-cost:policy');
        const scope: ScopeContext = {
          actor: context.authorization.actor,
          scopes: grant.scopes,
          anchors: grant.anchors,
        };
        return { scope, input: { query, ...(cursor === undefined ? {} : { cursor }), limit } };
      },
      handler: async (_request, _match, validated) => ({
        statusCode: 200,
        body: await context.repository.listOptions(validated.scope, validated.input),
      }),
    }),
  ];
}
