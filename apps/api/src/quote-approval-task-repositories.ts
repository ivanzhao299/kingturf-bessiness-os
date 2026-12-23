import type { Actor, ScopeAnchor } from '@kingturf/domain';
import type { Database } from '@kingturf/database';
import type { DataScope, JsonObject } from '@kingturf/types';
import { recordScopeSql } from './scope-sql.ts';
import { quoteApprovalRequiredSql } from './field-quote-approval.ts';

export type QuoteApprovalTaskPage = Readonly<{
  items: readonly JsonObject[];
  nextCursor: string | null;
  total: number;
}>;

type QuoteSearchField = 'id' | 'quoteNumber' | 'opportunityName' | 'customerName';
function searchPredicate(field: QuoteSearchField, parameter: string): string {
  switch (field) {
    case 'id':
      return `r.id::text ILIKE ${parameter}`;
    case 'quoteNumber':
      return `q.quote_number ILIKE ${parameter}`;
    case 'opportunityName':
      return `o.name ILIKE ${parameter}`;
    case 'customerName':
      return `c.name ILIKE ${parameter}`;
  }
}

export class PostgresQuoteApprovalTaskRepository {
  public constructor(private readonly db: Database) {}

  public async list(
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    filter: Readonly<{
      limit: number;
      cursor?: string;
      query?: string;
      searchFields: readonly ('id' | 'quoteNumber' | 'opportunityName' | 'customerName')[];
      view?: 'summary' | 'detail';
      readScopes?: readonly DataScope[];
      readAnchors?: readonly ScopeAnchor[];
    }>,
  ): Promise<QuoteApprovalTaskPage> {
    const secured = recordScopeSql(scopes, anchors, actor, 'o', 2);

    const values: unknown[] = [actor.companyId, ...secured.values];
    const countValues: unknown[] = [...values];
    const where = [
      'o.tenant_id=$1',
      'o.deleted_at IS NULL',
      secured.sql,
      "r.status IN ('DRAFT','PENDING_APPROVAL')",
      quoteApprovalRequiredSql(),
    ];
    const query = filter.query?.trim();
    let queryParameter: string | null = null;
    if (query && filter.searchFields.length > 0) {
      values.push(`%${query}%`);
      countValues.push(`%${query}%`);
      queryParameter = `$${String(values.length)}`;
    } else if (query) {
      where.push('FALSE');
    }
    const hasReadGrant = filter.readScopes !== undefined;
    const readsRichSearch =
      Boolean(queryParameter) &&
      hasReadGrant &&
      filter.searchFields.some((field) => field === 'opportunityName' || field === 'customerName');
    const scope = recordScopeSql(
      filter.readScopes ?? [],
      filter.readAnchors ?? [],
      actor,
      'o',
      values.length + 1,
    );
    values.push(...scope.values);
    if (readsRichSearch) countValues.push(...scope.values);
    if (queryParameter) {
      const predicates = filter.searchFields.map((field) => {
        const predicate = searchPredicate(field, queryParameter);
        return field === 'id' || field === 'quoteNumber' || !readsRichSearch
          ? predicate
          : `(${scope.sql} AND ${predicate})`;
      });
      where.push(`(${predicates.join(' OR ')})`);
    }
    const total = Number(
      (
        await this.db.query<{ total: string }>(
          `SELECT count(*)::text total FROM quote_revisions r
       JOIN quotes q ON q.id=r.quote_id AND q.tenant_id=r.tenant_id
       JOIN opportunities o ON o.id=q.opportunity_id AND o.tenant_id=q.tenant_id
       JOIN customers c ON c.id=o.customer_id AND c.tenant_id=o.tenant_id
       JOIN sales_policy_evaluations spe ON spe.id=r.sales_policy_evaluation_id AND spe.tenant_id=r.tenant_id
       WHERE ${where.join(' AND ')}`,
          countValues,
        )
      ).rows[0]?.total ?? '0',
    );
    if (filter.cursor) {
      values.push(filter.cursor);
      where.push(
        `(r.created_at,r.id)<(SELECT r.created_at,r.id FROM quote_revisions r
          JOIN quotes q ON q.id=r.quote_id AND q.tenant_id=r.tenant_id
          JOIN opportunities o ON o.id=q.opportunity_id AND o.tenant_id=q.tenant_id
          JOIN customers c ON c.id=o.customer_id AND c.tenant_id=o.tenant_id
          JOIN sales_policy_evaluations spe ON spe.id=r.sales_policy_evaluation_id AND spe.tenant_id=r.tenant_id
          WHERE ${where.join(' AND ')} AND r.id=$${String(values.length)}::uuid)`,
      );
    }
    const limit = Math.min(Math.max(filter.limit, 1), 100);
    values.push(filter.view !== 'summary' && hasReadGrant);
    values.push(limit + 1);
    const rows = (
      await this.db.query<JsonObject>(
        `SELECT CASE
          WHEN $${String(values.length - 1)}::boolean IS TRUE AND ${scope.sql} THEN jsonb_build_object(
          'id',r.id,'quoteId',q.id,'quoteNumber',q.quote_number,'revision',r.revision,
          'status',r.status,'opportunityId',o.id,'opportunityName',o.name,
          'customerId',c.id,'customerName',c.name,'currency',r.currency,'total',r.total,
          'approvalRequired',true,'validUntil',r.valid_until,
          'createdAt',r.created_at)
          ELSE jsonb_build_object('id',r.id,'quoteNumber',q.quote_number,'revision',r.revision,'status',r.status)
          END item,r.id AS "cursorId"
         FROM quote_revisions r
         JOIN quotes q ON q.id=r.quote_id AND q.tenant_id=r.tenant_id
         JOIN opportunities o ON o.id=q.opportunity_id AND o.tenant_id=q.tenant_id
         JOIN customers c ON c.id=o.customer_id AND c.tenant_id=o.tenant_id
         JOIN sales_policy_evaluations spe ON spe.id=r.sales_policy_evaluation_id AND spe.tenant_id=r.tenant_id
         WHERE ${where.join(' AND ')}
         ORDER BY r.created_at DESC,r.id DESC LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    return {
      items: rows.slice(0, limit).map((row) => row.item as JsonObject),
      nextCursor:
        rows.length > limit && typeof rows[limit - 1]?.cursorId === 'string'
          ? (rows[limit - 1]?.cursorId as string)
          : null,
      total,
    };
  }
}
