import {
  DomainError,
  type Actor,
  type RoleGrantItem,
  type RoleGrantSettings,
} from '@kingturf/domain';
import type { Database, SqlClient } from '@kingturf/database';
import { withAdminReadinessGuard } from './admin-readiness.ts';
import { writeTransactionalAudit } from './audit-outbox.ts';

function writeWithAdminProtection(
  db: Pick<Database, 'transaction'>,
  actor: Actor,
  write: (tx: SqlClient) => Promise<void>,
) {
  return db.transaction((tx) =>
    withAdminReadinessGuard(tx, actor.companyId, () => write(tx), actor),
  );
}

export async function addRoleGrants(
  db: Pick<Database, 'transaction'>,
  roleId: string,
  items: readonly RoleGrantItem[],
  actor: Actor,
  correlationId: string,
) {
  await writeWithAdminProtection(db, actor, async (tx) => {
    const role = await tx.query(
      'SELECT id FROM roles WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL FOR NO KEY UPDATE',
      [roleId, actor.companyId],
    );
    if (!role.rowCount) throw new DomainError('not_found', '未找到当前公司的角色');
    const ordered = [...items].sort((a, b) => a.permissionId.localeCompare(b.permissionId));
    for (const item of ordered) {
      const result = await tx.query(
        'INSERT INTO role_permission_grants(role_id,permission_id,data_scopes,field_allowlist,created_by,updated_by) SELECT $1,p.id,$3::data_scope[],$4,$5,$5 FROM permissions p WHERE p.id=$2 ON CONFLICT(role_id,permission_id) DO NOTHING',
        [roleId, item.permissionId, item.scopes, item.fields, actor.employeeId],
      );
      if (result.rowCount !== 1)
        throw new DomainError('conflict', '能力已获授权或目录已变更，整批未保存，请重新读取');
      await writeTransactionalAudit(
        tx,
        'authorization.grant',
        actor,
        'role',
        roleId,
        correlationId,
        item,
      );
    }
  });
}

export async function editRoleGrant(
  db: Pick<Database, 'transaction'>,
  roleId: string,
  item: RoleGrantItem,
  expected: RoleGrantSettings,
  actor: Actor,
  correlationId: string,
) {
  await writeWithAdminProtection(db, actor, async (tx) => {
    const result = await tx.query(
      `UPDATE role_permission_grants g SET data_scopes=$7::data_scope[],field_allowlist=$8,updated_by=$5
       FROM roles r WHERE r.id=g.role_id AND r.organization_id=$6 AND r.deleted_at IS NULL
       AND g.role_id=$1 AND g.permission_id=$2 AND g.data_scopes @> $3::data_scope[] AND g.data_scopes <@ $3::data_scope[]
       AND ((g.field_allowlist IS NULL AND $4::text[] IS NULL) OR (g.field_allowlist @> $4::text[] AND g.field_allowlist <@ $4::text[]))`,
      [
        roleId,
        item.permissionId,
        expected.scopes,
        expected.fields,
        actor.employeeId,
        actor.companyId,
        item.scopes,
        item.fields,
      ],
    );
    if (result.rowCount !== 1) throw new DomainError('conflict', '授权已变化，请重新读取后再编辑');
    await writeTransactionalAudit(tx, 'authorization.grant', actor, 'role', roleId, correlationId, {
      ...item,
      previous: expected,
    });
  });
}

export async function revokeReviewedGrant(
  db: Pick<Database, 'transaction'>,
  roleId: string,
  permissionId: string,
  expected: RoleGrantSettings,
  actor: Actor,
  correlationId: string,
) {
  await writeWithAdminProtection(db, actor, async (tx) => {
    const result = await tx.query(
      `DELETE FROM role_permission_grants g USING roles r
      WHERE r.id=g.role_id AND r.organization_id=$5 AND r.deleted_at IS NULL
      AND g.role_id=$1 AND g.permission_id=$2 AND g.data_scopes @> $3::data_scope[] AND g.data_scopes <@ $3::data_scope[]
       AND ((g.field_allowlist IS NULL AND $4::text[] IS NULL) OR (g.field_allowlist @> $4::text[] AND g.field_allowlist <@ $4::text[]))`,
      [roleId, permissionId, expected.scopes, expected.fields, actor.companyId],
    );
    if (result.rowCount !== 1) throw new DomainError('conflict', '授权已变化，请重新核对后再撤销');
    await writeTransactionalAudit(
      tx,
      'authorization.revoke',
      actor,
      'role',
      roleId,
      correlationId,
      { permissionId, previous: expected },
    );
  });
}
