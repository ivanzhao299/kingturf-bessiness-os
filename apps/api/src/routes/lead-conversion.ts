import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { PermissionKey } from '@kingturf/types';
import type { ApiDependencies } from '../app.ts';
import type { AuthorizedQuery } from '../policy.ts';
import { defineRoute, type RouteDefinition } from './types.ts';
import { guardRejection } from '../pg-rejections.ts';

type Repository = Pick<
  NonNullable<ApiDependencies['crm']>,
  'listConversionCustomers' | 'convertLead'
>;
type ConvertArgs = Parameters<Repository['convertLead']>;
type Input = ConvertArgs[1];
type Context = Readonly<{
  repository: Repository;
  authorization: AuthorizationContext;
  correlationId: string;
  authorize: (capability: PermissionKey) => AuthorizedQuery;
  parsers: Readonly<{
    objectBody: (body: unknown) => Record<string, unknown>;
    allow: (body: Record<string, unknown>, fields: readonly string[]) => void;
    boundedString: (value: unknown, name: string, maximum: number) => string;
    calendarDate: (value: unknown, name: string) => string;
    uuid: (value: unknown, name: string) => string;
    expectedVersion: (value: unknown) => number;
    string: (value: unknown, name: string) => string;
    decimal: (value: unknown, name: string) => string;
    currency: (value: unknown) => string;
    integer: (value: unknown, name: string, minimum: number, maximum: number) => number;
  }>;
}>;

const leadIdFromPath = (pathname: string, suffix: string): string | null => {
  const match = new RegExp('^/api/v1/leads/([0-9a-f-]+)/' + suffix + '$', 'u').exec(pathname);
  return match?.[1] ?? null;
};

export function leadConversionRoutes(context: Context): readonly RouteDefinition[] {
  const p = context.parsers;
  return [
    defineRoute({
      method: 'GET',
      match: (pathname) => {
        const id = leadIdFromPath(pathname, 'conversion-customers');
        return id ? { params: [id] } : null;
      },
      validate: (request, match) => {
        const grant = context.authorize('lead:convert');
        const query = p.string(request.query?.q, 'q').trim();
        if (query.length < 2)
          throw new DomainError('invalid_request', 'Search must contain at least two characters');
        return { grant, leadId: p.uuid(match.params[0], 'leadId'), query };
      },
      handler: async (_request, _match, input) => ({
        statusCode: 200,
        body: {
          items: await context.repository.listConversionCustomers(
            input.leadId,
            input.query,
            context.authorization.actor,
            input.grant.scopes,
            input.grant.anchors,
          ),
        },
      }),
    }),
    defineRoute({
      method: 'POST',
      match: (pathname) => {
        const id = leadIdFromPath(pathname, 'convert');
        return id ? { params: [id] } : null;
      },
      validate: (
        request,
        match,
      ): Readonly<{
        grant: AuthorizedQuery;
        leadId: string;
        key: string;
        input: Input;
      }> => {
        const grant = context.authorize('lead:convert');
        const key = request.headers?.['idempotency-key'];
        if (!key || key.length > 128)
          throw new DomainError(
            'invalid_request',
            'Idempotency-Key is required and must be at most 128 characters',
          );
        const body = p.objectBody(request.body);
        p.allow(body, [
          'customerId',
          'expectedVersion',
          'opportunityName',
          'value',
          'currency',
          'probabilityBasisPoints',
          'expectedCloseDate',
          'reason',
        ]);
        const input: Input = {
          customerId: p.uuid(body.customerId, 'customerId'),
          expectedVersion: p.expectedVersion(body.expectedVersion),
          opportunityName: p.boundedString(body.opportunityName, 'opportunityName', 200),
          value: p.decimal(body.value, 'value'),
          currency: p.currency(body.currency),
          probabilityBasisPoints: p.integer(
            body.probabilityBasisPoints,
            'probabilityBasisPoints',
            0,
            10000,
          ),
          expectedCloseDate: p.calendarDate(body.expectedCloseDate, 'expectedCloseDate'),
          reason: p.boundedString(body.reason, 'reason', 500),
        };
        return { grant, leadId: p.uuid(match.params[0], 'leadId'), key, input };
      },
      handler: async (_request, _match, input) => {
        try {
          return {
            statusCode: 201,
            body: await context.repository.convertLead(
              input.leadId,
              input.input,
              context.authorization.actor,
              context.correlationId,
              input.key,
              input.grant.scopes,
              input.grant.anchors,
            ),
          };
        } catch (error: unknown) {
          const hint = guardRejection(error, {
            'lead conversion requires matching converted lead and opportunity':
              '线索转化关联校验失败，未产生业务变更',
          });
          if (hint !== null) throw new DomainError('conflict', hint);
          throw error;
        }
      },
    }),
  ];
}
