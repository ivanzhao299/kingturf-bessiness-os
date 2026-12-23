import type { AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiDependencies, ApiRequest } from '../app.ts';
import type { AuthorizedQuery } from '../policy.ts';
import { defineRoute, type RouteDefinition } from './types.ts';
import { costError } from '../turf-field-measurement.ts';

type QuoteRepository = Pick<
  NonNullable<ApiDependencies['commercial']>,
  'createQuote' | 'evaluateQuotePolicy'
>;
type QuoteContext = Readonly<{
  repository: QuoteRepository;
  authorization: AuthorizationContext;
  correlationId: string;
  authorize: (capability: PermissionKey, fields: readonly string[]) => AuthorizedQuery;
  mutationDto: (value: Record<string, unknown>, capability?: PermissionKey) => unknown;
  parsers: Readonly<{
    objectBody: (body: unknown) => Record<string, unknown>;
    allow: (body: Record<string, unknown>, fields: readonly string[]) => void;
    uuid: (value: unknown, name: string) => string;
    string: (value: unknown, name: string) => string;
    decimal: (value: unknown, name: string, nonnegative?: boolean) => string;
    currency: (value: unknown) => string;
    integer: (value: unknown, name: string, minimum: number, maximum: number) => number;
    timestamp: (value: unknown, name: string) => string;
    array: (value: unknown, name: string) => readonly unknown[];
    jsonObject: (value: unknown, name: string) => Record<string, never>;
    idempotency: (request: ApiRequest) => string;
  }>;
}>;
// U3-COM-3（ADR-0015）：三助手导出供 fastify/quotes.ts 复用——同一解析链保证
// fastify 轨与 legacy 轨校验语义/消息逐字节一致（additive export，零行为变更）。
export const quoteFields = [
  'quoteNumber',
  'opportunityId',
  'ctrVersionId',
  'technicalSolutionRevisionId',
  'costDecisionId',
  'policyVersionId',
  'policyEvaluationId',
  'currency',
  'subtotal',
  'discount',
  'total',
  'costTotal',
  'margin',
  'marginBasisPoints',
  'validUntil',
  'lines',
  'fieldProject',
] as const;

export function bodyAndLines(
  context: QuoteContext,
  request: ApiRequest,
  capability: PermissionKey,
) {
  const p = context.parsers;
  const body = p.objectBody(request.body);
  p.allow(body, quoteFields);
  const grant = context.authorize(capability, Object.keys(body));
  const lines = p.array(body.lines, 'lines').map((candidate, index) => {
    const line = p.jsonObject(candidate, `lines[${String(index)}]`);
    return {
      description: p.string(line.description, 'description'),
      quantity: p.decimal(line.quantity, 'quantity'),
      unitCode: p.string(line.unitCode, 'unitCode'),
      unitPrice: p.decimal(line.unitPrice, 'unitPrice'),
      total: p.decimal(line.total, 'total'),
    };
  });
  return { body, grant, lines };
}

export function quoteValues(context: QuoteContext, body: Record<string, unknown>) {
  const p = context.parsers;
  if (body.fieldProject !== undefined && body.fieldProject !== true)
    return costError('场地报价标识无效');
  return {
    ...(body.fieldProject === true ? { fieldProject: true as const } : {}),
    quoteNumber: p.string(body.quoteNumber, 'quoteNumber'),
    opportunityId: p.uuid(body.opportunityId, 'opportunityId'),
    ctrVersionId: p.uuid(body.ctrVersionId, 'ctrVersionId'),
    technicalSolutionRevisionId: p.uuid(
      body.technicalSolutionRevisionId,
      'technicalSolutionRevisionId',
    ),
    costDecisionId: p.uuid(body.costDecisionId, 'costDecisionId'),
    policyVersionId: p.uuid(body.policyVersionId, 'policyVersionId'),
    policyEvaluationId: p.uuid(body.policyEvaluationId, 'policyEvaluationId'),
    currency: p.currency(body.currency),
    subtotal: p.decimal(body.subtotal, 'subtotal'),
    discount: p.decimal(body.discount, 'discount'),
    total: p.decimal(body.total, 'total'),
    costTotal: p.decimal(body.costTotal, 'costTotal'),
    margin: p.decimal(body.margin, 'margin', false),
    marginBasisPoints: p.integer(body.marginBasisPoints, 'marginBasisPoints', -100000, 10000),
    validUntil: p.timestamp(body.validUntil, 'validUntil'),
  };
}

export function quoteWriteRoutes(context: QuoteContext): readonly RouteDefinition[] {
  const p = context.parsers;
  return [
    defineRoute({
      method: 'POST',
      match: (pathname) =>
        pathname === '/api/v1/quotes/policy-evaluation' ? { params: [] } : null,
      validate: (request) => {
        const body = p.objectBody(request.body);
        p.allow(body, ['policyVersionId', 'costDecisionId', 'discount', 'lines']);
        const grant = context.authorize('quote:create', Object.keys(body));
        const lines = p.array(body.lines, 'lines').map((entry, index) => {
          const line = p.jsonObject(entry, `lines[${String(index)}]`);
          return {
            ...(Object.hasOwn(line, 'description')
              ? { description: p.string(line.description, 'description') }
              : {}),
            quantity: p.decimal(line.quantity, 'quantity'),
            ...(Object.hasOwn(line, 'unitCode')
              ? { unitCode: p.string(line.unitCode, 'unitCode') }
              : {}),
            unitPrice: p.decimal(line.unitPrice, 'unitPrice'),
          };
        });
        return {
          grant,
          input: {
            policyVersionId: p.uuid(body.policyVersionId, 'policyVersionId'),
            costDecisionId: p.uuid(body.costDecisionId, 'costDecisionId'),
            discount: p.decimal(body.discount, 'discount'),
            lines,
            idempotencyKey: p.idempotency(request),
          },
        };
      },
      handler: async (_request, _match, input) => ({
        statusCode: 201,
        body: context.mutationDto(
          await context.repository.evaluateQuotePolicy(
            input.input,
            context.authorization.actor,
            input.grant.scopes,
            input.grant.anchors,
            context.correlationId,
          ),
          'sales-policy:read',
        ),
      }),
    }),
    defineRoute({
      method: 'POST',
      match: (pathname) => (pathname === '/api/v1/quotes' ? { params: [] } : null),
      validate: (request) => {
        const { body, grant, lines } = bodyAndLines(context, request, 'quote:create');
        return { grant, input: { ...quoteValues(context, body), lines } };
      },
      handler: async (_request, _match, input) => ({
        statusCode: 201,
        body: context.mutationDto(
          await context.repository.createQuote(
            input.input,
            context.authorization.actor,
            input.grant.scopes,
            input.grant.anchors,
            context.correlationId,
          ),
        ),
      }),
    }),
    defineRoute({
      method: 'POST',
      match: (pathname) => {
        const match = /^\/api\/v1\/quotes\/([0-9a-f-]+)\/revisions$/u.exec(pathname);
        return match ? { params: match.slice(1) } : null;
      },
      validate: (request, match) => {
        const { body, grant, lines } = bodyAndLines(context, request, 'quote:update');
        const quoteId = context.parsers.uuid(match.params[0], 'quoteId');
        return { grant, input: { quoteId, ...quoteValues(context, body), lines } };
      },
      handler: async (_request, _match, input) => ({
        statusCode: 201,
        body: context.mutationDto(
          await context.repository.createQuote(
            input.input,
            context.authorization.actor,
            input.grant.scopes,
            input.grant.anchors,
            context.correlationId,
          ),
        ),
      }),
    }),
  ];
}
