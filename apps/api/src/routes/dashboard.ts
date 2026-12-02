import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiDependencies } from '../app.ts';
import type { authorizeQuery } from '../policy.ts';
import { defineRoute, type RouteDefinition } from './types.ts';

type Repository = Pick<NonNullable<ApiDependencies['dashboard']>, 'get'>;
type Get = Repository['get'];
type Input = Readonly<Parameters<Get>[0]>;
type ScopeContext = Readonly<Parameters<Get>[1]>;
type Aggregate = Awaited<ReturnType<Get>>;
type ValidatedDashboard = Readonly<{
  repository: Repository;
  get: Get;
  input: Input;
  scopeContext: ScopeContext;
  visibleMetrics: ReadonlySet<string>;
  visibleDrilldowns: ReadonlySet<string>;
}>;
type Context = Readonly<{
  repository: () => Repository;
  authorization: AuthorizationContext;
  authorizeQuery: typeof authorizeQuery;
  parsers: Readonly<{
    timestamp: (value: unknown, name: string) => string;
    currency: (value: unknown) => string;
  }>;
}>;

const metricSources = {
  weightedForecast: ['opportunity:read', ['value', 'probabilityBasisPoints']],
  bookedRevenue: ['sales-order:read', ['total']],
  grossMargin: ['quote:read', ['margin']],
  cashCollected: ['reconciliation:read', ['amount']],
  invoiceOutstanding: ['ar:read', ['remainingAmount', 'documentType']],
  unappliedCredit: ['ar:read', ['remainingAmount', 'documentType']],
  openReceivable: ['ar:read', ['remainingAmount', 'documentType']],
  overdueReceivable: ['ar:read', ['remainingAmount', 'documentType', 'dueAt']],
  releasedOrders: ['sales-order:read', ['id']],
  activeRisks: ['risk:read', ['state']],
  criticalRisks: ['risk:read', ['state', 'severity']],
  commissionAccrued: ['commission:read', ['commissionAmount']],
  commissionPaid: ['commission:read', ['amount']],
  commissionClawedBack: ['commission:read', ['amount']],
} as const satisfies Record<string, readonly [PermissionKey, readonly string[]]>;

const sourceVisible = (
  authorization: AuthorizationContext,
  capability: PermissionKey,
  fields: readonly string[],
): boolean => {
  const grant = authorization.permissions.get(capability);
  return (
    grant !== undefined &&
    (grant.fields === null || fields.every((field) => grant.fields?.includes(field)))
  );
};

export function executiveDashboardRoutes(context: Context): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) => (pathname === '/api/v1/executive-dashboard' ? { params: [] } : null),
      validate: (request): ValidatedDashboard => {
        const grant = context.authorizeQuery(context.authorization, 'executive-dashboard:read');
        const from = context.parsers.timestamp(request.query?.from, 'from');
        const to = context.parsers.timestamp(request.query?.to, 'to');
        if (new Date(from).getTime() >= new Date(to).getTime())
          throw new DomainError('invalid_request', 'from must be before to');
        const repository = context.repository();
        const get = repository.get;
        const input: Input = {
          from,
          to,
          currency: context.parsers.currency(request.query?.currency),
        };
        const sources: Record<
          string,
          { scopes: ScopeContext['scopes']; anchors: ScopeContext['anchors'] }
        > = {};
        for (const [capability, required] of Object.values(metricSources)) {
          if (!sourceVisible(context.authorization, capability, required) || sources[capability])
            continue;
          const source = context.authorizeQuery(context.authorization, capability);
          sources[capability] = { scopes: source.scopes, anchors: source.anchors };
        }
        const scopeContext: ScopeContext = {
          actor: context.authorization.actor,
          scopes: grant.scopes,
          anchors: grant.anchors,
          sources,
        };
        const visibleMetrics = new Set(
          Object.entries(metricSources)
            .filter(([, [capability, fields]]) =>
              sourceVisible(context.authorization, capability, fields),
            )
            .map(([key]) => key),
        );
        const visibleDrilldowns = new Set<string>();
        if (
          sourceVisible(context.authorization, 'sales-order:read', ['id', 'orderNumber', 'total'])
        )
          visibleDrilldowns.add('orders');
        if (
          sourceVisible(context.authorization, 'ar:read', [
            'remainingAmount',
            'documentType',
            'dueAt',
            'documentNumber',
          ])
        )
          visibleDrilldowns.add('overdue');
        if (
          sourceVisible(context.authorization, 'risk:read', [
            'state',
            'severity',
            'score',
            'salesOrderId',
          ])
        )
          visibleDrilldowns.add('risks');
        return { repository, get, input, scopeContext, visibleMetrics, visibleDrilldowns };
      },
      handler: async (_request, _match, validated) => {
        const result: Aggregate = await validated.get.call(
          validated.repository,
          validated.input,
          validated.scopeContext,
        );
        const aggregate = result as Record<string, unknown>;
        const metrics = aggregate.metrics as Record<string, unknown>;
        const visibleMetrics = Object.fromEntries(
          Object.entries(metricSources)
            .filter(([key]) => validated.visibleMetrics.has(key))
            .map(([key]) => [key, metrics[key]]),
        );
        const drilldowns = aggregate.drilldowns as Record<string, unknown>;
        return {
          statusCode: 200,
          body: {
            filters: aggregate.filters,
            refreshedAt: aggregate.refreshedAt,
            metrics: visibleMetrics,
            drilldowns: {
              ...(validated.visibleDrilldowns.has('orders') ? { orders: drilldowns.orders } : {}),
              ...(validated.visibleDrilldowns.has('overdue')
                ? { overdue: drilldowns.overdue }
                : {}),
              ...(validated.visibleDrilldowns.has('risks') ? { risks: drilldowns.risks } : {}),
            },
          },
        };
      },
    }),
  ];
}
