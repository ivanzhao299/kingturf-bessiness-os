import type { Actor, ScopeAnchor } from '@kingturf/domain';
import type { Database, SqlClient } from '@kingturf/database';
import { recordScopeSql, type RecordScopeOptions } from './scope-sql.ts';
import type { DataScope, JsonObject } from '@kingturf/types';

type Db = SqlClient & Pick<Database, 'transaction'>;
export type CapaWorkContext = Readonly<{
  actor: Actor;
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
}>;
const COMPLAINT_SCOPE: RecordScopeOptions = {};
const SCOPE_PARAMETER_START = 8;
type ScopePredicate = Readonly<{ sql: string; values: readonly unknown[] }>;

function capaWorkSql(secured: ScopePredicate, scope: ScopePredicate): string {
  return `WITH eligible AS (
  SELECT n.id,n.ncr_number,cc.id complaint_id,cs.sequence complaint_version,cc.severity,
         cp.target_at,coalesce(cstate.state::text,'PENDING_CAPA') state,
         coalesce(cp.target_at,n.created_at) sort_at,
         CASE WHEN cp.id IS NULL THEN NULL ELSE jsonb_build_object(
          'id',cp.id,'capaNumber',cp.capa_number,'state',cstate.state,'version',cstate.sequence,
          'ownerId',cp.owner_id,'targetAt',cp.target_at,'rootCauseSnapshot',
          jsonb_build_object('conclusion',left(coalesce(cp.root_cause_snapshot->>'conclusion',''),500))
         ) || CASE WHEN $6::boolean THEN jsonb_build_object(
          'actions',coalesce((
          SELECT jsonb_agg(jsonb_build_object(
          'id',a.id,'actionType',a.action_type,'description',a.description,'ownerId',a.owner_id,
          'dueAt',a.due_at,'completion',CASE WHEN ac.id IS NULL THEN NULL ELSE jsonb_build_object(
          'id',ac.id,'completedAt',ac.completed_at,
          'evidenceText',left(coalesce(ac.evidence->>'reference',ac.evidence->>'result',ac.evidence->>'summary',''),500)
          ) END
          ) ORDER BY a.due_at,a.id)
          FROM capa_actions a LEFT JOIN capa_action_completions ac
          ON ac.tenant_id=a.tenant_id AND ac.capa_action_id=a.id
          WHERE a.tenant_id=cp.tenant_id AND a.capa_id=cp.id
          ),'[]'::jsonb),
          'verifications',coalesce((
          SELECT jsonb_agg(jsonb_build_object(
          'id',v.id,'verifierId',v.verifier_id,'verifiedAt',v.verified_at,'result',v.result,
          'observationUntil',v.observation_until,'standard',v.standard,'sampleScope',v.sample_scope,
          'evidenceText',left(coalesce(v.evidence->>'reference',v.evidence->>'report',v.evidence->>'summary',''),500)
          ) ORDER BY v.verified_at,v.id)
          FROM capa_verifications v WHERE v.tenant_id=cp.tenant_id AND v.capa_id=cp.id
          ),'[]'::jsonb)
         ) ELSE '{}'::jsonb END END capa,
         jsonb_build_object(
          'id',n.id,'state',ns.state,'version',ns.sequence,'ncrNumber',n.ncr_number,
          'defectType',n.defect_type,'affectedScope',n.affected_scope,
          'rootCauseMethod',ns.root_cause_method,
          'rootCause',jsonb_build_object(
          'summary',left(coalesce(ns.root_cause->>'summary',ns.root_cause->>'conclusion',ns.root_cause->>'cause',''),500)
          ),
          'disposition',ns.disposition,'quarantinedQuantity',n.quarantined_quantity
         ) ncr,
         jsonb_build_object('id',cc.id,'version',cs.sequence,'severity',cc.severity) complaint
  FROM nonconformance_reports n
  JOIN ncr_effective_states ns ON ns.tenant_id=n.tenant_id AND ns.ncr_id=n.id
  JOIN customer_complaints cc ON cc.tenant_id=n.tenant_id AND cc.id=n.complaint_id
  JOIN customer_complaint_effective_states cs ON cs.tenant_id=cc.tenant_id AND cs.complaint_id=cc.id
  JOIN customers cu ON cu.tenant_id=cc.tenant_id AND cu.id=cc.customer_id
  LEFT JOIN capa_cases cp ON cp.tenant_id=n.tenant_id AND cp.ncr_id=n.id
  LEFT JOIN capa_effective_states cstate ON cstate.tenant_id=cp.tenant_id AND cstate.capa_id=cp.id
  WHERE n.tenant_id=$1 AND ($3::uuid IS NULL OR n.id=$3::uuid)
    AND ($2::text IS NULL OR n.ncr_number ILIKE '%'||$2::text||'%' OR EXISTS(
      SELECT 1 FROM capa_cases search_capa WHERE search_capa.tenant_id=n.tenant_id
        AND search_capa.ncr_id=n.id AND search_capa.capa_number ILIKE '%'||$2::text||'%'
    ))
    AND (
      (cp.id IS NOT NULL AND ${secured.sql})
      OR (cp.id IS NULL AND ns.state='DISPOSITIONED' AND $7::boolean
        AND ${scope.sql} AND ${secured.sql})
    )
), page AS (
  SELECT e.* FROM eligible e
  WHERE $5::uuid IS NULL OR (e.sort_at,e.id) > (
    SELECT cursor_row.sort_at,cursor_row.id FROM eligible cursor_row WHERE cursor_row.id=$5::uuid
  )
  ORDER BY e.sort_at,e.id LIMIT $4::integer
)
SELECT jsonb_build_object(
  'id',p.id,'ncrNumber',p.ncr_number,'state',p.state,'complaintVersion',p.complaint_version,
  'severity',p.severity,'targetAt',p.target_at,'complaint',p.complaint,'ncr',p.ncr,'capa',p.capa
) item
FROM page p ORDER BY p.sort_at,p.id`;
}

