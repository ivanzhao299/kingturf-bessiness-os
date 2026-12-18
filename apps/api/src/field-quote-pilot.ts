import type { SqlClient } from '@kingturf/database';
import { DomainError, type Actor } from '@kingturf/domain';
import { FIELD_QUOTE_PILOT_EMPLOYEES } from '@kingturf/types';

export function pilotEmployeeIds(value: string): string[] {
  if (value.trim() === '') return [];
  const entries = value.split(',').map((entry) => entry.trim().toLowerCase());
  if (entries.some((entry) => !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(entry)))
    throw new DomainError('invalid_request', '场地报价试点须使用英文逗号分隔的员工系统 ID');
  if (new Set(entries).size !== entries.length)
    throw new DomainError('invalid_request', '场地报价试点名单包含重复员工');
  return entries;
}

export async function canUseFieldQuotePilot(db: SqlClient, actor: Actor): Promise<boolean> {
  const { rows } = await db.query<{ value: unknown }>(
    `SELECT v.value FROM tenant_settings s
      JOIN tenant_setting_versions v ON v.id=s.current_version_id AND v.tenant_id=s.tenant_id
        AND v.key=s.key AND v.status='PUBLISHED'
      WHERE s.tenant_id=$1 AND s.key=$2`,
    [actor.companyId, FIELD_QUOTE_PILOT_EMPLOYEES],
  );
  const value = rows[0]?.value;
  if (typeof value !== 'string') return false;
  return value.split(',').some((entry) => entry.trim().toLowerCase() === actor.employeeId);
}

export async function requireFieldQuotePilot(db: SqlClient, actor: Actor): Promise<void> {
  if (!(await canUseFieldQuotePilot(db, actor)))
    throw new DomainError('forbidden', '当前账号未获场地报价试点权限');
}

export function requireQuoteBeyondIssue(fieldProject: boolean | undefined): void {
  if (fieldProject) throw new DomainError('conflict', '场地试点报价仅开放至签发');
}

export async function requireSnapshotBeyondIssue(
  tx: SqlClient,
  tenantId: string,
  revisionId: string,
  snapshotId: string,
): Promise<void> {
  const { rows } = await tx.query<{ field_project: boolean }>(
    `SELECT (s.snapshot ? 'fieldProject' OR
        d.canonical_input->'context'->'fieldProject'->'scope' IS NOT NULL) AS field_project
      FROM quote_issued_snapshots s
      JOIN quote_revisions r ON r.id=s.quote_revision_id AND r.tenant_id=s.tenant_id
      JOIN cost_sheet_decisions d ON d.id=r.cost_decision_id AND d.tenant_id=r.tenant_id
      WHERE s.id=$1 AND s.quote_revision_id=$2 AND s.tenant_id=$3`,
    [snapshotId, revisionId, tenantId],
  );
  requireQuoteBeyondIssue(rows[0]?.field_project);
}

export async function requireContractBeyondIssue(
  tx: SqlClient,
  tenantId: string,
  contractRevisionId: string,
): Promise<void> {
  const { rows } = await tx.query<{ quote_revision_id: string; quote_snapshot_id: string }>(
    'SELECT quote_revision_id, quote_snapshot_id FROM contract_revisions WHERE tenant_id=$1 AND id=$2',
    [tenantId, contractRevisionId],
  );
  const contract = rows[0];
  if (contract)
    await requireSnapshotBeyondIssue(
      tx,
      tenantId,
      contract.quote_revision_id,
      contract.quote_snapshot_id,
    );
}

export async function requireDocumentBeyondIssue(
  tx: SqlClient,
  documentId: string,
  actor: Actor,
  companyWide: boolean,
): Promise<void> {
  const { rows } = await tx.query<{ field_project: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM LATERAL (
         SELECT r.id FROM quote_revisions r
          WHERE r.tenant_id=b.tenant_id AND (r.id=b.subject_id OR r.quote_id=b.subject_id)
         UNION SELECT s.quote_revision_id FROM quote_issued_snapshots s
          WHERE s.tenant_id=b.tenant_id AND s.id=b.subject_id
         UNION SELECT c.quote_revision_id FROM contract_revisions c
          WHERE c.tenant_id=b.tenant_id AND (c.id=b.subject_id OR c.contract_id=b.subject_id)
         UNION SELECT c.quote_revision_id FROM credit_decisions c
          WHERE c.tenant_id=b.tenant_id AND c.id=b.subject_id
         UNION SELECT o.quote_revision_id FROM sales_orders o
          WHERE o.tenant_id=b.tenant_id AND (o.id=b.subject_id OR o.id=b.sales_order_id)
       ) AS pins
       JOIN quote_revisions r ON r.id=pins.id AND r.tenant_id=b.tenant_id
       JOIN cost_sheet_decisions d ON d.id=r.cost_decision_id AND d.tenant_id=r.tenant_id
       LEFT JOIN quote_issued_snapshots s ON s.quote_revision_id=r.id AND s.tenant_id=r.tenant_id
       WHERE s.snapshot ? 'fieldProject' OR d.canonical_input->'context'->'fieldProject'->'scope' IS NOT NULL
     ) AS field_project
     FROM business_documents b
     WHERE b.id=$1 AND b.tenant_id=$2 AND ($3::boolean OR b.created_by=$4)`,
    [documentId, actor.companyId, companyWide, actor.employeeId],
  );
  requireQuoteBeyondIssue(rows[0]?.field_project);
}
