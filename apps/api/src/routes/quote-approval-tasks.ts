import type { AuthorizationContext } from '@kingturf/domain';
import { DomainError } from '@kingturf/domain';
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

const TASK_FIELDS = ['quoteNumber', 'revision', 'status'] as const;

function projectedFields(
  view: 'summary' | 'detail',
  approveFields: readonly string[] | null,
  readFields: readonly string[] | null,
  hasReadPermission: boolean,
): readonly string[] | null {
  if (view === 'summary' || !hasReadPermission) {
    if (approveFields === null) return TASK_FIELDS;
    return TASK_FIELDS.filter((field) => approveFields.includes(field));
  }
  if (approveFields === null) return readFields;
  if (readFields === null) return approveFields;
  return approveFields.filter((field) => readFields.includes(field));
}

export function quoteApprovalTaskRoutes(context: Context): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) => (pathname === '/api/v1/quote-approval-tasks' ? { params: [] } : null),
      validate: (request) => {
        const query = request.query ?? {};
        if (query.view !== undefined && query.view !== 'summary' && query.view !== 'detail')
          throw new DomainError('invalid_request', 'view must be summary or detail');
        return {
          ...parseSearchPage(query),
          view: query.view === 'summary' ? ('summary' as const) : ('detail' as const),
        };
      },
      handler: async (_request, _match, filter) => {
        const approveFields =
          context.authorization.permissions.get('quote:approve')?.fields ?? null;
        const readPermission = context.authorization.permissions.get('quote:read');
        const readFields = readPermission?.fields ?? null;
        // Approve authority permits a minimized task only. Rich fields require exact quote
        // read and the field intersection of both grants.
        const fields = projectedFields(
          filter.view,
          approveFields,
          readFields,
          readPermission !== undefined,
        );
        const result = await context.repository.list(
          context.authorization.actor,
          context.grant.scopes,
          context.grant.anchors,
          {
            limit: filter.limit,
            ...(filter.cursor ? { cursor: filter.cursor } : {}),
            ...(filter.q ? { query: filter.q } : {}),
            view: filter.view,
            ...(filter.view === 'detail' && readPermission
              ? {
                  readScopes: readPermission.scopes,
                  readAnchors: context.authorization.scopeAnchors?.get('quote:read') ?? [],
                }
              : {}),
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
