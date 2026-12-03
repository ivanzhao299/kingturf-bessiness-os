import type { AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiDependencies } from '../app.ts';
import type { AuthorizedQuery } from '../policy.ts';
import { defineRoute, type RouteDefinition } from './types.ts';

type Repository = Pick<NonNullable<ApiDependencies['crm']>, 'ownedWebsiteInquiry'>;
type Context = Readonly<{
  repository: Repository;
  authorization: AuthorizationContext;
  authorize: (capability: PermissionKey) => AuthorizedQuery;
  parsers: Readonly<{ uuid: (value: unknown, name: string) => string }>;
}>;

export function leadSourceInquiryRoutes(context: Context): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) => {
        const match = /^\/api\/v1\/leads\/([0-9a-f-]+)\/website-inquiry$/u.exec(pathname);
        return match?.[1] ? { params: [match[1]] } : null;
      },
      validate: (_request, match) => ({
        grant: context.authorize('lead-website-inquiry:read'),
        leadId: context.parsers.uuid(match.params[0], 'leadId'),
      }),
      handler: async (_request, _match, input) => ({
        statusCode: 200,
        body: {
          item: await context.repository.ownedWebsiteInquiry(
            input.leadId,
            context.authorization.actor,
            input.grant.scopes,
            input.grant.anchors,
          ),
        },
      }),
    }),
  ];
}
