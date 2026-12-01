import {
  DomainError,
  type AuthorizationContext,
  type AuthorizationRepository,
} from '@kingturf/domain';
import type { ApiResponse } from '../app.ts';
import { permittedDto, version } from '../app-values.ts';
import { defineRoute, type RouteDefinition } from './types.ts';
import { peopleFilter, authorizeIdentityManagement } from '../people-filter.ts';

type IdentityAccessContext = Readonly<{
  repository: AuthorizationRepository | undefined;
  authorization: AuthorizationContext;
  correlationId: string;
  unavailable: (message: string) => ApiResponse;
  parsers: Readonly<{
    objectBody: (body: unknown) => Record<string, unknown>;
    allow: (body: Record<string, unknown>, fields: readonly string[]) => void;
    uuid: (value: unknown, name: string) => string;
  }>;
}>;
type IdentityStateInput =
  | Readonly<{ kind: 'unavailable'; response: ApiResponse }>
  | Readonly<{
      kind: 'ready';
      identityId: string;
      active: boolean;
      expectedVersion?: number;
      revokeSessions: boolean;
      setIdentityActive: NonNullable<AuthorizationRepository['setIdentityActive']>;
    }>;

export function identityAccessRoutes(context: IdentityAccessContext): readonly RouteDefinition[] {
  const p = context.parsers;
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) => (pathname === '/api/v1/user-access-profiles' ? { params: [] } : null),
      // Profiles GET deliberately ignores the body and requests no field authorization.
      validate: null,
      handler: async (request) => {
        const capability = context.authorization.permissions.has('identity:read')
          ? 'identity:read'
          : 'authorization:read';
        const grant = context.authorization.permissions.get(capability);
        if (!grant?.scopes.some((scope) => scope === 'COMPANY' || scope === 'GROUP'))
          throw new DomainError('forbidden', 'Permission denied');
        const repository = context.repository;
        if (!repository?.listUserAccessProfiles)
          return context.unavailable('User access profile repository is unavailable');
        const filter = peopleFilter(request.query, true, grant.fields);
        const page = await repository.listUserAccessProfiles(
          context.authorization.actor.companyId,
          filter,
        );
        // A2-F2: profiles honor the identity:read field allowlist — a narrow grant
        // sees only the projected intersection instead of the full identity
        // picture; an unfielded identity:read grant keeps the current field set.
        const fields = grant.fields;
        if (!fields) return { statusCode: 200, body: page };
        return {
          statusCode: 200,
          body: {
            ...page,
            readableFields: fields,
            items: page.items.map((item) => permittedDto(item, fields)),
          },
        };
      },
    }),
    defineRoute({
      method: 'PATCH',
      match: (pathname) => {
        const match = /^\/api\/v1\/identities\/([0-9a-f-]+)\/state$/u.exec(pathname);
        return match ? { params: match.slice(1) } : null;
      },
      validate: (request, match): IdentityStateInput => {
        const body = p.objectBody(request.body);
        p.allow(body, ['active', 'revokeSessions', 'expectedVersion']);
        authorizeIdentityManagement(
          context.authorization,
          Object.keys(body).filter((key) => key !== 'expectedVersion'),
        );
        if (
          typeof body.active !== 'boolean' ||
          (body.revokeSessions !== undefined && typeof body.revokeSessions !== 'boolean')
        )
          throw new DomainError('invalid_request', 'active and revokeSessions must be boolean');
        const repository = context.repository;
        // Preserve method-unavailable 503 before path UUID validation, without changing dispatcher.
        if (!repository?.setIdentityActive)
          return {
            kind: 'unavailable',
            response: context.unavailable('Identity management repository is unavailable'),
          };
        return {
          kind: 'ready',
          identityId: p.uuid(match.params[0], 'identityId'),
          active: body.active,
          ...(body.expectedVersion === undefined
            ? {}
            : { expectedVersion: version(body.expectedVersion) }),
          revokeSessions: body.revokeSessions === true,
          // Capture the available method with its original repository receiver.
          setIdentityActive: repository.setIdentityActive.bind(repository),
        };
      },
      handler: async (_request, _match, input) => {
        if (input.kind === 'unavailable') return input.response;
        await input.setIdentityActive(
          input.identityId,
          input.active,
          input.revokeSessions,
          context.authorization.actor,
          context.correlationId,
          ...(input.expectedVersion === undefined ? [] : [input.expectedVersion]),
        );
        return { statusCode: 204, body: {} };
      },
    }),
  ];
}
