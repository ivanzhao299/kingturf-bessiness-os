import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { ApiDependencies } from '../app.ts';
import { defineRoute, type RouteDefinition } from './types.ts';

type IdentityProvisionContext = Readonly<{
  auth: ApiDependencies['auth'];
  authorization: AuthorizationContext;
  correlationId: string;
  authorize: () => void;
  parsers: Readonly<{
    objectBody: (body: unknown) => Record<string, unknown>;
    allow: (body: Record<string, unknown>, fields: readonly string[]) => void;
    uuid: (value: unknown, name: string) => string;
    string: (value: unknown, name: string) => string;
    secret: (value: unknown, name: string) => string;
  }>;
}>;

export function identityProvisionRoutes(
  context: IdentityProvisionContext,
): readonly RouteDefinition[] {
  const p = context.parsers;
  return [
    defineRoute({
      method: 'PUT',
      match: (pathname) => {
        const match = /^\/api\/v1\/employees\/([0-9a-f-]+)\/identity$/u.exec(pathname);
        return match ? { params: match.slice(1) } : null;
      },
      preflight: () => {
        context.authorize();
        return null;
      },
      validate: (request, match) => {
        const body = p.objectBody(request.body);
        p.allow(body, ['login', 'password', 'createOnly', 'expectedIdentityVersion']);
        if (body.createOnly !== undefined && body.createOnly !== true)
          throw new DomainError('invalid_request', 'createOnly must be true');
        const version = body.expectedIdentityVersion;
        if (
          version !== undefined &&
          (typeof version !== 'number' ||
            !Number.isSafeInteger(version) ||
            version < 1 ||
            body.createOnly === true)
        )
          throw new DomainError(
            'invalid_request',
            'expectedIdentityVersion must identify an existing version',
          );
        return {
          createOnly: body.createOnly === true,
          version,
          employeeId: p.uuid(match.params[0], 'employeeId'),
          login: p.string(body.login, 'login'),
          password: p.secret(body.password, 'password'),
        };
      },
      handler: async (_request, _match, input) => {
        const options: [createOnly?: boolean, expectedVersion?: number] =
          input.version !== undefined ? [false, input.version] : input.createOnly ? [true] : [];
        await context.auth.provisionIdentity(
          context.authorization,
          input.employeeId,
          input.login,
          input.password,
          context.correlationId,
          ...options,
        );
        return { statusCode: 204, body: {} };
      },
    }),
  ];
}
