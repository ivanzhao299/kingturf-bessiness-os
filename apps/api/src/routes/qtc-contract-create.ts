import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiDependencies, ApiRequest } from '../app.ts';
import { defineRoute, type RouteDefinition } from './types.ts';

type Qtc = NonNullable<ApiDependencies['quoteToCash']>;
type CreateContract = Qtc['createContract'];
type Input = Readonly<Parameters<CreateContract>[0]>;
type ScopeContext = Readonly<Parameters<CreateContract>[2]>;
type ValidatedContract = Readonly<{
  repository: Pick<Qtc, 'createContract'>;
  createContract: CreateContract;
  input: Input;
  key: Parameters<CreateContract>[1];
  scopeContext: ScopeContext;
}>;
type Context = Readonly<{
  repository: () => Pick<Qtc, 'createContract' | 'addContractPaymentPlan'>;
  rawId?: string;
  body: Readonly<Record<string, unknown>>;
  authorization: AuthorizationContext;
  authorizeScope: (capability: PermissionKey) => ScopeContext;
  correlationId: Parameters<CreateContract>[3];
  mutationDto: <T extends Record<string, unknown>>(
    value: T,
    authorization: AuthorizationContext,
    readCapability: PermissionKey,
  ) => Partial<T>;
  parsers: Readonly<{
    allow: (body: Record<string, unknown>, fields: readonly string[]) => void;
    uuid: (value: unknown, name: string) => string;
    string: (value: unknown, name: string) => string;
    jsonObject: (value: unknown, name: string) => Input['content'];
    array: (value: unknown, name: string) => readonly unknown[];
    objectBody: (value: unknown) => Record<string, unknown>;
    decimal: (value: unknown, name: string) => string;
    idempotency: (request: ApiRequest) => string;
  }>;
}>;

function createContractRoute(context: Context): RouteDefinition {
  return defineRoute({
    method: 'POST',
    match: (pathname) => (pathname === '/api/v1/contracts' ? { params: [] } : null),
    validate: (request): ValidatedContract => {
      context.parsers.allow(context.body, [
        'customerId',
        'opportunityId',
        'contractNumber',
        'quoteRevisionId',
        'quoteSnapshotId',
        'content',
        'paymentPlanStages',
      ]);
      const repository = context.repository();
      const createContract = repository.createContract;
      const inputFields = {
        customerId: context.parsers.uuid(context.body.customerId, 'customerId'),
        opportunityId: context.parsers.uuid(context.body.opportunityId, 'opportunityId'),
        contractNumber: context.parsers.string(context.body.contractNumber, 'contractNumber'),
        quoteRevisionId: context.parsers.uuid(context.body.quoteRevisionId, 'quoteRevisionId'),
        quoteSnapshotId: context.parsers.uuid(context.body.quoteSnapshotId, 'quoteSnapshotId'),
        content: context.parsers.jsonObject(context.body.content, 'content'),
      };
      const rawPaymentPlanStages = context.body.paymentPlanStages;
      if (!Array.isArray(rawPaymentPlanStages) || rawPaymentPlanStages.length === 0)
        throw new DomainError('invalid_request', 'New contracts require a payment plan');
      const paymentPlanStages: Input['paymentPlanStages'] = context.parsers
        .array(rawPaymentPlanStages, 'paymentPlanStages')
        .map((raw, index) => {
          const stage = context.parsers.objectBody(raw);
          context.parsers.allow(stage, [
            'stageCode',
            'dueEvent',
            'dueAt',
            'cumulativeKind',
            'cumulativeRatio',
            'cumulativeFixedAmount',
          ]);
          const dueEvent = context.parsers.string(
            stage.dueEvent,
            `paymentPlanStages[${String(index)}].dueEvent`,
          );
          const cumulativeKind = context.parsers.string(
            stage.cumulativeKind,
            `paymentPlanStages[${String(index)}].cumulativeKind`,
          );
          if (
            dueEvent !== 'ORDER_RELEASE' &&
            dueEvent !== 'SHIPMENT' &&
            dueEvent !== 'CALENDAR_DATE'
          )
            throw new DomainError('invalid_request', 'Invalid payment plan due event');
          if (cumulativeKind !== 'RATIO' && cumulativeKind !== 'FIXED')
            throw new DomainError('invalid_request', 'Invalid payment plan cumulative kind');
          const dueAt =
            stage.dueAt === undefined || stage.dueAt === null
              ? null
              : context.parsers.string(stage.dueAt, `paymentPlanStages[${String(index)}].dueAt`);
          if (dueAt !== null && !/^\d{4}-\d{2}-\d{2}$/u.test(dueAt))
            throw new DomainError('invalid_request', 'Payment plan due date must use YYYY-MM-DD');
          const ratio =
            stage.cumulativeRatio === undefined || stage.cumulativeRatio === null
              ? null
              : context.parsers.string(stage.cumulativeRatio, 'cumulativeRatio');
          if (ratio !== null && !/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,12})?$/u.test(ratio))
            throw new DomainError(
              'invalid_request',
              'Cumulative ratio must use at most 12 decimals',
            );
          return {
            stageCode: context.parsers.string(
              stage.stageCode,
              `paymentPlanStages[${String(index)}].stageCode`,
            ),
            dueEvent,
            dueAt,
            cumulativeKind,
            cumulativeRatio: ratio,
            cumulativeFixedAmount:
              stage.cumulativeFixedAmount === undefined || stage.cumulativeFixedAmount === null
                ? null
                : context.parsers.decimal(stage.cumulativeFixedAmount, 'cumulativeFixedAmount'),
          };
        });
      const input: Input = {
        ...inputFields,
        paymentPlanStages,
      };
      const key = context.parsers.idempotency(request);
      const scopeContext = context.authorizeScope('contract:revise');
      return { repository, createContract, input, key, scopeContext };
    },
    handler: async (_request, _match, validated) => {
      const result = await validated.createContract.call(
        validated.repository,
        validated.input,
        validated.key,
        validated.scopeContext,
        context.correlationId,
      );
      return {
        statusCode: 201,
        body: context.mutationDto(result, context.authorization, 'contract:read'),
      };
    },
  });
}

