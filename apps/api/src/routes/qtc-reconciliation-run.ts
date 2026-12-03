import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { JsonObject, PermissionKey } from '@kingturf/types';
import type { ApiDependencies, ApiRequest } from '../app.ts';
import { canReadFinField } from '../qtc-read-repositories.ts';
import { ReconciliationPreviewConflict } from '../qtc-repositories.ts';
import { defineRoute, type RouteDefinition } from './types.ts';

type Qtc = NonNullable<ApiDependencies['quoteToCash']>;
type Reconcile = Qtc['reconcile'];
type Input = Readonly<Parameters<Reconcile>[0]>;
type ScopeContext = Readonly<Parameters<Reconcile>[2]>;
type Repository = Pick<Qtc, 'reconcile' | 'previewReconciliation'>;
type ValidatedRun = Readonly<{
  repository: Repository;
  reconcile: Reconcile;
  input: Input;
  key: Parameters<Reconcile>[1];
  scopeContext: ScopeContext;
}>;
type Context = Readonly<{
  repository: () => Repository;
  body: Readonly<Record<string, unknown>>;
  authorization: AuthorizationContext;
  authorizeScope: (capability: PermissionKey) => ScopeContext;
  correlationId: Parameters<Reconcile>[3];
  mutationDto: <T extends Record<string, unknown>>(
    value: T,
    authorization: AuthorizationContext,
    readCapability: PermissionKey,
  ) => Partial<T>;
  parsers: Readonly<{
    allow: (body: Record<string, unknown>, fields: readonly string[]) => void;
    uuid: (value: unknown, name: string) => string;
    fingerprint: (value: unknown) => string;
    idempotency: (request: ApiRequest) => string;
  }>;
}>;

function requireFinancialReadFields(context: Context): void {
  const paymentFields = context.authorization.permissions.get('bank-payment:read')?.fields ?? null;
  const arFields = context.authorization.permissions.get('ar:read')?.fields ?? null;
  if (
    !canReadFinField(paymentFields, 'currency') ||
    !canReadFinField(paymentFields, 'remaining_amount', 'remainingAmount') ||
    !canReadFinField(arFields, 'currency') ||
    !canReadFinField(arFields, 'remaining_amount', 'remainingAmount')
  )
    throw new DomainError('forbidden', 'Financial read field permission denied');
}

export function qtcReconciliationRunRoutes(context: Context): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: 'POST',
      match: (pathname) => (pathname === '/api/v1/reconciliation-previews' ? { params: [] } : null),
      validate: () => {
        context.parsers.allow(context.body, ['paymentId']);
        const paymentId = context.parsers.uuid(context.body.paymentId, 'paymentId');
        const repository = context.repository();
        const previewReconciliation = repository.previewReconciliation;
        const scopeContext = context.authorizeScope('reconciliation:run');
        const paymentRead = context.authorizeScope('bank-payment:read');
        const arRead = context.authorizeScope('ar:read');
        requireFinancialReadFields(context);
        return {
          repository,
          previewReconciliation,
          paymentId,
          scopeContext: { ...scopeContext, paymentRead, arRead },
        };
      },
      handler: async (_request, _match, validated) => ({
        statusCode: 200,
        body: await validated.previewReconciliation.call(
          validated.repository,
          validated.paymentId,
          validated.scopeContext,
        ),
      }),
    }),
    defineRoute({
      method: 'POST',
      match: (pathname) => (pathname === '/api/v1/reconciliation-runs' ? { params: [] } : null),
      validate: (request): ValidatedRun => {
        context.parsers.allow(context.body, ['paymentId', 'previewFingerprint']);
        const repository = context.repository();
        const reconcile = repository.reconcile;
        const input: Input = {
          paymentId: context.parsers.uuid(context.body.paymentId, 'paymentId'),
          previewFingerprint: context.parsers.fingerprint(context.body.previewFingerprint),
        };
        const key = context.parsers.idempotency(request);
        const scopeContext = context.authorizeScope('reconciliation:run');
        const paymentRead = context.authorizeScope('bank-payment:read');
        const arRead = context.authorizeScope('ar:read');
        requireFinancialReadFields(context);
        return {
          repository,
          reconcile,
          input,
          key,
          scopeContext: { ...scopeContext, paymentRead, arRead },
        };
      },
      handler: async (_request, _match, validated) => {
        let result: JsonObject;
        try {
          result = await validated.reconcile.call(
            validated.repository,
            validated.input,
            validated.key,
            validated.scopeContext,
            context.correlationId,
          );
        } catch (error) {
          if (error instanceof ReconciliationPreviewConflict) {
            return {
              statusCode: 409,
              body: {
                error: {
                  code: 'conflict',
                  message: error.message,
                  correlationId: context.correlationId,
                },
                preview: error.preview,
              },
            };
          }
          throw error;
        }
        return {
          statusCode: 201,
          body: context.mutationDto(result, context.authorization, 'reconciliation:read'),
        };
      },
    }),
  ];
}
