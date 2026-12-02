import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { ApiDependencies } from '../app.ts';
import { permittedDto } from '../app-values.ts';
import type { authorizeQuery } from '../policy.ts';
import { defineRoute, type RouteDefinition } from './types.ts';

const DETAIL_NESTED_COLLECTIONS = [
  'versions',
  'translations',
  'deliveryReceipts',
  'reviewEvents',
  'dispatches',
] as const;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

export function projectBusinessDocumentDetail(
  value: Record<string, unknown>,
  fields: readonly string[] | null,
): Record<string, unknown> {
  if (fields === null) return value;
  const directFields = fields.filter((field) => !field.includes('.'));
  const projected = permittedDto(value, directFields) as Record<string, unknown>;
  for (const key of DETAIL_NESTED_COLLECTIONS) {
    const nestedFields = fields
      .filter((field) => field.startsWith(`${key}.`))
      .map((field) => field.slice(key.length + 1));
    const direct = fields.includes(key);
    if (!direct && nestedFields.length === 0) continue;
    const collection = value[key];
    if (!Array.isArray(collection)) continue;
    projected[key] = collection.map((item): unknown => {
      if (isPlainRecord(item)) return permittedDto(item, nestedFields);
      return item as unknown;
    });
  }
  return projected;
}

type Repository = Pick<
  NonNullable<ApiDependencies['businessDocuments']>,
  'listConnectors' | 'activityLog' | 'list' | 'referenceData' | 'get'
>;
type ListRepository = Pick<NonNullable<ApiDependencies['businessDocuments']>, 'list'> &
  Partial<Pick<NonNullable<ApiDependencies['businessDocuments']>, 'listPage'>>;
type ListConnectorsContext = Readonly<{
  repository: () => Repository;
  authorization: AuthorizationContext;
  canConfigure: boolean;
}>;
type ValidatedListConnectors = Readonly<{
  repository: Repository;
  method: Repository['listConnectors'];
  args: Parameters<Repository['listConnectors']>;
}>;
export function businessDocumentConnectorReadRoutes(
  context: ListConnectorsContext,
): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) => (pathname === '/api/v1/document-connectors' ? { params: [] } : null),
      validate: (): ValidatedListConnectors => {
        const repository = context.repository();
        const method = repository.listConnectors;
        const args: Parameters<Repository['listConnectors']> = [
          context.authorization.actor,
          context.canConfigure,
        ];
        return { repository, method, args };
      },
      handler: async (_request, _match, validated) => {
        const result: Awaited<ReturnType<Repository['listConnectors']>> =
          await validated.method.call(validated.repository, ...validated.args);
        return { statusCode: 200, body: { items: result } };
      },
    }),
  ];
}

type ActivityLogContext = Readonly<{
  repository: () => Repository;
  authorization: AuthorizationContext;
  parsers: Readonly<{
    uuid: (value: unknown, name: string) => string;
  }>;
}>;
type ValidatedActivityLog = Readonly<{
  repository: Repository;
  method: Repository['activityLog'];
  args: Parameters<Repository['activityLog']>;
}>;
export function businessDocumentActivityLogReadRoutes(
  context: ActivityLogContext,
): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) =>
        pathname === '/api/v1/business-document-activity' ? { params: [] } : null,
      validate: (request): ValidatedActivityLog => {
        const q = request.query ?? {};
        const requestedLimit = q.limit === undefined ? undefined : Number(q.limit);
        if (
          requestedLimit !== undefined &&
          (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 200)
        )
          throw new DomainError('invalid_request', 'limit must be an integer between 1 and 200');
        const repository = context.repository();
        const method = repository.activityLog;
        const args: Parameters<Repository['activityLog']> = [
          context.authorization.actor,
          {
            ...(q.documentId
              ? { documentId: context.parsers.uuid(q.documentId, 'documentId') }
              : {}),
            ...(q.actorId ? { actorId: context.parsers.uuid(q.actorId, 'actorId') } : {}),
            ...(requestedLimit === undefined ? {} : { limit: requestedLimit }),
          },
        ];
        return { repository, method, args };
      },
      handler: async (_request, _match, validated) => {
        const result: Awaited<ReturnType<Repository['activityLog']>> = await validated.method.call(
          validated.repository,
          ...validated.args,
        );
        return { statusCode: 200, body: { items: result } };
      },
    }),
  ];
}

