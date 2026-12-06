import { createHash } from 'node:crypto';
import { pageEnvelope, type PageFilter } from './pagination.ts';
import type { Database, SqlClient } from '@kingturf/database';
import { auditScopePredicate, employeeScopedPredicate } from './scope-sql.ts';
import {
  assertEffectiveRange,
  assertStableCode,
  DomainError,
  evaluateRule,
  sanitizeAuditMetadata,
  validateRuleExpression,
  validateWorkflowSpec,
  type Actor,
  type ScopeAnchor,
  type WorkflowSpec,
} from '@kingturf/domain';
import type {
  AuditEventDto,
  AuditEventFilter,
  JsonObject,
  NumberAllocationDto,
  ResetPeriod,
  RuleEvaluationDto,
  DataScope,
} from '@kingturf/types';
import { writeAuditEvent } from './audit-outbox.ts';

export class TransactionalAuditWriter {
  public async write(
    tx: SqlClient,
    input: Readonly<{
      actor: Actor;
      action: string;
      targetType: string;
      targetId: string;
      correlationId: string;
      metadata?: unknown;
      allowedMetadata?: readonly string[];
    }>,
  ): Promise<void> {
    const metadata = sanitizeAuditMetadata(input.metadata ?? {}, input.allowedMetadata ?? []);
    await writeAuditEvent(
      tx,
      input.action,
      'SUCCESS',
      input.actor.employeeId,
      input.actor.companyId,
      input.targetType,
      input.targetId,
      input.correlationId,
      metadata as Record<string, unknown> as never,
    );
  }
}
type AuditRow = {
  id: string;
  occurred_at: Date;
  action: string;
  outcome: 'SUCCESS' | 'FAILURE';
  actor_id: string | null;
  organization_id: string | null;
  target_type: string | null;
  target_id: string | null;
  correlation_id: string;
  metadata: JsonObject;
};
const auditDto = (r: AuditRow): AuditEventDto => ({
  id: r.id,
  occurredAt: r.occurred_at.toISOString(),
  action: r.action,
  outcome: r.outcome,
  actorId: r.actor_id,
  tenantId: r.organization_id,
  targetType: r.target_type,
  targetId: r.target_id,
  correlationId: r.correlation_id,
  metadata: r.metadata,
});
export class PostgresAuditRepository {
  public constructor(private readonly db: Database) {}
  // 审计可见性谓词已收敛至 scope-sql.ts 的 auditScopePredicate（批次 1b，TD-DUP-001）；SQL 与迁移前逐字一致。
  public async find(
    id: string,
    tenantId: string,
    scopes: readonly DataScope[],
    actorId: string,
    anchors: readonly ScopeAnchor[],
  ): Promise<AuditEventDto | null> {
    const scope = auditScopePredicate(scopes, actorId, anchors, 2);
    const r = (
      await this.db.query<AuditRow>(
        `SELECT a.* FROM audit_events a WHERE a.id=$1 AND a.organization_id=$2 AND ${scope.sql}`,
        [id, tenantId, ...scope.values],
      )
    ).rows[0];
    return r ? auditDto(r) : null;
  }
  public async list(
    tenantId: string,
    filter: AuditEventFilter,
    scopes: readonly DataScope[],
    actorId: string,
    anchors: readonly ScopeAnchor[],
  ): Promise<Readonly<{ items: readonly AuditEventDto[]; nextCursor: string | null }>> {
    const values: unknown[] = [tenantId];
    const scope = auditScopePredicate(scopes, actorId, anchors, 1);
    values.push(...scope.values);
    const clauses = ['a.organization_id=$1', scope.sql];
    const add = (sql: string, v: unknown): void => {
      values.push(v);
      clauses.push(`${sql}$${String(values.length)}`);
    };
    if (filter.actorId) add('actor_id=', filter.actorId);
    if (filter.action) add('action=', filter.action);
    if (filter.outcome) add('outcome=', filter.outcome);
    if (filter.query)
      clauses.push(
        `(a.action ILIKE $${String(values.length + 1)} OR a.target_type ILIKE $${String(values.length + 1)} OR a.correlation_id::text ILIKE $${String(values.length + 1)} OR a.actor_id::text ILIKE $${String(values.length + 1)})`,
      );
    if (filter.query) values.push(`%${filter.query}%`);
    if (filter.targetType) add('target_type=', filter.targetType);
    if (filter.targetId) add('target_id=', filter.targetId);
    if (filter.correlationId) add('correlation_id=', filter.correlationId);
    if (filter.from) add('occurred_at>=', filter.from);
    if (filter.to) add('occurred_at<', filter.to);
    if (filter.cursor) {
      // Keep PostgreSQL's microsecond timestamp precision when resolving the UUID anchor.
      values.push(filter.cursor);
      const position = '$' + String(values.length);
      const anchor = await this.db.query(
        'SELECT a.id FROM audit_events a WHERE ' + clauses.join(' AND ') + ' AND a.id=' + position,
        values,
      );
      if (!anchor.rowCount)
        throw new DomainError('invalid_request', 'Audit cursor is unavailable. Restart the query');
      clauses.push(
        '(a.occurred_at,a.id)<(SELECT x.occurred_at,x.id FROM audit_events x WHERE x.organization_id=$1 AND x.id=' +
          position +
          ')',
      );
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 100);
    values.push(limit + 1);
    const rows = (
      await this.db.query<AuditRow>(
        `SELECT a.* FROM audit_events a WHERE ${clauses.join(' AND ')} ORDER BY a.occurred_at DESC,a.id DESC LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    return {
      items: rows.slice(0, limit).map(auditDto),
      nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
    };
  }
}

export class PostgresMasterDataRepository {
  public constructor(
    private readonly db: Database,
    private readonly audit = new TransactionalAuditWriter(),
  ) {}
  public async createCategory(
    input: Readonly<{
      code: string;
      name: string;
      description: string | null;
      effectiveFrom: string;
      effectiveTo: string | null;
    }>,
    actor: Actor,
    correlationId: string,
  ) {
    const code = assertStableCode(input.code);
    assertEffectiveRange(input.effectiveFrom, input.effectiveTo);
    return this.db.transaction(async (tx) => {
      const identity = (
        await tx.query<{ id: string }>(
          'INSERT INTO master_categories(tenant_id,code,created_by) VALUES($1,$2,$3) RETURNING id',
          [actor.companyId, code, actor.employeeId],
        )
      ).rows[0];
      if (!identity) throw new DomainError('conflict', 'Category exists');
      const row = (
        await tx.query(
          'INSERT INTO master_category_versions(tenant_id,category_id,version,name,description,effective_from,effective_to,created_by) VALUES($1,$2,1,$3,$4,$5,$6,$7) RETURNING *',
          [
            actor.companyId,
            identity.id,
            input.name,
            input.description,
            input.effectiveFrom,
            input.effectiveTo,
            actor.employeeId,
          ],
        )
      ).rows[0];
      await this.audit.write(tx, {
        actor,
        action: 'master-data.category.create',
        targetType: 'master-category',
        targetId: identity.id,
        correlationId,
        metadata: { code, version: 1 },
        allowedMetadata: ['code', 'version'],
      });
      return row;
    });
  }
  public async updateCategory(
    id: string,
    input: Readonly<{
      name: string;
      description: string | null;
      effectiveFrom: string;
      effectiveTo: string | null;
      version: number;
    }>,
    actor: Actor,
    correlationId: string,
  ) {
    assertEffectiveRange(input.effectiveFrom, input.effectiveTo);
    return this.db.transaction(async (tx) => {
      const bumped = (
        await tx.query<{ version: number }>(
          'UPDATE master_categories SET version=version+1 WHERE id=$1 AND tenant_id=$2 AND version=$3 AND deleted_at IS NULL RETURNING version',
          [id, actor.companyId, input.version],
        )
      ).rows[0];
      if (!bumped) throw new DomainError('conflict', 'Category version is stale or unavailable');
      const row = (
        await tx.query(
          'INSERT INTO master_category_versions(tenant_id,category_id,version,name,description,effective_from,effective_to,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
          [
            actor.companyId,
            id,
            bumped.version,
            input.name,
            input.description,
            input.effectiveFrom,
            input.effectiveTo,
            actor.employeeId,
          ],
        )
      ).rows[0];
      await this.audit.write(tx, {
        actor,
        action: 'master-data.category.update',
        targetType: 'master-category',
        targetId: id,
        correlationId,
        metadata: { version: bumped.version },
        allowedMetadata: ['version'],
      });
      return row;
    });
  }
  public async deleteCategory(
    id: string,
    version: number,
    actor: Actor,
    correlationId: string,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const r = await tx.query(
        'UPDATE master_categories SET deleted_at=now(),version=version+1 WHERE id=$1 AND tenant_id=$2 AND version=$3 AND deleted_at IS NULL',
        [id, actor.companyId, version],
      );
      if (r.rowCount !== 1)
        throw new DomainError('conflict', 'Category version is stale or unavailable');
      await this.audit.write(tx, {
        actor,
        action: 'master-data.category.delete',
        targetType: 'master-category',
        targetId: id,
        correlationId,
      });
    });
  }
  public async listCategories(
    tenantId: string,
    at = new Date(),
    filter: PageFilter = { limit: 50 },
  ) {
    const values: unknown[] = [tenantId, at];
    let keyset = '';
    if (filter.cursor) {
      values.push(filter.cursor);
      keyset = ` AND (c.code,c.id)>(SELECT x.code,x.id FROM master_categories x WHERE x.tenant_id=$1 AND x.id=$3::uuid)`;
    }
    if (filter.q) {
      values.push(filter.q);
      keyset += ` AND strpos(lower(concat_ws(' ',c.code,v.name)),lower($${String(values.length)}::text))>0`;
    }
    values.push(filter.limit + 1);
    return pageEnvelope(
      (
        await this.db.query<{ id: string }>(
          `SELECT c.id,c.code,c.version,c.deleted_at,v.id version_id,v.name,v.description,v.effective_from,v.effective_to FROM master_categories c JOIN LATERAL(SELECT * FROM master_category_versions v WHERE v.category_id=c.id AND v.tenant_id=$1 AND v.effective_from<=$2 AND (v.effective_to IS NULL OR v.effective_to>$2) ORDER BY v.version DESC LIMIT 1)v ON true WHERE c.tenant_id=$1 AND c.deleted_at IS NULL${keyset} ORDER BY c.code,c.id LIMIT $${String(values.length)}`,
          values,
        )
      ).rows,
      filter,
      (row) => row.id,
    );
  }
  public async createEntry(
    input: Readonly<{
      categoryId: string;
      code: string;
      label: string;
      value: JsonObject;
      effectiveFrom: string;
      effectiveTo: string | null;
    }>,
    actor: Actor,
    correlationId: string,
  ) {
    const code = assertStableCode(input.code);
    assertEffectiveRange(input.effectiveFrom, input.effectiveTo);
    return this.db.transaction(async (tx) => {
      const identity = (
        await tx.query<{ id: string }>(
          'INSERT INTO master_entries(tenant_id,category_id,code,created_by) SELECT $1,id,$3,$4 FROM master_categories WHERE id=$2 AND tenant_id=$1 AND deleted_at IS NULL RETURNING id',
          [actor.companyId, input.categoryId, code, actor.employeeId],
        )
      ).rows[0];
      if (!identity) throw new DomainError('not_found', 'Category unavailable');
      const row = (
        await tx.query(
          'INSERT INTO master_entry_versions(tenant_id,entry_id,version,label,value,effective_from,effective_to,created_by) VALUES($1,$2,1,$3,$4,$5,$6,$7) RETURNING *',
          [
            actor.companyId,
            identity.id,
            input.label,
            input.value,
            input.effectiveFrom,
            input.effectiveTo,
            actor.employeeId,
          ],
        )
      ).rows[0];
      await this.audit.write(tx, {
        actor,
        action: 'master-data.entry.create',
        targetType: 'master-entry',
        targetId: identity.id,
        correlationId,
        metadata: { categoryId: input.categoryId, code },
        allowedMetadata: ['categoryId', 'code'],
      });
      return row;
    });
  }
  public async listEntries(
    tenantId: string,
    categoryId: string | null,
    at = new Date(),
    filter: PageFilter = { limit: 50 },
  ) {
    const values: unknown[] = [tenantId, categoryId, at];
    let keyset = '';
    if (filter.cursor) {
      values.push(filter.cursor);
      keyset = ` AND (e.code,e.id)>(SELECT x.code,x.id FROM master_entries x WHERE x.tenant_id=$1 AND x.id=$4::uuid)`;
    }
    if (filter.q) {
      values.push(filter.q);
      keyset += ` AND strpos(lower(concat_ws(' ',e.code,v.label)),lower($${String(values.length)}::text))>0`;
    }
    values.push(filter.limit + 1);
    return pageEnvelope(
      (
        await this.db.query<{ id: string }>(
          `SELECT e.id,e.category_id,e.code,e.version,v.id version_id,v.label,v.value,v.effective_from,v.effective_to FROM master_entries e JOIN LATERAL(SELECT * FROM master_entry_versions v WHERE v.entry_id=e.id AND v.tenant_id=$1 AND v.effective_from<=$3 AND (v.effective_to IS NULL OR v.effective_to>$3) ORDER BY v.version DESC LIMIT 1)v ON true WHERE e.tenant_id=$1 AND e.deleted_at IS NULL AND ($2::uuid IS NULL OR e.category_id=$2)${keyset} ORDER BY e.code,e.id LIMIT $${String(values.length)}`,
          values,
        )
      ).rows,
      filter,
      (row) => row.id,
    );
  }
  public async findEntry(id: string, tenantId: string, at = new Date()) {
    return (
      (
        await this.db.query(
          'SELECT e.id,e.category_id,e.code,e.version,v.id version_id,v.label,v.value,v.effective_from,v.effective_to FROM master_entries e JOIN LATERAL(SELECT * FROM master_entry_versions v WHERE v.entry_id=e.id AND v.tenant_id=$2 AND v.effective_from<=$3 AND (v.effective_to IS NULL OR v.effective_to>$3) ORDER BY v.version DESC LIMIT 1)v ON true WHERE e.id=$1 AND e.tenant_id=$2 AND e.deleted_at IS NULL',
          [id, tenantId, at],
        )
      ).rows[0] ?? null
    );
  }
  public async updateEntry(
    id: string,
    input: Readonly<{
      label: string;
      value: JsonObject;
      effectiveFrom: string;
      effectiveTo: string | null;
      version: number;
    }>,
    actor: Actor,
    correlationId: string,
  ) {
    assertEffectiveRange(input.effectiveFrom, input.effectiveTo);
    return this.db.transaction(async (tx) => {
      const bumped = (
        await tx.query<{ version: number }>(
          'UPDATE master_entries SET version=version+1 WHERE id=$1 AND tenant_id=$2 AND version=$3 AND deleted_at IS NULL RETURNING version',
          [id, actor.companyId, input.version],
        )
      ).rows[0];
      if (!bumped) throw new DomainError('conflict', 'Entry version is stale or unavailable');
      const row = (
        await tx.query(
          'INSERT INTO master_entry_versions(tenant_id,entry_id,version,label,value,effective_from,effective_to,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
          [
            actor.companyId,
            id,
            bumped.version,
            input.label,
            input.value,
            input.effectiveFrom,
            input.effectiveTo,
            actor.employeeId,
          ],
        )
      ).rows[0];
      await this.audit.write(tx, {
        actor,
        action: 'master-data.entry.update',
        targetType: 'master-entry',
        targetId: id,
        correlationId,
        metadata: { version: bumped.version },
        allowedMetadata: ['version'],
      });
      return row;
    });
  }
  public async deleteEntry(
    id: string,
    expectedVersion: number,
    actor: Actor,
    correlationId: string,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const r = await tx.query(
        'UPDATE master_entries SET deleted_at=now(),version=version+1 WHERE id=$1 AND tenant_id=$2 AND version=$3 AND deleted_at IS NULL',
        [id, actor.companyId, expectedVersion],
      );
      if (r.rowCount !== 1)
        throw new DomainError('conflict', 'Entry version is stale or unavailable');
      await this.audit.write(tx, {
        actor,
        action: 'master-data.entry.delete',
        targetType: 'master-entry',
        targetId: id,
        correlationId,
      });
    });
  }
}

const period = (reset: ResetPeriod, now: Date): string => {
  const y = String(now.getUTCFullYear()),
    m = String(now.getUTCMonth() + 1).padStart(2, '0'),
    d = String(now.getUTCDate()).padStart(2, '0');
  return reset === 'NEVER'
    ? 'ALL'
    : reset === 'YEARLY'
      ? y
      : reset === 'MONTHLY'
        ? `${y}-${m}`
        : `${y}-${m}-${d}`;
};
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null)
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
      .join(',')}}`;
  return JSON.stringify(value);
};
const hasInputPath = (input: JsonObject, path: string): boolean => {
  let current: unknown = input;
  for (const part of path.split('.')) {
    if (
      typeof current !== 'object' ||
      current === null ||
      Array.isArray(current) ||
      !Object.hasOwn(current, part)
    )
      return false;
    current = (current as Record<string, unknown>)[part];
  }
  return true;
};
export class PostgresNumberRepository {
  public constructor(
    private readonly db: Database,
    private readonly audit = new TransactionalAuditWriter(),
  ) {}
  public async list(tenantId: string, filter: PageFilter = { limit: 50 }) {
    const values: unknown[] = [tenantId];
    let keyset = '';
    if (filter.cursor) {
      values.push(filter.cursor);
      keyset = ` AND (d.code,d.id)>(SELECT x.code,x.id FROM number_definitions x WHERE x.tenant_id=$1 AND x.id=$2::uuid)`;
    }
    if (filter.q) {
      values.push(filter.q);
      keyset += ` AND strpos(lower(d.code),lower($${String(values.length)}::text))>0`;
    }
    values.push(filter.limit + 1);
    const rows = (
      await this.db.query<{ item: Record<string, unknown> }>(
        `SELECT jsonb_build_object(
          'id',d.id,'code',d.code,'version',d.version,
          'versions',coalesce(jsonb_agg(to_jsonb(v) ORDER BY v.version),'[]'::jsonb)
        ) item
        FROM number_definitions d
        LEFT JOIN number_definition_versions v ON v.definition_id=d.id AND v.tenant_id=d.tenant_id
        WHERE d.tenant_id=$1 AND d.deleted_at IS NULL${keyset}
        GROUP BY d.id,d.code,d.version ORDER BY d.code,d.id LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    const items = rows.map((row) => row.item);
    return pageEnvelope(items, filter, (item) => String(item.id));
  }
  public async createDefinition(
    input: Readonly<{
      code: string;
      prefix: string;
      suffix: string;
      padding: number;
      startingValue: number;
      increment: number;
      resetPeriod: ResetPeriod;
    }>,
    actor: Actor,
    correlationId: string,
  ) {
    const code = assertStableCode(input.code);
    return this.db.transaction(async (tx) => {
      const d = (
        await tx.query<{ id: string }>(
          'INSERT INTO number_definitions(tenant_id,code,created_by) VALUES($1,$2,$3) RETURNING id',
          [actor.companyId, code, actor.employeeId],
        )
      ).rows[0];
      if (!d) throw new DomainError('conflict', 'Definition exists');
      const v = (
        await tx.query(
          'INSERT INTO number_definition_versions(tenant_id,definition_id,version,prefix,suffix,padding,starting_value,increment_by,reset,created_by) VALUES($1,$2,1,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
          [
            actor.companyId,
            d.id,
            input.prefix,
            input.suffix,
            input.padding,
            input.startingValue,
            input.increment,
            input.resetPeriod,
            actor.employeeId,
          ],
        )
      ).rows[0];
      await this.audit.write(tx, {
        actor,
        action: 'number.definition.create',
        targetType: 'number-definition',
        targetId: d.id,
        correlationId,
        metadata: { code },
        allowedMetadata: ['code'],
      });
      return { id: d.id, version: v };
    });
  }
  public async publish(definitionId: string, version: number, actor: Actor, correlationId: string) {
    return this.db.transaction(async (tx) => {
      const row = (
        await tx.query(
          "UPDATE number_definition_versions v SET status='PUBLISHED',published_at=now() FROM number_definitions d WHERE v.definition_id=d.id AND v.tenant_id=d.tenant_id AND d.id=$1 AND d.tenant_id=$2 AND v.version=$3 AND v.status='DRAFT' RETURNING v.*",
          [definitionId, actor.companyId, version],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'Draft definition version not found');
      await this.audit.write(tx, {
        actor,
        action: 'number.definition.publish',
        targetType: 'number-definition',
        targetId: definitionId,
        correlationId,
        metadata: { version },
        allowedMetadata: ['version'],
      });
      return row;
    });
  }
  public async createVersion(
    definitionId: string,
    input: Readonly<{
      prefix: string;
      suffix: string;
      padding: number;
      startingValue: number;
      increment: number;
      resetPeriod: ResetPeriod;
    }>,
    actor: Actor,
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) => {
      const d = (
        await tx.query<{ version: number }>(
          'UPDATE number_definitions SET version=version+1 WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL RETURNING version',
          [definitionId, actor.companyId],
        )
      ).rows[0];
      if (!d) throw new DomainError('not_found', 'Number definition not found');
      const row = (
        await tx.query(
          'INSERT INTO number_definition_versions(tenant_id,definition_id,version,prefix,suffix,padding,starting_value,increment_by,reset,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',
          [
            actor.companyId,
            definitionId,
            d.version,
            input.prefix,
            input.suffix,
            input.padding,
            input.startingValue,
            input.increment,
            input.resetPeriod,
            actor.employeeId,
          ],
        )
      ).rows[0];
      await this.audit.write(tx, {
        actor,
        action: 'number.definition.version.create',
        targetType: 'number-definition',
        targetId: definitionId,
        correlationId,
        metadata: { version: d.version },
        allowedMetadata: ['version'],
      });
      return row;
    });
  }
  public async allocate(
    definitionId: string,
    idempotencyKey: string,
    actor: Actor,
    correlationId: string,
    now = new Date(),
    expectedVersionId?: string,
  ): Promise<NumberAllocationDto> {
    if (!idempotencyKey || idempotencyKey.length > 200)
      throw new DomainError('invalid_request', 'A bounded idempotency key is required');
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `number:${actor.companyId}:${idempotencyKey}`,
      ]);
      const receipts = (
        await tx.query<{
          definition_id: string;
          id: string;
          definition_version_id: string;
          period_key: string;
          sequence_value: string;
          rendered_value: string;
          requester_id: string;
          correlation_id: string;
          issued_at: Date;
        }>(
          'SELECT receipt.*,v.definition_id FROM issued_numbers receipt JOIN number_definition_versions v ON v.id=receipt.definition_version_id AND v.tenant_id=receipt.tenant_id WHERE receipt.tenant_id=$1 AND receipt.idempotency_key=$2 LIMIT 2',
          [actor.companyId, idempotencyKey],
        )
      ).rows;
      if (receipts.length > 1)
        throw new DomainError(
          'conflict',
          'Historical receipts share this key; review the recorded commands',
        );
      const existing = receipts[0];
      if (
        existing &&
        (existing.requester_id !== actor.employeeId ||
          existing.definition_id !== definitionId ||
          (expectedVersionId !== undefined && existing.definition_version_id !== expectedVersionId))
      )
        throw new DomainError('conflict', 'Idempotency key belongs to another command');
      if (existing)
        return {
          id: existing.id,
          definitionVersionId: existing.definition_version_id,
          period: existing.period_key,
          sequence: Number(existing.sequence_value),
          value: existing.rendered_value,
          requesterId: existing.requester_id,
          correlationId: existing.correlation_id,
          issuedAt: existing.issued_at.toISOString(),
        };

      const v = (
        await tx.query<{
          id: string;
          prefix: string;
          suffix: string;
          padding: number;
          starting_value: string;
          increment_by: string;
          reset: ResetPeriod;
        }>(
          "SELECT v.id,v.prefix,v.suffix,v.padding,v.starting_value,v.increment_by,v.reset FROM number_definition_versions v JOIN number_definitions d ON d.id=v.definition_id AND d.tenant_id=v.tenant_id WHERE d.id=$1 AND d.tenant_id=$2 AND d.deleted_at IS NULL AND v.status='PUBLISHED' ORDER BY v.version DESC LIMIT 1 FOR UPDATE OF v",
          [definitionId, actor.companyId],
        )
      ).rows[0];
      if (!v) throw new DomainError('not_found', 'Published number definition not found');
      if (expectedVersionId !== undefined && v.id !== expectedVersionId)
        throw new DomainError(
          'conflict',
          'The published version changed. Refresh and confirm again',
        );
      const key = period(v.reset, now);
      const counter = (
        await tx.query<{ sequence_value: string }>(
          `INSERT INTO number_counters(tenant_id,definition_version_id,period_key,next_value) VALUES($1,$2,$3,$4::bigint+$5::bigint) ON CONFLICT(tenant_id,definition_version_id,period_key) DO UPDATE SET next_value=number_counters.next_value+$5::bigint RETURNING next_value-$5::bigint sequence_value`,
          [actor.companyId, v.id, key, v.starting_value, v.increment_by],
        )
      ).rows[0];
      if (!counter) throw new DomainError('conflict', 'Number allocation failed');
      const rendered = `${v.prefix}${counter.sequence_value.padStart(v.padding, '0')}${v.suffix}`;
      const row = (
        await tx.query<{ id: string; issued_at: Date }>(
          'INSERT INTO issued_numbers(tenant_id,definition_version_id,period_key,sequence_value,rendered_value,requester_id,idempotency_key,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,issued_at',
          [
            actor.companyId,
            v.id,
            key,
            counter.sequence_value,
            rendered,
            actor.employeeId,
            idempotencyKey,
            correlationId,
          ],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'Number allocation failed');
      await this.audit.write(tx, {
        actor,
        action: 'number.allocate',
        targetType: 'issued-number',
        targetId: row.id,
        correlationId,
        metadata: {
          definitionVersionId: v.id,
          period: key,
          sequence: Number(counter.sequence_value),
        },
        allowedMetadata: ['definitionVersionId', 'period', 'sequence'],
      });
      return {
        id: row.id,
        definitionVersionId: v.id,
        period: key,
        sequence: Number(counter.sequence_value),
        value: rendered,
        requesterId: actor.employeeId,
        correlationId,
        issuedAt: row.issued_at.toISOString(),
      };
    });
  }
}

export class PostgresRuleRepository {
  public constructor(
    private readonly db: Database,
    private readonly audit = new TransactionalAuditWriter(),
  ) {}
  public async list(tenantId: string, filter: PageFilter = { limit: 50 }) {
    const values: unknown[] = [tenantId];
    let keyset = '';
    if (filter.cursor) {
      values.push(filter.cursor);
      keyset = ` AND (d.code,d.id)>(SELECT x.code,x.id FROM rule_definitions x WHERE x.tenant_id=$1 AND x.id=$2::uuid)`;
    }
    if (filter.q) {
      values.push(filter.q);
      keyset += ` AND strpos(lower(d.code),lower($${String(values.length)}::text))>0`;
    }
    values.push(filter.limit + 1);
    const rows = (
      await this.db.query<{ item: Record<string, unknown> }>(
        `SELECT jsonb_build_object(
          'id',d.id,'code',d.code,'version',d.version,
          'versions',coalesce(jsonb_agg(to_jsonb(v) ORDER BY v.version),'[]'::jsonb)
        ) item
        FROM rule_definitions d
        LEFT JOIN rule_definition_versions v ON v.definition_id=d.id AND v.tenant_id=d.tenant_id
        WHERE d.tenant_id=$1 AND d.deleted_at IS NULL${keyset}
        GROUP BY d.id,d.code,d.version ORDER BY d.code,d.id LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    const items = rows.map((row) => row.item);
    return pageEnvelope(items, filter, (item) => String(item.id));
  }
  public async create(
    input: Readonly<{ code: string; ast: unknown; requiredInputs: readonly string[] }>,
    actor: Actor,
    correlationId: string,
  ) {
    const code = assertStableCode(input.code);
    const ast = validateRuleExpression(input.ast);
    return this.db.transaction(async (tx) => {
      const d = (
        await tx.query<{ id: string }>(
          'INSERT INTO rule_definitions(tenant_id,code,created_by) VALUES($1,$2,$3) RETURNING id',
          [actor.companyId, code, actor.employeeId],
        )
      ).rows[0];
      if (!d) throw new DomainError('conflict', 'Rule exists');
      const row = (
        await tx.query(
          'INSERT INTO rule_definition_versions(tenant_id,definition_id,version,ast,required_inputs,created_by) VALUES($1,$2,1,$3,$4,$5) RETURNING *',
          [actor.companyId, d.id, ast, input.requiredInputs, actor.employeeId],
        )
      ).rows[0];
      await this.audit.write(tx, {
        actor,
        action: 'rule.definition.create',
        targetType: 'rule-definition',
        targetId: d.id,
        correlationId,
        metadata: { code },
        allowedMetadata: ['code'],
      });
      return { id: d.id, version: row };
    });
  }
  public async publish(definitionId: string, version: number, actor: Actor, correlationId: string) {
    return this.db.transaction(async (tx) => {
      const row = (
        await tx.query(
          "UPDATE rule_definition_versions v SET status='PUBLISHED',published_at=now() FROM rule_definitions d WHERE v.definition_id=d.id AND d.id=$1 AND d.tenant_id=$2 AND v.version=$3 AND v.status='DRAFT' RETURNING v.*",
          [definitionId, actor.companyId, version],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'Draft rule version not found');
      await this.audit.write(tx, {
        actor,
        action: 'rule.definition.publish',
        targetType: 'rule-definition',
        targetId: definitionId,
        correlationId,
        metadata: { version },
        allowedMetadata: ['version'],
      });
      return row;
    });
  }
  public async createVersion(
    definitionId: string,
    input: Readonly<{ ast: unknown; requiredInputs: readonly string[] }>,
    actor: Actor,
    correlationId: string,
  ) {
    const ast = validateRuleExpression(input.ast);
    return this.db.transaction(async (tx) => {
      const d = (
        await tx.query<{ version: number }>(
          'UPDATE rule_definitions SET version=version+1 WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL RETURNING version',
          [definitionId, actor.companyId],
        )
      ).rows[0];
      if (!d) throw new DomainError('not_found', 'Rule definition not found');
      const row = (
        await tx.query(
          'INSERT INTO rule_definition_versions(tenant_id,definition_id,version,ast,required_inputs,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
          [actor.companyId, definitionId, d.version, ast, input.requiredInputs, actor.employeeId],
        )
      ).rows[0];
      await this.audit.write(tx, {
        actor,
        action: 'rule.definition.version.create',
        targetType: 'rule-definition',
        targetId: definitionId,
        correlationId,
        metadata: { version: d.version },
        allowedMetadata: ['version'],
      });
      return row;
    });
  }
  public async evaluate(
    definitionId: string,
    input: JsonObject,
    idempotencyKey: string,
    actor: Actor,
    correlationId: string,
    expectedVersionId?: string,
  ): Promise<RuleEvaluationDto> {
    if (!idempotencyKey || idempotencyKey.length > 200)
      throw new DomainError('invalid_request', 'A bounded idempotency key is required');
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `rule:${actor.companyId}:${idempotencyKey}`,
      ]);
      const normalized = canonicalJson(input);
      const hash = createHash('sha256').update(normalized).digest('hex');
      const receipts = (
        await tx.query<{
          definition_id: string;
          actor_id: string;
          id: string;
          rule_version_id: string;
          input_hash: string;
          decision: boolean;
          trace: readonly JsonObject[];
          evaluated_at: Date;
          correlation_id: string;
        }>(
          'SELECT receipt.*,v.definition_id FROM rule_evaluations receipt JOIN rule_definition_versions v ON v.id=receipt.rule_version_id AND v.tenant_id=receipt.tenant_id WHERE receipt.tenant_id=$1 AND receipt.idempotency_key=$2 LIMIT 2',
          [actor.companyId, idempotencyKey],
        )
      ).rows;
      if (receipts.length > 1)
        throw new DomainError(
          'conflict',
          'Historical receipts share this key; review the recorded commands',
        );
      const existing = receipts[0];
      if (
        existing &&
        (existing.actor_id !== actor.employeeId ||
          existing.definition_id !== definitionId ||
          (expectedVersionId !== undefined && existing.rule_version_id !== expectedVersionId) ||
          existing.input_hash !== hash)
      )
        throw new DomainError('conflict', 'Idempotency key belongs to another command');
      if (existing)
        return {
          id: existing.id,
          ruleVersionId: existing.rule_version_id,
          inputHash: existing.input_hash,
          decision: existing.decision,
          trace: existing.trace,
          evaluatedAt: existing.evaluated_at.toISOString(),
          correlationId: existing.correlation_id,
        };

      const version = (
        await tx.query<{ id: string; ast: unknown; required_inputs: string[] }>(
          "SELECT v.id,v.ast,v.required_inputs FROM rule_definition_versions v JOIN rule_definitions d ON d.id=v.definition_id AND d.tenant_id=v.tenant_id WHERE d.id=$1 AND d.tenant_id=$2 AND d.deleted_at IS NULL AND v.status='PUBLISHED' ORDER BY v.version DESC LIMIT 1",
          [definitionId, actor.companyId],
        )
      ).rows[0];
      if (!version) throw new DomainError('not_found', 'Published rule not found');
      if (expectedVersionId !== undefined && version.id !== expectedVersionId)
        throw new DomainError(
          'conflict',
          'The published version changed. Refresh and confirm again',
        );
      const result = version.required_inputs.every((path) => hasInputPath(input, path))
        ? evaluateRule(validateRuleExpression(version.ast), input)
        : { decision: false, trace: [{ op: 'default-deny', result: false }] };
      const row = (
        await tx.query<{ id: string; evaluated_at: Date }>(
          'INSERT INTO rule_evaluations(tenant_id,rule_version_id,input,input_hash,decision,trace,actor_id,idempotency_key,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,evaluated_at',
          [
            actor.companyId,
            version.id,
            JSON.stringify(input),
            hash,
            result.decision,
            JSON.stringify(result.trace),
            actor.employeeId,
            idempotencyKey,
            correlationId,
          ],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'Rule evaluation failed');
      await this.audit.write(tx, {
        actor,
        action: 'rule.evaluate',
        targetType: 'rule-evaluation',
        targetId: row.id,
        correlationId,
        metadata: { ruleVersionId: version.id, inputHash: hash, decision: result.decision },
        allowedMetadata: ['ruleVersionId', 'inputHash', 'decision'],
      });
      return {
        id: row.id,
        ruleVersionId: version.id,
        inputHash: hash,
        decision: result.decision,
        trace: result.trace,
        evaluatedAt: row.evaluated_at.toISOString(),
        correlationId,
      };
    });
  }
}

type WorkflowSubjectAccess = Readonly<{
  authorizeInTransaction(
    tx: SqlClient,
    objectType: string,
    objectId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<boolean>;
  employeeVersionInTransaction?(
    tx: SqlClient,
    objectType: string,
    objectId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
  ): Promise<number | null>;
  listWorkflowEmployeesInTransaction?(
    tx: SqlClient,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    filter: PageFilter,
  ): Promise<{
    items: readonly Readonly<{
      id: string;
      employeeNumber: string;
      displayName: string;
      organizationId: string;
      version: number;
    }>[];
    nextCursor: string | null;
  }>;
}>;

export class PostgresWorkflowRepository {
  public constructor(
    private readonly db: Database,
    private readonly audit = new TransactionalAuditWriter(),
    private readonly subjectAccess?: WorkflowSubjectAccess,
  ) {}
  public async list(tenantId: string, filter: PageFilter = { limit: 50 }) {
    const values: unknown[] = [tenantId];
    let keyset = '';
    if (filter.cursor) {
      values.push(filter.cursor);
      keyset = ` AND (d.code,d.id)>(SELECT x.code,x.id FROM workflow_definitions x WHERE x.tenant_id=$1 AND x.id=$2::uuid)`;
    }
    if (filter.q) {
      values.push(filter.q);
      keyset += ` AND strpos(lower(d.code),lower($${String(values.length)}::text))>0`;
    }
    values.push(filter.limit + 1);
    const rows = (
      await this.db.query<{ item: Record<string, unknown> }>(
        `SELECT jsonb_build_object(
          'id',d.id,'code',d.code,'version',d.version,
          'versions',coalesce(jsonb_agg(to_jsonb(v) ORDER BY v.version),'[]'::jsonb)
        ) item
        FROM workflow_definitions d
        LEFT JOIN workflow_definition_versions v ON v.definition_id=d.id AND v.tenant_id=d.tenant_id
        WHERE d.tenant_id=$1 AND d.deleted_at IS NULL${keyset}
        GROUP BY d.id,d.code,d.version ORDER BY d.code,d.id LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    const items = rows.map((row) => row.item);
    return pageEnvelope(items, filter, (item) => String(item.id));
  }
  public async create(
    input: Readonly<{ code: string; spec: WorkflowSpec }>,
    actor: Actor,
    correlationId: string,
  ) {
    const code = assertStableCode(input.code);
    const spec = validateWorkflowSpec(input.spec);
    return this.db.transaction(async (tx) => {
      const d = (
        await tx.query<{ id: string }>(
          'INSERT INTO workflow_definitions(tenant_id,code,created_by) VALUES($1,$2,$3) RETURNING id',
          [actor.companyId, code, actor.employeeId],
        )
      ).rows[0];
      if (!d) throw new DomainError('conflict', 'Workflow exists');
      const row = (
        await tx.query(
          'INSERT INTO workflow_definition_versions(tenant_id,definition_id,version,spec,created_by) VALUES($1,$2,1,$3,$4) RETURNING *',
          [actor.companyId, d.id, spec, actor.employeeId],
        )
      ).rows[0];
      await this.audit.write(tx, {
        actor,
        action: 'workflow.definition.create',
        targetType: 'workflow-definition',
        targetId: d.id,
        correlationId,
        metadata: { code },
        allowedMetadata: ['code'],
      });
      return { id: d.id, version: row };
    });
  }
  public async createVersion(
    id: string,
    specInput: WorkflowSpec,
    actor: Actor,
    correlationId: string,
  ) {
    const spec = validateWorkflowSpec(specInput);
    return this.db.transaction(async (tx) => {
      const d = (
        await tx.query<{ version: number }>(
          'UPDATE workflow_definitions SET version=version+1 WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL RETURNING version',
          [id, actor.companyId],
        )
      ).rows[0];
      if (!d) throw new DomainError('not_found', 'Workflow definition not found');
      const row = (
        await tx.query(
          'INSERT INTO workflow_definition_versions(tenant_id,definition_id,version,spec,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *',
          [actor.companyId, id, d.version, spec, actor.employeeId],
        )
      ).rows[0];
      await this.audit.write(tx, {
        actor,
        action: 'workflow.definition.version.create',
        targetType: 'workflow-definition',
        targetId: id,
        correlationId,
        metadata: { version: d.version },
        allowedMetadata: ['version'],
      });
      return row;
    });
  }
  public async publish(id: string, expectedVersion: number, actor: Actor, correlationId: string) {
    return this.db.transaction(async (tx) => {
      const draft = (
        await tx.query<{ spec: WorkflowSpec }>(
          "SELECT v.spec FROM workflow_definition_versions v JOIN workflow_definitions d ON d.id=v.definition_id AND d.tenant_id=v.tenant_id WHERE d.id=$1 AND d.tenant_id=$2 AND v.version=$3 AND v.status='DRAFT' FOR UPDATE OF v",
          [id, actor.companyId, expectedVersion],
        )
      ).rows[0];
      if (!draft) throw new DomainError('conflict', 'Draft workflow version not found');
      const eligibleActors = [...new Set(draft.spec.steps.flatMap((step) => step.eligibleActors))];
      if (eligibleActors.length) {
        const found = await tx.query(
          'SELECT id FROM employees WHERE company_id=$1 AND active AND deleted_at IS NULL AND id=ANY($2::uuid[])',
          [actor.companyId, eligibleActors],
        );
        if (found.rowCount !== eligibleActors.length)
          throw new DomainError('invalid_request', 'Workflow contains an unavailable actor');
      }
      const eligibleRoles = [...new Set(draft.spec.steps.flatMap((step) => step.eligibleRoles))];
      if (eligibleRoles.length) {
        const found = await tx.query(
          'SELECT code FROM roles WHERE organization_id=$1 AND deleted_at IS NULL AND code=ANY($2::text[])',
          [actor.companyId, eligibleRoles],
        );
        if (found.rowCount !== eligibleRoles.length)
          throw new DomainError('invalid_request', 'Workflow contains an unavailable role');
      }
      const row = (
        await tx.query(
          "UPDATE workflow_definition_versions v SET status='PUBLISHED',published_at=now() FROM workflow_definitions d WHERE v.definition_id=d.id AND d.id=$1 AND d.tenant_id=$2 AND v.version=$3 AND v.status='DRAFT' RETURNING v.*",
          [id, actor.companyId, expectedVersion],
        )
      ).rows[0];
      if (!row) throw new DomainError('conflict', 'Draft workflow version not found');
      await this.audit.write(tx, {
        actor,
        action: 'workflow.definition.publish',
        targetType: 'workflow-definition',
        targetId: id,
        correlationId,
        metadata: { version: expectedVersion },
        allowedMetadata: ['version'],
      });
      return row;
    });
  }
  public async start(
    definitionId: string,
    subjectType: string,
    subjectId: string,
    idempotencyKey: string,
    actor: Actor,
    correlationId: string,
    scopes: readonly DataScope[] = [],
    anchors: readonly ScopeAnchor[] = [],
    definitionVersion?: number,
    subjectVersion?: number,
  ) {
    if (!idempotencyKey || idempotencyKey.length > 200)
      throw new DomainError('invalid_request', 'A bounded idempotency key is required');
    return this.db.transaction(async (tx) => {
      if (!this.subjectAccess)
        throw new DomainError('not_found', 'Workflow subject is not registered or unavailable');
      const authorized = await this.subjectAccess.authorizeInTransaction(
        tx,
        subjectType,
        subjectId,
        actor,
        scopes,
        anchors,
      );
      if (!authorized)
        throw new DomainError('not_found', 'Workflow subject is not registered or unavailable');
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `workflow-start:${actor.companyId}:${actor.employeeId}:${idempotencyKey}`,
      ]);
      if (definitionVersion === undefined || subjectVersion === undefined) {
        // Read-only compatibility for a retry that predates actor-bound receipts.
        // Versionless calls can never start a new process.
        const legacy = (
          await tx.query(
            `SELECT w.* FROM workflow_instances w
              JOIN workflow_definition_versions v ON v.id=w.definition_version_id AND v.tenant_id=w.tenant_id
              JOIN workflow_definitions d ON d.id=v.definition_id AND d.tenant_id=v.tenant_id
              WHERE w.tenant_id=$1 AND w.requester_id=$2 AND w.subject_type=$3 AND w.subject_id=$4
                AND w.idempotency_key=$5 AND w.source_version IS NULL AND d.id=$6
              ORDER BY w.started_at,w.id LIMIT 2`,
            [
              actor.companyId,
              actor.employeeId,
              subjectType,
              subjectId,
              idempotencyKey,
              definitionId,
            ],
          )
        ).rows;
        if (legacy.length === 1)
          return { ...legacy[0], sourceVersion: legacy[0]?.source_version ?? null };
        if (legacy.length > 1)
          throw new DomainError('conflict', 'Legacy workflow retry is ambiguous');
        throw new DomainError(
          'invalid_request',
          'A versioned employee source and workflow version are required',
        );
      }
      if (
        !Number.isSafeInteger(definitionVersion) ||
        definitionVersion < 1 ||
        !Number.isSafeInteger(subjectVersion) ||
        subjectVersion < 1 ||
        subjectType !== 'employee'
      )
        throw new DomainError(
          'invalid_request',
          'A versioned employee source and workflow version are required',
        );
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify([definitionId, definitionVersion, subjectType, subjectId, subjectVersion]),
        )
        .digest('hex');
      const prior = (
        await tx.query<{ request_fingerprint: string; instance_id: string }>(
          `SELECT request_fingerprint,instance_id FROM workflow_start_receipts
            WHERE tenant_id=$1 AND actor_id=$2 AND action='workflow.instance.start' AND idempotency_key=$3`,
          [actor.companyId, actor.employeeId, idempotencyKey],
        )
      ).rows[0];
      if (prior) {
        if (prior.request_fingerprint !== fingerprint)
          throw new DomainError(
            'conflict',
            'Idempotency key is bound to a different workflow request',
          );
        const previous = (
          await tx.query('SELECT * FROM workflow_instances WHERE id=$1 AND tenant_id=$2', [
            prior.instance_id,
            actor.companyId,
          ])
        ).rows[0];
        if (!previous) throw new DomainError('conflict', 'Workflow start receipt is unavailable');
        return { ...previous, sourceVersion: previous.source_version ?? null };
      }
      const sourceVersion = this.subjectAccess.employeeVersionInTransaction
        ? await this.subjectAccess.employeeVersionInTransaction(
            tx,
            subjectType,
            subjectId,
            actor,
            scopes,
            anchors,
          )
        : null;
      if (sourceVersion !== subjectVersion)
        throw new DomainError('conflict', 'Employee source changed; refresh and select it again');
      const v = (
        await tx.query<{ id: string; spec: WorkflowSpec }>(
          "SELECT v.id,v.spec FROM workflow_definition_versions v JOIN workflow_definitions d ON d.id=v.definition_id AND d.tenant_id=v.tenant_id WHERE d.id=$1 AND d.tenant_id=$2 AND d.deleted_at IS NULL AND v.version=$3 AND v.status='PUBLISHED'",
          [definitionId, actor.companyId, definitionVersion],
        )
      ).rows[0];
      if (!v)
        throw new DomainError('conflict', 'Published workflow version changed; refresh and retry');
      const internalIdempotencyKey = createHash('sha256')
        .update(`${actor.companyId}:${actor.employeeId}:${idempotencyKey}`)
        .digest('hex');
      const instance = (
        await tx.query<{ id: string; source_version: number }>(
          'INSERT INTO workflow_instances(tenant_id,definition_version_id,state,requester_id,subject_type,subject_id,source_version,idempotency_key,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
          [
            actor.companyId,
            v.id,
            v.spec.initialState,
            actor.employeeId,
            subjectType,
            subjectId,
            subjectVersion,
            internalIdempotencyKey,
            correlationId,
          ],
        )
      ).rows[0];
      if (!instance) throw new DomainError('conflict', 'Workflow start failed');
      await tx.query(
        `INSERT INTO workflow_start_receipts
          (tenant_id,actor_id,action,idempotency_key,request_fingerprint,definition_version_id,subject_type,subject_id,subject_version,instance_id)
         VALUES($1,$2,'workflow.instance.start',$3,$4,$5,$6,$7,$8,$9)`,
        [
          actor.companyId,
          actor.employeeId,
          idempotencyKey,
          fingerprint,
          v.id,
          subjectType,
          subjectId,
          subjectVersion,
          instance.id,
        ],
      );
      const step = v.spec.steps[0];
      if (!step) throw new DomainError('invalid_request', 'Workflow requires a step');
      const assignee = step.eligibleActors[0];
      const role = step.eligibleRoles[0];
      await tx.query(
        "INSERT INTO workflow_tasks(tenant_id,instance_id,step_key,status,assigned_actor_id,assigned_role_code) VALUES($1,$2,$3,'OPEN',$4,$5)",
        [actor.companyId, instance.id, step.key, assignee ?? null, assignee ? null : role],
      );
      await tx.query(
        "INSERT INTO workflow_transitions(tenant_id,instance_id,from_state,to_state,actor_id,reason,correlation_id) VALUES($1,$2,NULL,$3,$4,'started',$5)",
        [actor.companyId, instance.id, v.spec.initialState, actor.employeeId, correlationId],
      );
      await this.audit.write(tx, {
        actor,
        action: 'workflow.instance.start',
        targetType: 'workflow-instance',
        targetId: instance.id,
        correlationId,
        metadata: { definitionVersionId: v.id, definitionVersion, subjectId, subjectVersion },
        allowedMetadata: [
          'definitionVersionId',
          'definitionVersion',
          'subjectId',
          'subjectVersion',
        ],
      });
      return { ...instance, sourceVersion: instance.source_version };
    });
  }
  public async listWorkflowEmployees(
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    filter: PageFilter,
  ) {
    const subjectAccess = this.subjectAccess;
    const listEmployees = subjectAccess?.listWorkflowEmployeesInTransaction;
    if (!subjectAccess || !listEmployees)
      throw new DomainError('not_found', 'Workflow employee sources are unavailable');
    return this.db.transaction((tx) =>
      listEmployees.call(subjectAccess, tx, actor, scopes, anchors, filter),
    );
  }
  public async listWorkflowChoices(tenantId: string, filter: PageFilter) {
    const values: unknown[] = [tenantId];
    let keyset = '';
    if (filter.cursor) {
      values.push(filter.cursor);
      keyset += ` AND (d.code,d.id)>(SELECT x.code,x.id FROM workflow_definitions x WHERE x.tenant_id=$1 AND x.id=$2::uuid)`;
    }
    if (filter.q) {
      values.push(filter.q);
      keyset += ` AND strpos(lower(d.code),lower($${String(values.length)}::text))>0`;
    }
    values.push(filter.limit + 1);
    const rows = (
      await this.db.query<{
        id: string;
        code: string;
        version: number;
      }>(
        `SELECT d.id,d.code,published.version
           FROM workflow_definitions d
           JOIN LATERAL (
             SELECT v.version FROM workflow_definition_versions v
              WHERE v.definition_id=d.id AND v.tenant_id=d.tenant_id AND v.status='PUBLISHED'
              ORDER BY v.version DESC LIMIT 1
           ) published ON true
          WHERE d.tenant_id=$1 AND d.deleted_at IS NULL${keyset}
          ORDER BY d.code,d.id LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    return pageEnvelope(rows, filter, (row) => row.id);
  }
  public async listTasks(
    actor: Actor,
    filter: PageFilter = { limit: 50 },
    scopes: readonly DataScope[] = [],
    anchors: readonly ScopeAnchor[] = [],
  ) {
    const scoped = employeeScopedPredicate(scopes, actor.employeeId, actor.companyId, anchors, 3);
    const values: unknown[] = [actor.companyId, actor.employeeId, ...scoped.values];
    let keyset = '';
    if (filter.cursor) {
      values.push(filter.cursor);
      const cursorVisible = (
        await this.db.query(
          `SELECT t.id FROM workflow_tasks t
             JOIN workflow_instances w ON w.id=t.instance_id AND w.tenant_id=t.tenant_id
             JOIN employees e ON e.id=w.subject_id AND e.company_id=w.tenant_id
            WHERE t.tenant_id=$1
              AND (t.assigned_actor_id=$2 OR (t.assigned_role_code IS NOT NULL AND EXISTS(
                SELECT 1 FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id
                WHERE era.employee_id=$2 AND r.organization_id=$1
                  AND r.code=t.assigned_role_code AND r.deleted_at IS NULL
              )))
              AND w.subject_type='employee'
              AND EXISTS(
                SELECT 1 FROM business_object_definitions definition
                WHERE definition.tenant_id=$1 AND lower(definition.code)='employee'
                  AND definition.deleted_at IS NULL AND EXISTS(
                    SELECT 1 FROM business_object_versions registered_version
                    WHERE registered_version.definition_id=definition.id
                      AND registered_version.tenant_id=definition.tenant_id
                      AND registered_version.status='PUBLISHED'
                  )
              )
              AND EXISTS(
                SELECT 1 FROM employees active_actor
                WHERE active_actor.id=$2 AND active_actor.company_id=$1
                  AND active_actor.active AND active_actor.deleted_at IS NULL
              )
              AND e.active AND e.deleted_at IS NULL AND ${scoped.predicate}
              AND t.id=$${String(values.length)}::uuid`,
          values,
        )
      ).rowCount;
      if (!cursorVisible)
        throw new DomainError('invalid_request', 'Workflow cursor is unavailable');
      keyset = ` AND (t.created_at,t.id)<(SELECT x.created_at,x.id FROM workflow_tasks x WHERE x.tenant_id=$1 AND x.id=$${String(values.length)}::uuid)`;
    }
    if (filter.q) {
      values.push(filter.q);
      keyset += ` AND strpos(lower(concat_ws(' ',t.step_key,w.subject_type,w.subject_id::text)),lower($${String(values.length)}::text))>0`;
    }
    values.push(filter.limit + 1);
    const rows = (
      await this.db.query<Record<string, unknown>>(
        `SELECT t.*,w.subject_type,w.subject_id,w.source_version AS "sourceVersion",
                w.version AS "instanceVersion",e.version AS "sourceCurrentVersion",
                (w.source_version IS NULL OR w.source_version<>e.version) AS "sourceStale",
                t.version AS "taskVersion"
           FROM workflow_tasks t JOIN workflow_instances w ON w.id=t.instance_id AND w.tenant_id=t.tenant_id
           JOIN employees e ON e.id=w.subject_id AND e.company_id=w.tenant_id
          WHERE t.tenant_id=$1 AND t.status IN('OPEN','CLAIMED')
            AND (t.assigned_actor_id=$2 OR (t.assigned_role_code IS NOT NULL AND EXISTS(
              SELECT 1 FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id
              WHERE era.employee_id=$2 AND r.organization_id=$1
                AND r.code=t.assigned_role_code AND r.deleted_at IS NULL
            )))
            AND w.subject_type='employee'
            AND EXISTS(
              SELECT 1 FROM business_object_definitions definition
              WHERE definition.tenant_id=$1 AND lower(definition.code)='employee'
                AND definition.deleted_at IS NULL AND EXISTS(
                  SELECT 1 FROM business_object_versions registered_version
                  WHERE registered_version.definition_id=definition.id
                    AND registered_version.tenant_id=definition.tenant_id
                    AND registered_version.status='PUBLISHED'
                )
            )
            AND EXISTS(
              SELECT 1 FROM employees active_actor
              WHERE active_actor.id=$2 AND active_actor.company_id=$1
                AND active_actor.active AND active_actor.deleted_at IS NULL
            )
            AND e.active AND e.deleted_at IS NULL AND ${scoped.predicate}${keyset}
          ORDER BY t.created_at DESC,t.id DESC LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    return pageEnvelope(rows, filter, (row) => String(row.id));
  }
  public async taskHistory(
    taskId: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[] = [],
    auditScopes: readonly DataScope[] = [],
    auditAnchors: readonly ScopeAnchor[] = [],
    allowAuditFallback = false,
  ) {
    return this.db.transaction(async (tx) => {
      const task = (
        await tx.query<{
          id: string;
          instance_id: string;
          step_key: string;
          status: string;
          version: number;
          subject_type: string;
          subject_id: string;
          source_version: number | null;
          source_rebound_by: string | null;
          source_rebound_at: Date | null;
          state: string;
          workflow_version: number;
          task_related: boolean;
        }>(
          `SELECT t.id,t.instance_id,t.step_key,t.status,t.version,
                  w.subject_type,w.subject_id,w.source_version,w.source_rebound_by,w.source_rebound_at,
                  w.state,w.version workflow_version,
                  (t.assigned_actor_id=$3 OR w.requester_id=$3 OR EXISTS(
                    SELECT 1 FROM workflow_decisions d
                    WHERE d.tenant_id=t.tenant_id AND d.task_id=t.id AND d.actor_id=$3
                  ) OR (t.assigned_role_code IS NOT NULL AND EXISTS(
                    SELECT 1 FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id
                    WHERE era.employee_id=$3 AND r.organization_id=$2
                      AND r.code=t.assigned_role_code AND r.deleted_at IS NULL
                  ))) AS task_related
           FROM workflow_tasks t JOIN workflow_instances w
             ON w.id=t.instance_id AND w.tenant_id=t.tenant_id
           WHERE t.id=$1 AND t.tenant_id=$2 AND ($4::boolean OR (
             t.assigned_actor_id=$3 OR w.requester_id=$3 OR EXISTS(
               SELECT 1 FROM workflow_decisions d
               WHERE d.tenant_id=t.tenant_id AND d.task_id=t.id AND d.actor_id=$3
             ) OR (t.assigned_role_code IS NOT NULL AND EXISTS(
               SELECT 1 FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id
               WHERE era.employee_id=$3 AND r.organization_id=$2
                 AND r.code=t.assigned_role_code AND r.deleted_at IS NULL
             )))
           ) FOR SHARE OF t,w`,
          [taskId, actor.companyId, actor.employeeId, allowAuditFallback],
        )
      ).rows[0];
      if (!task) throw new DomainError('not_found', 'Workflow task history not found');
      const sourceAuthorized = Boolean(
        scopes.length > 0 &&
        this.subjectAccess &&
        (await this.subjectAccess.authorizeInTransaction(
          tx,
          task.subject_type,
          task.subject_id,
          actor,
          scopes,
          anchors,
        )),
      );
      if (!sourceAuthorized) {
        const source =
          task.subject_type === 'employee'
            ? (
                await tx.query<{ live: boolean }>(
                  'SELECT active AND deleted_at IS NULL AS live FROM employees WHERE id=$1 AND company_id=$2 FOR SHARE',
                  [task.subject_id, actor.companyId],
                )
              ).rows[0]
            : undefined;
        if (
          source?.live !== false ||
          !['DECIDED', 'CANCELLED'].includes(task.status) ||
          auditScopes.length === 0
        )
          throw new DomainError('not_found', 'Workflow task history not found');
        const auditScope = auditScopePredicate(auditScopes, actor.employeeId, auditAnchors, 3);
        const clauses = [
          'a.organization_id=$1',
          auditScope.sql,
          `((a.action='workflow.task.decide' AND a.target_type='workflow-task' AND a.target_id=$2)
            OR (a.action='workflow.instance.source.rebind' AND a.target_type='workflow-instance'
                AND a.target_id=$3 AND a.metadata->>'taskId'=$2::text))`,
        ];
        const auditEvents = (
          await tx.query<{
            action: string;
            outcome: string;
            occurredAt: Date;
            decision: string | null;
          }>(
            `SELECT a.action,a.outcome,a.occurred_at AS "occurredAt",
                    CASE WHEN a.action='workflow.task.decide' THEN a.metadata->>'decision' ELSE NULL END AS decision
               FROM audit_events a
              WHERE ${clauses.join(' AND ')}
              ORDER BY a.occurred_at,a.id`,
            [actor.companyId, taskId, task.instance_id, ...auditScope.values],
          )
        ).rows;
        if (!auditEvents.length)
          throw new DomainError('not_found', 'Workflow task history not found');
        return {
          task: { id: task.id, status: task.status },
          sourceResolved: false,
          summary: auditEvents.map((event) => ({
            action: event.action,
            outcome: event.outcome,
            occurredAt: event.occurredAt.toISOString(),
            ...(event.decision ? { decision: event.decision } : {}),
          })),
        };
      }
      if (!task.task_related) throw new DomainError('not_found', 'Workflow task history not found');
      if (!this.subjectAccess)
        throw new DomainError('not_found', 'Workflow task history not found');
      const sourceCurrentVersion = this.subjectAccess.employeeVersionInTransaction
        ? await this.subjectAccess.employeeVersionInTransaction(
            tx,
            task.subject_type,
            task.subject_id,
            actor,
            scopes,
            anchors,
          )
        : null;
      const decisions = (
        await tx.query(
          'SELECT id,actor_id AS "actorId",decision,comment,decided_at AS "decidedAt" FROM workflow_decisions WHERE tenant_id=$1 AND task_id=$2 ORDER BY decided_at,id',
          [actor.companyId, taskId],
        )
      ).rows;
      const transitions = (
        await tx.query(
          'SELECT id,from_state AS "fromState",to_state AS "toState",actor_id AS "actorId",reason,occurred_at AS "occurredAt" FROM workflow_transitions WHERE tenant_id=$1 AND instance_id=$2 ORDER BY occurred_at,id',
          [actor.companyId, task.instance_id],
        )
      ).rows;
      return {
        task: {
          ...task,
          instanceVersion: task.workflow_version,
          sourceCurrentVersion,
          sourceStale: task.source_version === null || task.source_version !== sourceCurrentVersion,
          sourceVersion: task.source_version,
          sourceReboundBy: task.source_rebound_by,
          sourceReboundAt: task.source_rebound_at?.toISOString() ?? null,
        },
        sourceVersion: task.source_version,
        sourceCurrentVersion,
        sourceStale: task.source_version === null || task.source_version !== sourceCurrentVersion,
        sourceReboundAt: task.source_rebound_at?.toISOString() ?? null,
        decisions,
        transitions,
      };
    });
  }
  public async rebindSourceVersion(
    taskId: string,
    subjectType: string,
    subjectId: string,
    subjectVersion: number,
    expectedTaskVersion: number,
    expectedInstanceVersion: number,
    idempotencyKey: string,
    actor: Actor,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[],
    correlationId: string,
  ) {
    if (!idempotencyKey || idempotencyKey.length > 200)
      throw new DomainError('invalid_request', 'A bounded idempotency key is required');
    if (subjectType !== 'employee' || !Number.isSafeInteger(subjectVersion) || subjectVersion < 1)
      throw new DomainError('invalid_request', 'A current employee source is required');
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `workflow-rebind:${actor.companyId}:${actor.employeeId}:${idempotencyKey}`,
      ]);
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            taskId,
            subjectType,
            subjectId,
            subjectVersion,
            expectedTaskVersion,
            expectedInstanceVersion,
          ]),
        )
        .digest('hex');
      const prior = (
        await tx.query<{
          request_fingerprint: string;
          instance_id: string;
          result_task_id: string;
          result_task_version: number;
          result_instance_version: number;
          result_source_version: number;
          subject_type: string;
          subject_id: string;
        }>(
          `SELECT r.request_fingerprint,r.instance_id,r.result_task_id,r.result_task_version,
                  r.result_instance_version,r.result_source_version,i.subject_type,i.subject_id
             FROM workflow_start_receipts r
             JOIN workflow_instances i ON i.id=r.instance_id AND i.tenant_id=r.tenant_id
            WHERE r.tenant_id=$1 AND r.actor_id=$2 AND r.action='workflow.instance.source.rebind'
              AND r.idempotency_key=$3
            FOR SHARE OF r,i`,
          [actor.companyId, actor.employeeId, idempotencyKey],
        )
      ).rows[0];
      if (prior) {
        if (
          !this.subjectAccess ||
          !(await this.subjectAccess.authorizeInTransaction(
            tx,
            prior.subject_type,
            prior.subject_id,
            actor,
            scopes,
            anchors,
          ))
        )
          throw new DomainError('not_found', 'Workflow task source is unavailable');
        if (prior.request_fingerprint !== fingerprint || prior.result_task_id !== taskId)
          throw new DomainError(
            'conflict',
            'Idempotency key is bound to a different source rebind',
          );
        return {
          taskId: prior.result_task_id,
          instanceId: prior.instance_id,
          sourceVersion: prior.result_source_version,
          taskVersion: prior.result_task_version,
          instanceVersion: prior.result_instance_version,
          replayed: true,
        };
      }
      const task = (
        await tx.query<{
          id: string;
          instance_id: string;
          task_version: number;
          instance_version: number;
          source_type: string;
          source_id: string;
          source_version: number | null;
          definition_version_id: string;
        }>(
          `SELECT t.id,t.instance_id,t.version task_version,w.version instance_version,
                  w.subject_type source_type,w.subject_id source_id,w.source_version,w.definition_version_id
             FROM workflow_tasks t JOIN workflow_instances w ON w.id=t.instance_id AND w.tenant_id=t.tenant_id
            WHERE t.id=$1 AND t.tenant_id=$2 AND t.status IN('OPEN','CLAIMED')
              AND (t.assigned_actor_id=$3 OR (t.assigned_role_code IS NOT NULL AND EXISTS(
                SELECT 1 FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id
                 WHERE era.employee_id=$3 AND r.organization_id=$2
                   AND r.code=t.assigned_role_code AND r.deleted_at IS NULL)))
            FOR UPDATE OF t,w`,
          [taskId, actor.companyId, actor.employeeId],
        )
      ).rows[0];
      if (
        task?.source_type !== subjectType ||
        task.source_id !== subjectId ||
        !this.subjectAccess ||
        !(await this.subjectAccess.authorizeInTransaction(
          tx,
          subjectType,
          subjectId,
          actor,
          scopes,
          anchors,
        ))
      )
        throw new DomainError('not_found', 'Workflow task source is unavailable');
      const currentVersion = this.subjectAccess.employeeVersionInTransaction
        ? await this.subjectAccess.employeeVersionInTransaction(
            tx,
            subjectType,
            subjectId,
            actor,
            scopes,
            anchors,
          )
        : null;
      if (currentVersion !== subjectVersion)
        throw new DomainError('conflict', 'Employee source changed; refresh and select it again');
      if (task.source_version === subjectVersion)
        throw new DomainError('conflict', 'Workflow source is current; no rebind is needed');
      if (
        task.task_version !== expectedTaskVersion ||
        task.instance_version !== expectedInstanceVersion
      )
        throw new DomainError('conflict', 'Workflow changed; refresh before rebinding');
      const updatedInstance = await tx.query<{ version: number; source_version: number }>(
        `UPDATE workflow_instances SET source_version=$3,source_rebound_by=$4,
             source_rebound_at=clock_timestamp(),version=version+1
          WHERE id=$1 AND tenant_id=$2 AND version=$5
          RETURNING version,source_version`,
        [
          task.instance_id,
          actor.companyId,
          subjectVersion,
          actor.employeeId,
          expectedInstanceVersion,
        ],
      );
      if (!updatedInstance.rows[0])
        throw new DomainError('conflict', 'Workflow changed; refresh before rebinding');
      const updatedTask = (
        await tx.query<{ version: number }>(
          'UPDATE workflow_tasks SET version=version+1 WHERE id=$1 AND tenant_id=$2 AND version=$3 RETURNING version',
          [taskId, actor.companyId, expectedTaskVersion],
        )
      ).rows[0];
      if (!updatedTask)
        throw new DomainError('conflict', 'Workflow task changed; refresh before rebinding');
      await tx.query(
        `INSERT INTO workflow_start_receipts
          (tenant_id,actor_id,action,idempotency_key,request_fingerprint,definition_version_id,subject_type,subject_id,subject_version,instance_id,result_task_id,result_task_version,result_instance_version,result_source_version)
         VALUES($1,$2,'workflow.instance.source.rebind',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          actor.companyId,
          actor.employeeId,
          idempotencyKey,
          fingerprint,
          task.definition_version_id,
          subjectType,
          subjectId,
          subjectVersion,
          task.instance_id,
          taskId,
          updatedTask.version,
          updatedInstance.rows[0].version,
          subjectVersion,
        ],
      );
      await this.audit.write(tx, {
        actor,
        action: 'workflow.instance.source.rebind',
        targetType: 'workflow-instance',
        targetId: task.instance_id,
        correlationId,
        metadata: { taskId, subjectId, subjectVersion },
        allowedMetadata: ['taskId', 'subjectId', 'subjectVersion'],
      });
      return {
        taskId,
        instanceId: task.instance_id,
        sourceVersion: subjectVersion,
        taskVersion: updatedTask.version,
        instanceVersion: updatedInstance.rows[0].version,
        replayed: false,
      };
    });
  }
  public async decide(
    taskId: string,
    decision: string,
    comment: string | null,
    idempotencyKey: string,
    expectedVersion: number,
    actor: Actor,
    correlationId: string,
    scopes: readonly DataScope[] = [],
    anchors: readonly ScopeAnchor[] = [],
  ) {
    if (!idempotencyKey || idempotencyKey.length > 200)
      throw new DomainError('invalid_request', 'A bounded idempotency key is required');
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `workflow-decision:${actor.companyId}:${taskId}:${idempotencyKey}`,
      ]);
      const prior = (
        await tx.query<{ subject_type: string; subject_id: string }>(
          'SELECT d.*,w.subject_type,w.subject_id FROM workflow_decisions d JOIN workflow_tasks t ON t.id=d.task_id AND t.tenant_id=d.tenant_id JOIN workflow_instances w ON w.id=t.instance_id AND w.tenant_id=t.tenant_id WHERE d.tenant_id=$1 AND d.task_id=$2 AND d.idempotency_key=$3 AND d.actor_id=$4 AND d.decision=$5 AND d.comment IS NOT DISTINCT FROM $6 AND (t.assigned_actor_id=$4 OR (t.assigned_role_code IS NOT NULL AND EXISTS(SELECT 1 FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id WHERE era.employee_id=$4 AND r.organization_id=$1 AND r.code=t.assigned_role_code AND r.deleted_at IS NULL)))',
          [actor.companyId, taskId, idempotencyKey, actor.employeeId, decision, comment],
        )
      ).rows[0];
      if (prior) {
        if (
          !this.subjectAccess ||
          !(await this.subjectAccess.authorizeInTransaction(
            tx,
            prior.subject_type,
            prior.subject_id,
            actor,
            scopes,
            anchors,
          ))
        )
          throw new DomainError('not_found', 'Workflow subject is not registered or unavailable');
        return prior;
      }
      const subject = (
        await tx.query<{ subject_type: string; subject_id: string; source_version: number | null }>(
          `SELECT w.subject_type,w.subject_id,w.source_version FROM workflow_tasks t
           JOIN workflow_instances w ON w.id=t.instance_id AND w.tenant_id=t.tenant_id
           WHERE t.id=$1 AND t.tenant_id=$2 AND t.status IN('OPEN','CLAIMED')
             AND (t.assigned_actor_id=$3 OR (t.assigned_role_code IS NOT NULL AND EXISTS(
               SELECT 1 FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id
               WHERE era.employee_id=$3 AND r.organization_id=$2
                 AND r.code=t.assigned_role_code AND r.deleted_at IS NULL)))
           FOR UPDATE OF t,w`,
          [taskId, actor.companyId, actor.employeeId],
        )
      ).rows[0];
      if (
        !subject ||
        !this.subjectAccess ||
        !(await this.subjectAccess.authorizeInTransaction(
          tx,
          subject.subject_type,
          subject.subject_id,
          actor,
          scopes,
          anchors,
        ))
      )
        throw new DomainError('not_found', 'Workflow subject is not registered or unavailable');
      if (subject.source_version === null)
        throw new DomainError(
          'conflict',
          'Legacy workflow source must be explicitly rebound before deciding',
        );
      const currentSourceVersion = this.subjectAccess.employeeVersionInTransaction
        ? await this.subjectAccess.employeeVersionInTransaction(
            tx,
            subject.subject_type,
            subject.subject_id,
            actor,
            scopes,
            anchors,
          )
        : null;
      if (currentSourceVersion !== subject.source_version)
        throw new DomainError(
          'conflict',
          'Workflow source changed; rebind or refresh before deciding',
        );
      const task = (
        await tx.query<{ instance_id: string; step_key: string }>(
          "UPDATE workflow_tasks t SET status='DECIDED',version=version+1,claimed_by=$3 WHERE t.id=$1 AND t.tenant_id=$2 AND t.version=$4 AND t.status IN('OPEN','CLAIMED') AND (t.assigned_actor_id=$3 OR (t.assigned_role_code IS NOT NULL AND EXISTS(SELECT 1 FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id WHERE era.employee_id=$3 AND r.organization_id=$2 AND r.code=t.assigned_role_code AND r.deleted_at IS NULL))) RETURNING instance_id,step_key",
          [taskId, actor.companyId, actor.employeeId, expectedVersion],
        )
      ).rows[0];
      if (!task) throw new DomainError('conflict', 'Task is stale, unavailable, or not assigned');
      const state = (
        await tx.query<{ state: string; spec: WorkflowSpec }>(
          'SELECT i.state,v.spec FROM workflow_instances i JOIN workflow_definition_versions v ON v.id=i.definition_version_id AND v.tenant_id=i.tenant_id WHERE i.id=$1 AND i.tenant_id=$2 FOR UPDATE OF i',
          [task.instance_id, actor.companyId],
        )
      ).rows[0];
      if (!state) throw new DomainError('not_found', 'Workflow instance not found');
      const transition = state.spec.transitions.find(
        (t) => t.from === state.state && t.decision === decision,
      );
      if (!transition)
        throw new DomainError('invalid_request', 'Decision is not valid for current state');
      const row = (
        await tx.query(
          'INSERT INTO workflow_decisions(tenant_id,task_id,actor_id,decision,comment,idempotency_key,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',
          [
            actor.companyId,
            taskId,
            actor.employeeId,
            decision,
            comment,
            idempotencyKey,
            correlationId,
          ],
        )
      ).rows[0];
      await tx.query(
        'UPDATE workflow_instances SET state=$3,version=version+1,completed_at=CASE WHEN $3=ANY($4::text[]) THEN now() ELSE completed_at END WHERE id=$1 AND tenant_id=$2',
        [task.instance_id, actor.companyId, transition.to, state.spec.terminalStates],
      );
      if (!state.spec.terminalStates.includes(transition.to)) {
        const currentIndex = state.spec.steps.findIndex((step) => step.key === task.step_key);
        const nextStep = state.spec.steps[currentIndex + 1];
        if (!nextStep)
          throw new DomainError(
            'invalid_request',
            'A non-terminal transition requires a subsequent workflow step',
          );
        const assignedActor = nextStep.eligibleActors[0];
        await tx.query(
          "INSERT INTO workflow_tasks(tenant_id,instance_id,step_key,status,assigned_actor_id,assigned_role_code) VALUES($1,$2,$3,'OPEN',$4,$5)",
          [
            actor.companyId,
            task.instance_id,
            nextStep.key,
            assignedActor ?? null,
            assignedActor ? null : nextStep.eligibleRoles[0],
          ],
        );
      }
      await tx.query(
        'INSERT INTO workflow_transitions(tenant_id,instance_id,from_state,to_state,actor_id,reason,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [
          actor.companyId,
          task.instance_id,
          state.state,
          transition.to,
          actor.employeeId,
          decision,
          correlationId,
        ],
      );
      await this.audit.write(tx, {
        actor,
        action: 'workflow.task.decide',
        targetType: 'workflow-task',
        targetId: taskId,
        correlationId,
        metadata: { decision, toState: transition.to },
        allowedMetadata: ['decision', 'toState'],
      });
      return row;
    });
  }
}
