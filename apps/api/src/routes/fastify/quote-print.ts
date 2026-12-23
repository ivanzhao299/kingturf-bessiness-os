import { z } from 'zod';
import { DomainError } from '@kingturf/domain';
import { authorizeQuery } from '../../policy.ts';
import type { ApiDependencies } from '../../app.ts';
import type { FastifyRouteGroupApp, FastifyRouteScope } from './registry.ts';

const PRINT_FIELDS = [
  'quoteNumber',
  'revision',
  'status',
  'issuedAt',
  'validUntil',
  'currency',
  'subtotal',
  'discount',
  'total',
  'lines',
  'fieldProject',
] as const;

const printLine = z.object({
  description: z.string().min(1),
  quantity: z.string().min(1),
  unitCode: z.string().min(1),
  unitPrice: z.string().min(1),
  total: z.string().min(1),
});
const printResponse = z.object({
  quoteNumber: z.string().min(1),
  revision: z.number().int().positive(),
  status: z.literal('ISSUED'),
  issuedAt: z.iso.datetime(),
  validUntil: z.iso.datetime(),
  currency: z.string().min(1),
  subtotal: z.string().min(1),
  discount: z.string().min(1),
  total: z.string().min(1),
  lines: z.array(printLine).min(1),
  fieldProject: z.boolean(),
});

type QuoteCustomerPrintRepository = Pick<
  NonNullable<ApiDependencies['commercial']>,
  'findIssuedQuoteCustomerPrint'
>;

export function registerQuotePrintRoutes(
  app: FastifyRouteGroupApp,
  scope: FastifyRouteScope,
): void {
  const repository: QuoteCustomerPrintRepository | null = scope.dependencies.commercial ?? null;
  if (!repository)
    throw Object.assign(new Error('Commercial dependency unavailable'), { statusCode: 503 });

  app.get(
    '/api/v1/quotes/:revisionId/customer-print',
    {
      config: { rateLimit: { max: 120, timeWindow: 60_000 } },
      schema: {
        params: z.object({ revisionId: z.uuid() }),
        response: {
          200: printResponse,
          404: z.object({
            error: z.object({ code: z.string(), message: z.string(), correlationId: z.string() }),
          }),
        },
      },
    },
    async (request, reply) => {
      const grant = authorizeQuery(scope.authorization, 'quote:read');
      const readFields = grant.context.permissions.get('quote:read')?.fields;
      if (readFields !== null && PRINT_FIELDS.some((field) => !readFields?.includes(field))) {
        throw new DomainError('forbidden', '报价读取字段范围不包含生成客户打印件所需字段');
      }
      const item = await repository.findIssuedQuoteCustomerPrint(
        request.params.revisionId.toLowerCase(),
        grant.context.actor,
        grant.scopes,
        grant.anchors,
      );
      if (!item) {
        void reply.code(404).send({
          error: {
            code: 'not_found',
            message: 'Quote revision not found',
            correlationId: scope.correlationId,
          },
        });
        return;
      }
      return { ...item, lines: [...item.lines] };
    },
  );
}
