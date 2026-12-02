import { DomainError, type Actor, type ScopeAnchor } from '@kingturf/domain';
import type { SqlClient } from '@kingturf/database';
import type { DataScope } from '@kingturf/types';

type Context = Readonly<{
  actor: Actor;
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
}>;
export type CostPolicyMaterialPage = Readonly<{
  items: readonly Readonly<{
    id: string;
    sku: string;
    name: string;
    itemType: string;
    version: number;
    baseUnitCode: string;
  }>[];
  nextCursor: string | null;
  hasMore: boolean;
}>;

type Cursor = Readonly<{ query: string; sku: string; id: string }>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const encodeCursor = (cursor: Cursor): string =>
  Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
const decodeCursor = (value: string | undefined, query: string): Cursor | null => {
  if (value === undefined) return null;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (
      typeof decoded === 'object' &&
      decoded !== null &&
      'query' in decoded &&
      decoded.query === query &&
      'sku' in decoded &&
      typeof decoded.sku === 'string' &&
      'id' in decoded &&
      typeof decoded.id === 'string' &&
      UUID.test(decoded.id)
    )
      return { query, sku: decoded.sku, id: decoded.id };
  } catch {
    // A malformed cursor is a client input error.
  }
  throw new DomainError('invalid_request', 'Invalid material option cursor');
};

export class PostgresProductionCostPolicyMaterialRepository {
  public constructor(private readonly db: SqlClient) {}

  public async listOptions(
    context: Context,
    input: Readonly<{ query: string; cursor?: string; limit: number }>,
  ): Promise<CostPolicyMaterialPage> {
    if (!context.scopes.includes('COMPANY') && !context.scopes.includes('GROUP'))
      throw new DomainError('forbidden', 'Manufacturing cost policy requires company scope');
    const cursor = decodeCursor(input.cursor, input.query);
    const rows = await this.db.query<{
      id: string;
      sku: string;
      name: string;
      item_type: string;
      version: number;
      base_unit_code: string;
    }>(
      `SELECT v.id,i.sku,i.name,i.item_type,v.version,i.base_unit_code
       FROM manufacturing_item_versions v
       JOIN manufacturing_items i ON i.tenant_id=v.tenant_id AND i.id=v.item_id
       WHERE v.tenant_id=$1 AND v.status='PUBLISHED'
         AND (i.item_type='RAW_MATERIAL' OR EXISTS(
           SELECT 1 FROM manufacturing_bom_lines l
           JOIN manufacturing_bom_versions b ON b.tenant_id=l.tenant_id AND b.id=l.bom_version_id
           WHERE l.tenant_id=v.tenant_id AND l.component_item_version_id=v.id AND b.status='PUBLISHED'
         ))
         AND ($2='' OR strpos(lower(i.sku),lower($2))>0 OR strpos(lower(i.name),lower($2))>0)
         AND ($3::text IS NULL OR (i.sku,v.id)>($3::text,$4::uuid))
       ORDER BY i.sku,v.id LIMIT $5`,
      [
        context.actor.companyId,
        input.query,
        cursor?.sku ?? null,
        cursor?.id ?? null,
        input.limit + 1,
      ],
    );
    const hasMore = rows.rows.length > input.limit;
    const selected = rows.rows.slice(0, input.limit);
    const last = selected.at(-1);
    return {
      items: selected.map((row) => ({
        id: row.id,
        sku: row.sku,
        name: row.name,
        itemType: row.item_type,
        version: row.version,
        baseUnitCode: row.base_unit_code,
      })),
      nextCursor:
        hasMore && last ? encodeCursor({ query: input.query, sku: last.sku, id: last.id }) : null,
      hasMore,
    };
  }
}
