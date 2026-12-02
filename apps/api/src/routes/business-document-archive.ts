import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { ApiDependencies } from '../app.ts';
import { permittedDto } from '../app-values.ts';
import { defineRoute, type RouteDefinition } from './types.ts';

type Repository = Pick<
  NonNullable<ApiDependencies['businessDocumentArchive']>,
  'archive' | 'listArchivedPage'
>;
type Context = Readonly<{
  repository: () => Repository;
  authorization: AuthorizationContext;
  scopes: readonly import('@kingturf/types').DataScope[];
  correlationId: string;
  parsers: Readonly<{
    objectBody: (value: unknown) => Record<string, unknown>;
    allow: (body: Record<string, unknown>, fields: readonly string[]) => void;
    string: (value: unknown, name: string) => string;
    uuid: (value: unknown, name: string) => string;
    version: (value: unknown) => number;
  }>;
}>;

export function businessDocumentArchiveRoutes(context: Context): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) =>
        pathname === '/api/v1/business-documents/archived' ? { params: [] } : null,
      validate: (request) => {
        const query = request.query ?? {};
        const limit = query.limit === undefined ? 20 : Number(query.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100)
          throw new DomainError('invalid_request', 'Invalid archived document page size');
        if (query.cursor !== undefined && !/^[0-9a-f-]{36}$/iu.test(query.cursor))
          throw new DomainError('invalid_request', 'Invalid archived document cursor');
        if ((query.q?.length ?? 0) > 200)
          throw new DomainError('invalid_request', 'Document search is too long');
        return {
          repository: context.repository(),
          fields: context.authorization.permissions.get('business-document:read')?.fields ?? null,
          args: [
            query.route,
            { actor: context.authorization.actor, scopes: context.scopes },
            {
              limit,
              ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
              ...(query.q === undefined ? {} : { query: query.q }),
            },
          ] as const,
        };
      },
      handler: async (_request, _match, validated) => {
        const result = await validated.repository.listArchivedPage(...validated.args);
        return {
          statusCode: 200,
          body: {
            ...result,
            items: result.items.map((item) => permittedDto(item, validated.fields)),
          },
        };
      },
    }),
    defineRoute({
      method: 'POST',
      match: (pathname) => {
        const match = /^\/api\/v1\/business-documents\/([0-9a-f-]+)\/archive$/u.exec(pathname);
        return match ? { params: match.slice(1) } : null;
      },
      validate: (request, match) => {
        const body = context.parsers.objectBody(request.body);
        context.parsers.allow(body, ['expectedVersion', 'reason']);
        const reason = context.parsers.string(body.reason, 'reason').trim();
        if (reason.length < 2 || reason.length > 500)
          throw new DomainError('invalid_request', 'Archive reason must be 2 to 500 characters');
        return {
          repository: context.repository(),
          args: [
            context.parsers.uuid(match.params[0], 'documentId'),
            { expectedVersion: context.parsers.version(body.expectedVersion), reason },
            { actor: context.authorization.actor, scopes: context.scopes },
            context.correlationId,
          ] as const,
        };
      },
      handler: async (_request, _match, validated) => ({
        statusCode: 200,
        body: await validated.repository.archive(...validated.args),
      }),
    }),
  ];
}
