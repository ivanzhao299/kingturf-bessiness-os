import type { Actor } from '@kingturf/domain';
import type { Database } from '@kingturf/database';
import type { DataScope, JsonObject } from '@kingturf/types';

type Context = Readonly<{ actor: Actor; scopes: readonly DataScope[] }>;
const companyWide = (context: Context) =>
  context.scopes.includes('COMPANY') || context.scopes.includes('GROUP');

export class PostgresBusinessDocumentListRepository {
  public constructor(private readonly db: Database) {}

  public async listPage(
    route: string | undefined,
    context: Context,
    filter: Readonly<{ limit: number; cursor?: string; query?: string; searchTitle: boolean }>,
  ) {
    const values: unknown[] = [context.actor.companyId];
    const where = ['d.tenant_id=$1', "d.state<>'ARCHIVED'"];
    if (!companyWide(context)) {
      values.push(context.actor.employeeId);
      where.push(`d.created_by=$${String(values.length)}`);
    }
    if (route) {
      values.push(route);
      where.push(`d.route=$${String(values.length)}`);
    }
    const query = filter.query?.trim();
    if (query)
      where.push(
        filter.searchTitle ? `d.title ILIKE $${String(values.push(`%${query}%`))}` : 'FALSE',
      );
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
        filter.searchTitle,
        filter.cursor,
      );
      where.push(
        `(d.updated_at,d.id)<(SELECT x.updated_at,x.id FROM business_documents x
          WHERE x.tenant_id=$1
          AND x.state<>'ARCHIVED'
          AND ($${String(values.length - 5)}::boolean OR x.created_by=$${String(values.length - 4)})
          AND ($${String(values.length - 3)}::text IS NULL OR x.route=$${String(values.length - 3)})
          AND ($${String(values.length - 2)}::text IS NULL OR ($${String(values.length - 1)}::boolean AND x.title ILIKE '%' || $${String(values.length - 2)} || '%'))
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
          'operatorId',d.operator_id,'operatorName',op.display_name,
          'salespersonId',d.salesperson_id,'salespersonName',sp.display_name,
          'assignedTo',d.assigned_to,'assigneeName',assignee.display_name,
          'currentVersion',d.current_version,'createdBy',d.created_by,
          'createdAt',d.created_at,'updatedAt',d.updated_at) item,d.id AS "cursorId"
         FROM business_documents d
         LEFT JOIN customers c ON c.id=d.customer_id AND c.tenant_id=d.tenant_id
         LEFT JOIN sales_orders o ON o.id=d.sales_order_id AND o.tenant_id=d.tenant_id
         LEFT JOIN employees op ON op.id=d.operator_id AND op.company_id=d.tenant_id
         LEFT JOIN employees sp ON sp.id=d.salesperson_id AND sp.company_id=d.tenant_id
         LEFT JOIN employees assignee ON assignee.id=d.assigned_to AND assignee.company_id=d.tenant_id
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
}
