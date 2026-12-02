import type { AuthorizationContext } from '@kingturf/domain';
import type { ApiDependencies } from '../app.ts';
import { permittedDto } from '../app-values.ts';
import type { AuthorizedQuery } from '../policy.ts';
import { parseSearchPage } from '../pagination.ts';
import { defineRoute, type RouteDefinition } from './types.ts';

type Repository = NonNullable<ApiDependencies['quoteApprovalTasks']>;
type Context = Readonly<{
  repository: Repository;
  authorization: AuthorizationContext;
  grant: AuthorizedQuery;
}>;

export function quoteApprovalTaskRoutes(context: Context): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) => (pathname === '/api/v1/quote-approval-tasks' ? { params: [] } : null),
      validate: (request) => parseSearchPage(request.query),
      handler: async (_request, _match, filter) => {
        const fields = context.authorization.permissions.get('quote:approve')?.fields ?? null;
        const result = await context.repository.list(
          context.authorization.actor,
          context.grant.scopes,
          context.grant.anchors,
          {
            limit: filter.limit,
            ...(filter.cursor ? { cursor: filter.cursor } : {}),
            ...(filter.q ? { query: filter.q } : {}),
            searchFields:
              fields === null
                ? ['id', 'quoteNumber', 'opportunityName', 'customerName']
                : [
                    'id',
                    ...(['quoteNumber', 'opportunityName', 'customerName'] as const).filter(
                      (field) => fields.includes(field),
                    ),
                  ],
          },
        );
        return {
          statusCode: 200,
          body: { ...result, items: result.items.map((item) => permittedDto(item, fields)) },
        };
      },
    }),
  ];
}