type ListContext = Readonly<{
  repository: () => ListRepository;
  authorization: AuthorizationContext;
  grant: ReturnType<typeof authorizeQuery>;
}>;
type ValidatedList = Readonly<{
  repository: ListRepository;
  run: () => Promise<unknown>;
  page: boolean;
  fields: readonly string[] | null;
}>;
export function businessDocumentListReadRoutes(context: ListContext): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) => (pathname === '/api/v1/business-documents' ? { params: [] } : null),
      validate: (request): ValidatedList => {
        const repository = context.repository();
        const query = request.query ?? {};
        const page =
          query.limit !== undefined || query.cursor !== undefined || query.q !== undefined;
        const commonContext = {
          actor: context.authorization.actor,
          scopes: context.grant.scopes,
        };
        const fields =
          context.authorization.permissions.get('business-document:read')?.fields ?? null;
        if (!page) {
          const method = repository.list;
          const route = query.route;
          return {
            repository,
            run: () => method.call(repository, route, commonContext),
            page: false,
            fields,
          };
        }
        const limit = query.limit === undefined ? 8 : Number(query.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100)
          throw new DomainError('invalid_request', 'Invalid document page size');
        if (query.cursor !== undefined && !/^[0-9a-f-]{36}$/iu.test(query.cursor))
          throw new DomainError('invalid_request', 'Invalid document cursor');
        if ((query.q?.length ?? 0) > 200)
          throw new DomainError('invalid_request', 'Document search is too long');
        const listPage = repository.listPage;
        if (!listPage)
          throw Object.assign(new Error('Business document paging unavailable'), {
            statusCode: 503,
          });
        return {
          repository,
          run: () =>
            listPage.call(repository, query.route, commonContext, {
              limit,
              ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
              ...(query.q === undefined ? {} : { query: query.q }),
              searchTitle: fields === null || fields.includes('title'),
            }),
          page: true,
          fields,
        };
      },
      handler: async (_request, _match, validated) => {
        const result: unknown = await validated.run();
        if (validated.page) {
          const project = (item: Record<string, unknown>) => permittedDto(item, validated.fields);
          const page = result as {
            items: readonly Record<string, unknown>[];
            nextCursor: string | null;
            total: number;
          };
          return {
            statusCode: 200,
            body: { ...page, items: page.items.map(project) },
          };
        }
        const legacyItems =
          validated.fields !== null && Array.isArray(result)
            ? result.map((item) => permittedDto(item as Record<string, unknown>, validated.fields))
            : result;
        return {
          statusCode: 200,
          body: { items: legacyItems },
        };
      },
    }),
  ];
}

type ReferenceDataContext = Readonly<{
  repository: () => Repository;
  authorization: AuthorizationContext;
  grant: ReturnType<typeof authorizeQuery>;
}>;
type ValidatedReferenceData = Readonly<{
  repository: Repository;
  method: Repository['referenceData'];
  args: Parameters<Repository['referenceData']>;
}>;
export function businessDocumentReferenceReadRoutes(
  context: ReferenceDataContext,
): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) =>
        pathname === '/api/v1/business-documents/reference-data' ? { params: [] } : null,
      validate: (): ValidatedReferenceData => {
        if (!context.grant.scopes.some((scope) => scope === 'COMPANY' || scope === 'GROUP'))
          throw new DomainError(
            'forbidden',
            'Business document reference data requires company or group scope',
          );
        const repository = context.repository();
        const method = repository.referenceData;
        const args: Parameters<Repository['referenceData']> = [
          {
            actor: context.authorization.actor,
            scopes: context.grant.scopes,
          },
        ];
        return { repository, method, args };
      },
      handler: async (_request, _match, validated) => {
        const result: Awaited<ReturnType<Repository['referenceData']>> =
          await validated.method.call(validated.repository, ...validated.args);
        return { statusCode: 200, body: result };
      },
    }),
  ];
}

type GetContext = Readonly<{
  repository: () => Repository;
  authorization: AuthorizationContext;
  grant: ReturnType<typeof authorizeQuery>;
  parsers: Readonly<{
    uuid: (value: unknown, name: string) => string;
  }>;
}>;
type ValidatedGet = Readonly<{
  repository: Repository;
  method: Repository['get'];
  args: Parameters<Repository['get']>;
  fields: readonly string[] | null;
}>;
export function businessDocumentDetailReadRoutes(context: GetContext): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) => {
        const match = /^\/api\/v1\/business-documents\/([0-9a-f-]+)$/u.exec(pathname);
        return match ? { params: match.slice(1) } : null;
      },
      validate: (_request, match): ValidatedGet => {
        const repository = context.repository();
        const method = repository.get;
        const args: Parameters<Repository['get']> = [
          context.parsers.uuid(match.params[0], 'documentId'),
          {
            actor: context.authorization.actor,
            scopes: context.grant.scopes,
            includeAudit: context.authorization.permissions.has('business-document:audit'),
          },
        ];
        return {
          repository,
          method,
          args,
          fields: context.authorization.permissions.get('business-document:read')?.fields ?? null,
        };
      },
      handler: async (_request, _match, validated) => {
        const result: Awaited<ReturnType<Repository['get']>> = await validated.method.call(
          validated.repository,
          ...validated.args,
        );
        const rawResult: unknown = result;
        if (!isPlainRecord(rawResult)) return { statusCode: 200, body: rawResult };
        return {
          statusCode: 200,
          body: projectBusinessDocumentDetail(rawResult, validated.fields),
        };
      },
    }),
  ];
}
