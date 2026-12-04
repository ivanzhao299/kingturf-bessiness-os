import { DomainError, type AuthorizationContext } from '@kingturf/domain';
import type { Database, Transaction } from '@kingturf/database';
import { authorizeQuery } from '../policy.ts';
import { recordScopeSql } from '../scope-sql.ts';
import { writeAuditEvent } from '../audit-outbox.ts';
import { canonicalHash, capabilityFor, type DataRecord, type RecordKind } from './model.ts';

type Row = {
  id: string;
  kind: RecordKind;
  currency: 'CNY';
  payload: Record<string, unknown>;
  version: number;
  file_hash: string;
  source_sheet: string;
  source_row_key: string;
};
const readFields = [
  'id',
  'kind',
  'currency',
  'payload',
  'version',
  'file_hash',
  'source_sheet',
  'source_row_key',
];
const writeFields = ['kind', 'currency', 'source', 'payload'];

export function authorizeBatch(records: DataRecord[], context: AuthorizationContext) {
  for (const kind of new Set(records.map((record) => record.kind))) {
    authorizeQuery(context, capabilityFor(kind), writeFields);
  }
}

async function ownerOrganization(tx: Transaction, context: AuthorizationContext) {
  const { employeeId, companyId } = context.actor;
  const result = await tx.query<{ organization_id: string }>(
    'SELECT organization_id FROM employees WHERE id=$1 AND company_id=$2 AND active AND deleted_at IS NULL',
    [employeeId, companyId],
  );
  const employee = result.rows[0];
  if (!employee) throw new DomainError('forbidden', '账号不具备有效组织归属');
  return employee.organization_id;
}

type Write = {
  tx: Transaction;
  record: DataRecord;
  context: AuthorizationContext;
  correlationId: string;
};

async function recordRevision(write: Write, id: string, version: number) {
  const { tx, context, record, correlationId } = write;
  const { companyId, employeeId } = context.actor;
  await tx.query(
    'INSERT INTO business_data_revisions(record_id,tenant_id,version,payload,actor_id) VALUES($1,$2,$3,$4,$5)',
    [id, companyId, version, record.payload, employeeId],
  );
  await writeAuditEvent(
    tx,
    version === 1 ? 'business-data.create' : 'business-data.update',
    'SUCCESS',
    employeeId,
    companyId,
    'business-data',
    id,
    correlationId,
    { kind: record.kind, version },
  );
}

async function mayCreate(write: Write, organizationId: string) {
  const { tx, context, record } = write;
  const { employeeId, companyId } = context.actor;
  const grant = authorizeQuery(context, capabilityFor(record.kind), writeFields);
  const scope = recordScopeSql(grant.scopes, grant.anchors, context.actor, 'r', 4);
  const allowed = await tx.query(
    `SELECT 1 FROM (SELECT $1::uuid AS tenant_id,$2::uuid AS owner_id,$3::uuid AS owner_organization_id) r WHERE ${scope.sql}`,
    [companyId, employeeId, organizationId, ...scope.values],
  );
  if (!allowed.rows.length) throw new DomainError('forbidden', '数据不在当前岗位的维护范围内');
  return grant;
}

