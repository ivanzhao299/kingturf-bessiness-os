import type { AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiDependencies } from '../app.ts';
import type { AuthorizedQuery } from '../policy.ts';
import { defineRoute, type RouteDefinition } from './types.ts';

type Repository = Pick<NonNullable<ApiDependencies['complaints']>, 'listAssignmentOptions'>;
type Context = Readonly<{
  repository: Repository;
  authorization: AuthorizationContext;
  authorize: (capability: PermissionKey) => AuthorizedQuery;
}>;

/** Candidate identities for complaint assignment; access is limited to complaint:assign. */
export function complaintAssignmentOptionRoutes(context: Context): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) =>
        pathname === '/api/v1/complaint-assignment-options' ? { params: [] } : null,
      validate: () => ({ grant: context.authorize('complaint:assign') }),
      handler: async (_request, _match, input) => ({
        statusCode: 200,
        body: {
          items: await context.repository.listAssignmentOptions({
            actor: context.authorization.actor,
            scopes: input.grant.scopes,
            anchors: input.grant.anchors,
          }),
        },
      }),
    }),
  ];
}