function addPaymentPlanRoute(context: Context): RouteDefinition {
  return defineRoute({
    method: 'POST',
    match: (pathname) =>
      /^\/api\/v1\/contracts\/([0-9a-f-]+)\/payment-plan$/u.exec(pathname) ? { params: [] } : null,
    validate: (request) => {
      context.parsers.allow(context.body, ['paymentPlanStages']);
      if (
        !Array.isArray(context.body.paymentPlanStages) ||
        context.body.paymentPlanStages.length === 0
      )
        throw new DomainError('invalid_request', 'A payment plan requires at least one stage');
      const stages: Input['paymentPlanStages'] = context.parsers
        .array(context.body.paymentPlanStages, 'paymentPlanStages')
        .map((raw, index) => {
          const stage = context.parsers.objectBody(raw);
          context.parsers.allow(stage, [
            'stageCode',
            'dueEvent',
            'dueAt',
            'cumulativeKind',
            'cumulativeRatio',
            'cumulativeFixedAmount',
          ]);
          const dueEvent = context.parsers.string(
            stage.dueEvent,
            `paymentPlanStages[${String(index)}].dueEvent`,
          );
          const cumulativeKind = context.parsers.string(
            stage.cumulativeKind,
            `paymentPlanStages[${String(index)}].cumulativeKind`,
          );
          if (
            dueEvent !== 'ORDER_RELEASE' &&
            dueEvent !== 'SHIPMENT' &&
            dueEvent !== 'CALENDAR_DATE'
          )
            throw new DomainError('invalid_request', 'Invalid payment plan due event');
          if (cumulativeKind !== 'RATIO' && cumulativeKind !== 'FIXED')
            throw new DomainError('invalid_request', 'Invalid payment plan cumulative kind');
          const dueAt =
            stage.dueAt === undefined || stage.dueAt === null
              ? null
              : context.parsers.string(stage.dueAt, `paymentPlanStages[${String(index)}].dueAt`);
          if (dueAt !== null && !/^\d{4}-\d{2}-\d{2}$/u.test(dueAt))
            throw new DomainError('invalid_request', 'Payment plan date must use YYYY-MM-DD');
          const ratio =
            stage.cumulativeRatio === undefined || stage.cumulativeRatio === null
              ? null
              : context.parsers.string(stage.cumulativeRatio, 'cumulativeRatio');
          if (ratio !== null && !/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,12})?$/u.test(ratio))
            throw new DomainError(
              'invalid_request',
              'Cumulative ratio must use at most 12 decimals',
            );
          return {
            stageCode: context.parsers.string(stage.stageCode, 'stageCode'),
            dueEvent,
            dueAt,
            cumulativeKind,
            cumulativeRatio: ratio,
            cumulativeFixedAmount:
              stage.cumulativeFixedAmount === undefined || stage.cumulativeFixedAmount === null
                ? null
                : context.parsers.decimal(stage.cumulativeFixedAmount, 'cumulativeFixedAmount'),
          };
        });
      const repository = context.repository();
      const addContractPaymentPlan = repository.addContractPaymentPlan;
      const id = context.parsers.uuid(context.rawId, 'contractRevisionId');
      const key = context.parsers.idempotency(request);
      const scopeContext = context.authorizeScope('contract:revise');
      return { repository, addContractPaymentPlan, id, stages, key, scopeContext };
    },
    handler: async (_request, _match, validated) => {
      const result = await validated.addContractPaymentPlan.call(
        validated.repository,
        validated.id,
        validated.stages,
        validated.key,
        validated.scopeContext,
        context.correlationId,
      );
      return {
        statusCode: 201,
        body: context.mutationDto(result, context.authorization, 'contract:read'),
      };
    },
  });
}

export function qtcContractCreateRoutes(context: Context): readonly RouteDefinition[] {
  return [createContractRoute(context), addPaymentPlanRoute(context)];
}
