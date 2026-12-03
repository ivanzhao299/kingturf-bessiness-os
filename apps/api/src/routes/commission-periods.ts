import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiDependencies, ApiRequest } from '../app.ts';
import type { authorizeQuery } from '../policy.ts';
import { defineRoute, type RouteDefinition } from './types.ts';

type Repository = NonNullable<ApiDependencies['commissions']>;
type ScopeContext = Parameters<Repository['listPeriods']>[0];
type Context = Readonly<{
  repository: () => Repository;
  authorization: AuthorizationContext;
  authorizeQuery: typeof authorizeQuery;
  correlationId: string;
  parsers: Readonly<{
    objectBody: (value: unknown) => Record<string, unknown>;
    allow: (body: Record<string, unknown>, fields: readonly string[]) => void;
    string: (value: unknown, name: string) => string;
    uuid: (value: unknown, name: string) => string;
    idempotency: (request: ApiRequest) => string;
  }>;
  permittedDto: <T extends Record<string, unknown>>(
    value: T,
    fields: readonly string[] | null,
  ) => Partial<T>;
  mutationDto: <T extends Record<string, unknown>>(
    value: T,
    authorization: AuthorizationContext,
    read: PermissionKey,
  ) => Partial<T>;
}>;

const month = (value: unknown, name: string) => {
  const parsed = typeof value === 'string' ? value.trim() : '';
  if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/u.test(parsed))
    throw new DomainError('invalid_request', `${name} must use YYYY-MM`);
  return parsed;
};

export function commissionPeriodRoutes(context: Context): readonly RouteDefinition[] {
  const makeScope = (capability: PermissionKey): ScopeContext => {
    const grant = context.authorizeQuery(context.authorization, capability);
    return { actor: context.authorization.actor, scopes: grant.scopes, anchors: grant.anchors };
  };
  return [
    defineRoute({
      method: 'GET',
      match: (path) => (path === '/api/v1/commission-periods' ? { params: [] } : null),
      validate: () => ({ repo: context.repository(), scope: makeScope('commission:read') }),
      handler: async (_request, _match, input) => {
        const items = await input.repo.listPeriods(input.scope);
        const fields = context.authorization.permissions.get('commission:read')?.fields ?? null;
        return {
          statusCode: 200,
          body: { items: items.map((item) => context.permittedDto(item, fields)) },
        };
      },
    }),
    defineRoute({
      method: 'GET',
      match: (path) => (path === '/api/v1/commission-supplements' ? { params: [] } : null),
      validate: () => ({ repo: context.repository(), scope: makeScope('commission:read') }),
      handler: async (_request, _match, input) => {
        const items = await input.repo.listSupplements(input.scope);
        const fields = context.authorization.permissions.get('commission:read')?.fields ?? null;
        return {
          statusCode: 200,
          body: { items: items.map((item) => context.permittedDto(item, fields)) },
        };
      },
    }),
    ...(['open', 'close'] as const).map((action) =>
      defineRoute({
        method: 'POST',
        match: (path) => {
          const found =
            /^\/api\/v1\/commission-periods\/([0-9]{4}-(?:0[1-9]|1[0-2]))\/(open|close)$/u.exec(
              path,
            );
          const period = found?.[1];
          return period !== undefined && found?.[2] === action ? { params: [period] } : null;
        },
        validate: (_request, match) => {
          const repo = context.repository();
          const scope = makeScope('commission:period-manage');
          return { repo, scope, period: month(match.params[0], 'period') };
        },
        handler: async (_request, _match, input) => {
          const result = await (action === 'open'
            ? input.repo.openPeriod(input.period, input.scope, context.correlationId)
            : input.repo.closePeriod(input.period, input.scope, context.correlationId));
          return {
            statusCode: 201,
            body: context.mutationDto(result, context.authorization, 'commission:read'),
          };
        },
      }),
    ),
    defineRoute({
      method: 'POST',
      match: (path) => (path === '/api/v1/commission-supplements' ? { params: [] } : null),
      validate: (request) => {
        const body = context.parsers.objectBody(request.body);
        context.parsers.allow(body, [
          'salesOrderId',
          'beneficiaryEmployeeId',
          'policyVersionId',
          'attributionPeriod',
          'postingPeriod',
          'reason',
        ]);
        const grant = context.authorizeQuery(
          context.authorization,
          'commission:accrue',
          Object.keys(body),
        );
        const repo = context.repository();
        return {
          repo,
          key: context.parsers.idempotency(request),
          scope: {
            actor: context.authorization.actor,
            scopes: grant.scopes,
            anchors: grant.anchors,
          },
          input: {
            salesOrderId: context.parsers.uuid(body.salesOrderId, 'salesOrderId'),
            beneficiaryEmployeeId: context.parsers.uuid(
              body.beneficiaryEmployeeId,
              'beneficiaryEmployeeId',
            ),
            policyVersionId: context.parsers.uuid(body.policyVersionId, 'policyVersionId'),
            attributionPeriod: month(body.attributionPeriod, 'attributionPeriod'),
            postingPeriod: month(body.postingPeriod, 'postingPeriod'),
            reason: context.parsers.string(body.reason, 'reason'),
          },
        };
      },
      handler: async (_request, _match, input) => {
        const result = await input.repo.requestSupplement(
          input.input,
          input.key,
          input.scope,
          context.correlationId,
        );
        return {
          statusCode: 201,
          body: context.mutationDto(result, context.authorization, 'commission:read'),
        };
      },
    }),
    defineRoute({
      method: 'POST',
      match: (path) => {
        const found = /^\/api\/v1\/commission-supplements\/([0-9a-f-]+)\/approve$/u.exec(path);
        const id = found?.[1];
        return id === undefined ? null : { params: [id] };
      },
      validate: (_request, match) => ({
        repo: context.repository(),
        scope: makeScope('commission:period-manage'),
        id: context.parsers.uuid(match.params[0], 'supplementId'),
      }),
      handler: async (_request, _match, input) => {
        const approved = await input.repo.approveSupplement(
          input.id,
          input.scope,
          context.correlationId,
        );
        const result = await input.repo.accrue(
          {
            salesOrderId: approved.sales_order_id,
            beneficiaryEmployeeId: approved.beneficiary_employee_id,
            policyVersionId: approved.policy_version_id,
            accountingPeriod: approved.attribution_period,
            supplementAdjustmentId: input.id,
          },
          `commission-supplement:${input.id}`,
          input.scope,
          context.correlationId,
        );
        return {
          statusCode: 201,
          body: context.mutationDto(result, context.authorization, 'commission:read'),
        };
      },
    }),
  ];
}
