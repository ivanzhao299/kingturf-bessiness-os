import { DomainError, type Actor } from '@kingturf/domain';
import type { Database } from '@kingturf/database';
import type { DataScope, JsonObject } from '@kingturf/types';
import { writeAuditEvent } from './audit-outbox.ts';

type Context = Readonly<{ actor: Actor; scopes: readonly DataScope[] }>;
const companyWide = (context: Context) =>
  context.scopes.includes('COMPANY') || context.scopes.includes('GROUP');

export class PostgresBusinessDocumentArchiveRepository {
  public constructor(private readonly db: Database) {}

  public async listArchivedPage(
    route: string | undefined,
    context: Context,
    filter: Readonly<{ limit: number; cursor?: string; query?: string }>,
  ) {
    const values: unknown[] = [context.actor.companyId];
    const where = ['d.tenant_id=$1', "d.state='ARCHIVED'"];
    if (!companyWide(context)) {
      values.push(context.actor.employeeId);
      where.push(`d.created_by=$${String(values.length)}`);
    }
    if (route) {
      values.push(route);
      where.push(`d.route=$${String(values.length)}`);
    }
    const query = filter.query?.trim();
    if (query) where.push(`d.title ILIKE $${String(values.push(`%${query}%`))}`);
    const total = Number(
      (
        await this.db.query<{ total: string }>(
          `SELECT count(*)::text AS total FROM business_documents d WHERE ${where.join(' AND ')}`,
          values,
        )
      ).rows[0]?.total ?? '0',
    );
    if (filter.cursor) {
      values.push(
        companyWide(context),
        context.actor.employeeId,
        route ?? null,
        query ?? null,
        filter.cursor,
      );
      where.push(
        `(d.updated_at,d.id)<(SELECT x.updated_at,x.id FROM business_documents x
          WHERE x.tenant_id=$1
          AND x.state='ARCHIVED'
          AND ($${String(values.length - 4)}::boolean OR x.created_by=$${String(values.length - 3)})
          AND ($${String(values.length - 2)}::text IS NULL OR x.route=$${String(values.length - 2)})
          AND ($${String(values.length - 1)}::text IS NULL OR x.title ILIKE '%' || $${String(values.length - 1)} || '%')
          AND x.id=$${String(values.length)}::uuid)`,
      );
    }
    const limit = Math.min(Math.max(filter.limit, 1), 100);
    values.push(limit + 1);
    const rows = (
      await this.db.query<{ item: JsonObject; cursorId: string }>(
        `SELECT jsonb_build_object(
          'id',d.id,'templateKey',d.template_key,'title',d.title,'route',d.route,
          'subjectType',d.subject_type,'subjectId',d.subject_id,'state',d.state,
          'customerId',d.customer_id,'customerName',c.name,
          'salesOrderId',d.sales_order_id,'salesOrderNumber',o.order_number,
          'currentVersion',d.current_version,'createdBy',d.created_by,
          'createdAt',d.created_at,'updatedAt',d.updated_at) item,d.id AS "cursorId"
         FROM business_documents d
         LEFT JOIN customers c ON c.id=d.customer_id AND c.tenant_id=d.tenant_id
         LEFT JOIN sales_orders o ON o.id=d.sales_order_id AND o.tenant_id=d.tenant_id
         WHERE ${where.join(' AND ')}
         ORDER BY d.updated_at DESC,d.id DESC LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    return {
      items: rows.slice(0, limit).map((row) => row.item),
      nextCursor: rows.length > limit ? (rows[limit - 1]?.cursorId ?? null) : null,
      total,
    };
  }

  public archive(
    id: string,
    input: Readonly<{ expectedVersion: number; reason: string }>,
    context: Context,
    correlationId: string,
  ) {
    const { actor } = context;
    return this.db.transaction(async (tx) => {
      const document = (
        await tx.query<{ state: string; current_version: number }>(
          `SELECT state,current_version FROM business_documents
           WHERE id=$1 AND tenant_id=$2 AND ($3::boolean OR created_by=$4) FOR UPDATE`,
          [id, actor.companyId, companyWide(context), actor.employeeId],
        )
      ).rows[0];
      if (!document) throw new DomainError('not_found', 'Business document not found');
      if (document.current_version !== input.expectedVersion)
        throw new DomainError('conflict', 'Document version changed; reload first');
      if (document.state === 'IN_REVIEW')
        throw new DomainError('conflict', 'A document under review cannot be archived');
      if (document.state === 'ARCHIVED')
        return { id, state: 'ARCHIVED', currentVersion: document.current_version };
      await tx.query(
        "UPDATE business_documents SET state='ARCHIVED',updated_at=now() WHERE id=$1 AND tenant_id=$2",
        [id, actor.companyId],
      );
      await writeAuditEvent(
        tx,
        'business-document.archive',
        'SUCCESS',
        actor.employeeId,
        actor.companyId,
        'business-document',
        id,
        correlationId,
        { version: document.current_version, reason: input.reason },
      );
      return { id, state: 'ARCHIVED', currentVersion: document.current_version };
    });
  }
}
