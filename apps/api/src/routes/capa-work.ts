import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiDependencies, ApiRequest } from '../app.ts';
import type { AuthorizedQuery } from '../policy.ts';
import { defineRoute, type RouteDefinition } from './types.ts';

type Repository = Pick<NonNullable<ApiDependencies['complaints']>, 'listCapaWork' | 'getCapaWork'>;
type Context = Readonly<{
  repository: Repository;
  authorization: AuthorizationContext;
  authorize: (capability: PermissionKey) => AuthorizedQuery;
  permittedDto: (value: Record<string, unknown>, fields: readonly string[] | null) => unknown;
  parsers: Readonly<{
    string: (value: unknown, name: string) => string;
    uuid: (value: unknown, name: string) => string;
    integer: (value: unknown, name: string, minimum: number, maximum: number) => number;
  }>;
}>;
type Scoped = Readonly<{
  actor: AuthorizationContext['actor'];
  scopes: AuthorizedQuery['scopes'];
  anchors: AuthorizedQuery['anchors'];
}>;

const nested = (
  value: unknown,
  permittedDto: Context['permittedDto'],
  fields: readonly string[] | null,
): unknown => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return permittedDto(value as Record<string, unknown>, fields);
};

function projectItem(item: Record<string, unknown>, context: Context): unknown {
  const fields = context.authorization.permissions.get('capa:read')?.fields ?? null;
  const projected = context.permittedDto(item, fields);
  if (!projected || typeof projected !== 'object' || Array.isArray(projected)) return projected;
  const row = projected as Record<string, unknown>;
  for (const key of ['capa', 'ncr', 'complaint']) {
    if (key in row) row[key] = nested(row[key], context.permittedDto, fields);
  }
  return row;
}

function queryValues(context: Context, request: ApiRequest) {
  const query = request.query ?? {};
  const value = (key: string) => query[key];
  const search = value('query') ? context.parsers.string(value('query'), 'query') : undefined;
  if (search && search.length > 100)
    throw new DomainError('invalid_request', 'query exceeds 100 characters');
  return {
    ...(search ? { query: search } : {}),
    ...(value('cursor') ? { cursor: context.parsers.uuid(value('cursor'), 'cursor') } : {}),
    limit: value('limit') ? context.parsers.integer(Number(value('limit')), 'limit', 1, 100) : 50,
  };
}

function contexts(context: Context): { read: Scoped; create?: Scoped } {
  const read = context.authorize('capa:read');
  const create = context.authorization.permissions.has('capa:manage')
    ? context.authorize('capa:manage')
    : null;
  return {
    read: {
      actor: context.authorization.actor,
      scopes: read.scopes,
      anchors: read.anchors,
    },
    ...(create
      ? {
          create: {
            actor: context.authorization.actor,
            scopes: create.scopes,
            anchors: create.anchors,
          },
        }
      : {}),
  };
}

export function capaWorkRoutes(context: Context): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) => (pathname === '/api/v1/capa-work' ? { params: [] } : null),
      validate: (request) => ({ scopes: contexts(context), query: queryValues(context, request) }),
      handler: async (_request, _match, input) => {
        const page = await context.repository.listCapaWork(
          input.query,
          input.scopes.read,
          input.scopes.create,
        );
        return {
          statusCode: 200,
          body: {
            items: page.items.map((item) => projectItem(item, context)),
            nextCursor: page.nextCursor,
          },
        };
      },
    }),
    defineRoute({
      method: 'GET',
      match: (pathname) => {
        const match = /^\/api\/v1\/capa-work\/([0-9a-f-]+)$/u.exec(pathname);
        return match ? { params: match.slice(1) } : null;
      },
      validate: (_request, match) => ({
        scopes: contexts(context),
        id: context.parsers.uuid(match.params[0], 'ncrId'),
      }),
      handler: async (_request, _match, input) => {
        const item = await context.repository.getCapaWork(
          input.id,
          input.scopes.read,
          input.scopes.create,
        );
        if (!item) throw new DomainError('not_found', 'CAPA work item not found');
        return { statusCode: 200, body: projectItem(item, context) };
      },
    }),
  ];
}