export class PostgresCapaWorkReadRepository {
  public constructor(private readonly db: Db) {}

  public async listCapaWork(
    input: { query?: string; cursor?: string; limit: number; ncrId?: string },
    readContext: CapaWorkContext,
    createContext?: CapaWorkContext,
    includeEvidence = false,
  ): Promise<{ items: JsonObject[]; nextCursor: string | null }> {
    const secured = recordScopeSql(
      readContext.scopes,
      readContext.anchors,
      readContext.actor,
      'cu',
      SCOPE_PARAMETER_START,
      COMPLAINT_SCOPE,
    );
    const scope = createContext
      ? recordScopeSql(
          createContext.scopes,
          createContext.anchors,
          createContext.actor,
          'cu',
          SCOPE_PARAMETER_START + secured.values.length,
          COMPLAINT_SCOPE,
        )
      : { sql: 'FALSE', values: [] };
    const query = input.query?.trim();
    const values = [
      readContext.actor.companyId,
      query ?? null,
      input.ncrId ?? null,
      input.limit + 1,
      input.cursor ?? null,
      includeEvidence,
      createContext !== undefined,
      ...secured.values,
      ...scope.values,
    ];
    const rows = await this.db.query<{ item: JsonObject }>(capaWorkSql(secured, scope), values);
    const hasMore = rows.rows.length > input.limit;
    const items = rows.rows.slice(0, input.limit).map((row) => row.item);
    const last = items.at(-1);
    return {
      items,
      nextCursor: hasMore && typeof last?.id === 'string' ? last.id : null,
    };
  }

  public async getCapaWork(
    ncrId: string,
    readContext: CapaWorkContext,
    createContext?: CapaWorkContext,
  ): Promise<JsonObject | null> {
    const page = await this.listCapaWork({ limit: 1, ncrId }, readContext, createContext, true);
    return page.items[0] ?? null;
  }
}
