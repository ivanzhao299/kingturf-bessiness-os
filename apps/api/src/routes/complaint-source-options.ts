import type { AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiDependencies } from '../app.ts';
import type { AuthorizedQuery } from '../policy.ts';
import { defineRoute, type RouteDefinition } from './types.ts';

type Repository = Pick<
  NonNullable<ApiDependencies['complaints']>,
  'listSourceOptions' | 'listCustomerOptions'
>;
type Context = Readonly<{
  repository: Repository;
  authorization: AuthorizationContext;
  authorize: (capability: PermissionKey) => AuthorizedQuery;
}>;

/** Returns only delivered, scope-authorized shipment identities for complaint intake. */
export function complaintSourceOptionRoutes(context: Context): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) =>
        pathname === '/api/v1/complaint-customer-options' ? { params: [] } : null,
      validate: () => ({ grant: context.authorize('complaint:create') }),
      handler: async (_request, _match, input) => ({
        statusCode: 200,
        body: {
          items: await context.repository.listCustomerOptions({
            actor: context.authorization.actor,
            scopes: input.grant.scopes,
            anchors: input.grant.anchors,
          }),
        },
      }),
    }),
    defineRoute({
      method: 'GET',
      match: (pathname) =>
        pathname === '/api/v1/complaint-source-options' ? { params: [] } : null,
      validate: () => ({ grant: context.authorize('complaint:create') }),
      handler: async (_request, _match, input) => ({
        statusCode: 200,
        body: {
          items: await context.repository.listSourceOptions(
            {
              actor: context.authorization.actor,
              scopes: input.grant.scopes,
              anchors: input.grant.anchors,
            },
            inspectionFieldAllowed(input.grant),
          ),
        },
      }),
    }),
  ];
}

function inspectionFieldAllowed(grant: AuthorizedQuery): boolean {
  const fields = grant.context.permissions.get('complaint:create')?.fields;
  return fields === null || fields?.includes('qualityInspectionId') === true;
}