async function insertRecord(write: Write, organizationId: string) {
  const { tx, context, record } = write;
  const { companyId, employeeId } = context.actor;
  const grant = await mayCreate(write, organizationId);
  const { fileHash, sheet, rowKey } = record.source;
  const { kind, payload } = record;
  const hash = canonicalHash(record);
  const created = await tx.query<{ id: string }>(
    "INSERT INTO business_data_records(tenant_id,owner_id,owner_organization_id,kind,currency,file_hash,source_sheet,source_row_key,initial_hash,payload) VALUES($1,$2,$3,$4,'CNY',$5,$6,$7,$8,$9) ON CONFLICT(tenant_id,file_hash,source_sheet,source_row_key,kind) DO NOTHING RETURNING id",
    [companyId, employeeId, organizationId, kind, fileHash, sheet, rowKey, hash, payload],
  );
  const row = created.rows[0];
  if (row) {
    await recordRevision(write, row.id, 1);
    return 1;
  }
  const scope = recordScopeSql(grant.scopes, grant.anchors, context.actor, 'r', 6);
  const prior = await tx.query<{ initial_hash: string }>(
    `SELECT initial_hash FROM business_data_records r WHERE tenant_id=$1 AND file_hash=$2 AND source_sheet=$3 AND source_row_key=$4 AND kind=$5 AND ${scope.sql}`,
    [companyId, fileHash, sheet, rowKey, kind, ...scope.values],
  );
  if (prior.rows[0]?.initial_hash !== hash)
    throw new DomainError('conflict', '来源已存在但内容或权限不一致，请核对批次');
  return 0;
}

export class BusinessDataRepository {
  constructor(private readonly db: Database) {}

  async list(context: AuthorizationContext, kind: RecordKind, cursor: string | null) {
    const grant = authorizeQuery(context, 'business-data:read', readFields);
    const scope = recordScopeSql(grant.scopes, grant.anchors, context.actor, 'r', 4);
    const result = await this.db.query<Row>(
      `SELECT r.id,r.kind,r.currency,r.payload,r.version,r.file_hash,r.source_sheet,r.source_row_key FROM business_data_records r WHERE r.tenant_id=$1 AND r.kind=$2 AND ($3::uuid IS NULL OR r.id>$3::uuid) AND ${scope.sql} ORDER BY r.id LIMIT 101`,
      [context.actor.companyId, kind, cursor, ...scope.values],
    );
    return {
      items: result.rows.slice(0, 100),
      nextCursor: result.rows.length > 100 ? (result.rows[99]?.id ?? null) : null,
    };
  }

  async saveBatch(records: DataRecord[], context: AuthorizationContext, correlationId: string) {
    authorizeBatch(records, context);
    // Take concurrent imports' row locks in stable order.
    const bySource = (record: DataRecord) => JSON.stringify([record.source, record.kind]);
    const ordered = [...records].sort((a, b) => bySource(a).localeCompare(bySource(b)));
    return this.db.transaction(async (tx) => {
      const organizationId = await ownerOrganization(tx, context);
      let inserted = 0;
      for (const record of ordered)
        inserted += await insertRecord({ tx, record, context, correlationId }, organizationId);
      return {
        inserted,
        replayed: records.length - inserted,
        currency: 'CNY',
        receivableStatus: 'PENDING',
      };
    });
  }

  async update(
    id: string,
    expectedVersion: number,
    record: DataRecord,
    context: AuthorizationContext,
    correlationId: string,
  ) {
    const grant = authorizeQuery(context, capabilityFor(record.kind), writeFields);
    const scope = recordScopeSql(grant.scopes, grant.anchors, context.actor, 'r', 9);
    const { fileHash, sheet, rowKey } = record.source;
    const args = [
      context.actor.companyId,
      id,
      expectedVersion,
      record.kind,
      fileHash,
      sheet,
      rowKey,
      record.payload,
    ];
    return this.db.transaction(async (tx) => {
      const updated = await tx.query<{ version: number }>(
        `UPDATE business_data_records r SET payload=$8,version=version+1,updated_at=now() WHERE r.tenant_id=$1 AND r.id=$2 AND r.version=$3 AND r.kind=$4 AND r.file_hash=$5 AND r.source_sheet=$6 AND r.source_row_key=$7 AND ${scope.sql} RETURNING version`,
        [...args, ...scope.values],
      );
      const row = updated.rows[0];
      if (!row) throw new DomainError('conflict', '记录已变化或不可维护，请刷新后重试');
      await recordRevision({ tx, record, context, correlationId }, id, row.version);
      return { id, version: row.version };
    });
  }
}
