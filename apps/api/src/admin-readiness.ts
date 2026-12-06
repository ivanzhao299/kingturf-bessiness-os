import { DomainError, type Actor } from '@kingturf/domain';
import type { SqlClient } from '@kingturf/database';
import type { DataScope, PermissionKey } from '@kingturf/types';

type AdminReadinessRow = Readonly<{
  employee_id: string;
  ready: boolean;
  company_active: boolean;
  employee_active: boolean;
  employee_org_active: boolean;
  membership_active: boolean;
  identity_active: boolean;
  has_password: boolean;
  must_change_password: boolean;
  system_admin: boolean;
  manages_identity: boolean;
  manages_authorization: boolean;
  readiness_dimensions: Record<string, boolean>;
}>;

type Snapshot = ReadonlyMap<string, AdminReadinessRow>;

export async function withAdminReadinessGuard<T>(
  tx: SqlClient,
  companyId: string,
  write: () => Promise<T>,
  actor?: Actor,
  allowApprovedRecoveryWindow = false,
  protectReadiness: boolean | (() => Promise<boolean>) = true,
): Promise<T> {
  await tx.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('admin-readiness:' || $1::text, 0))",
    [companyId],
  );
  if (actor?.sessionId) {
    const idleSeconds = actor.sessionIdleSeconds;
    if (idleSeconds === undefined || !Number.isInteger(idleSeconds) || idleSeconds <= 0)
      throw new DomainError('forbidden', '当前会话缺少有效闲置期限，请重新登录后重试。');
    const live = await tx.query(
      "SELECT e.organization_id FROM sessions s JOIN identities i ON i.id=s.identity_id AND i.active AND i.deleted_at IS NULL LEFT JOIN password_credentials pc ON pc.identity_id=i.id JOIN employees e ON e.id=i.employee_id AND e.active AND e.deleted_at IS NULL JOIN organizations c ON c.id=e.company_id AND c.organization_type='COMPANY' AND c.active AND c.deleted_at IS NULL JOIN organizations o ON o.id=e.organization_id AND o.owner_organization_id=e.company_id AND o.active AND o.deleted_at IS NULL JOIN organization_memberships om ON om.employee_id=e.id AND om.organization_id=e.company_id AND om.active WHERE s.id=$1 AND s.organization_id=$2 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND s.last_seen_at>clock_timestamp()-($4::integer * interval '1 second') AND i.employee_id=$3 AND e.company_id=$2 AND NOT COALESCE(pc.must_change_password,false)",
      [actor.sessionId, companyId, actor.employeeId, idleSeconds],
    );
    if (
      !live.rowCount ||
      (actor.authenticatedOrganizationId &&
        live.rows[0]?.organization_id !== actor.authenticatedOrganizationId)
    )
      throw new DomainError('forbidden', '当前登录状态已变化，请重新登录后重试。');
    if (!actor.authorizationSnapshot)
      throw new DomainError('forbidden', '当前请求缺少有效授权快照，请重新登录后重试。');
    const current = await readActorAuthorization(tx, actor.employeeId, companyId);
    if (!sameAuthorizationSnapshot(actor.authorizationSnapshot, current))
      throw new DomainError('forbidden', '权限已变化，请刷新授权后重试。');
  }
  // Some credential writes are provably monotone for reserved-admin readiness
  // (self-service writes a password and clears MUST_CHANGE), while employee
  // provisioning is conditional: only a target that is already a reserved
  // SYSTEM_ADMIN can lose readiness. Evaluate target-sensitive policies after
  // the tenant lock, before any employee/session row locks.
  const shouldProtectReadiness =
    typeof protectReadiness === 'function' ? await protectReadiness() : protectReadiness;
  const before = shouldProtectReadiness ? await readSnapshot(tx, companyId) : undefined;
  const result = await write();
  if (before && !allowApprovedRecoveryWindow)
    await assertAdminReadinessPreserved(tx, companyId, before);
  return result;
}

async function readActorAuthorization(
  tx: SqlClient,
  employeeId: string,
  companyId: string,
): Promise<NonNullable<Actor['authorizationSnapshot']>> {
  const grants = await tx.query<{
    capability: string;
    field_allowlist: string[] | null;
    data_scopes: string[];
  }>(
    'SELECT p.capability,g.field_allowlist,g.data_scopes::text[] data_scopes FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id AND r.deleted_at IS NULL JOIN role_permission_grants g ON g.role_id=r.id JOIN permissions p ON p.id=g.permission_id WHERE era.employee_id=$1 AND r.organization_id=$2',
    [employeeId, companyId],
  );
  const permissions = new Map<
    PermissionKey,
    { fields: readonly string[] | null; scopes: readonly DataScope[] }
  >();
  for (const grant of grants.rows) {
    const capability = grant.capability as PermissionKey;
    const previous = permissions.get(capability);
    const scopes = [
      ...new Set([...(previous?.scopes ?? []), ...(grant.data_scopes as DataScope[])]),
    ].sort();
    const fields =
      previous?.fields === null || grant.field_allowlist === null
        ? null
        : [...new Set([...(previous?.fields ?? []), ...grant.field_allowlist])].sort();
    permissions.set(capability, { fields, scopes });
  }
  const explicit = await tx.query<{
    capability: string;
    scope: string;
    scope_organization_id: string | null;
  }>(
    "SELECT p.capability,d.scope,d.scope_organization_id FROM data_scope_grants d JOIN employees e ON e.id=d.employee_id AND e.company_id=$2 AND e.active AND e.deleted_at IS NULL JOIN permissions p ON p.id=d.permission_id LEFT JOIN organizations o ON o.id=d.scope_organization_id WHERE d.employee_id=$1 AND ((d.scope IN ('SELF','COMPANY','GROUP') AND d.scope_organization_id IS NULL) OR (d.scope IN ('TEAM','DEPARTMENT','REGION') AND o.owner_organization_id=$2 AND o.organization_type=d.scope::text AND o.active AND o.deleted_at IS NULL)) ORDER BY p.capability,d.scope,d.scope_organization_id",
    [employeeId, companyId],
  );
  const scopeAnchors = new Map<
    PermissionKey,
    { scope: DataScope; organizationId: string | null }[]
  >();
  for (const grant of explicit.rows) {
    const capability = grant.capability as PermissionKey;
    if (!permissions.has(capability)) continue;
    scopeAnchors.set(capability, [
      ...(scopeAnchors.get(capability) ?? []),
      { scope: grant.scope as DataScope, organizationId: grant.scope_organization_id },
    ]);
  }
  return { permissions, scopeAnchors };
}

function sameAuthorizationSnapshot(
  expected: NonNullable<Actor['authorizationSnapshot']>,
  current: NonNullable<Actor['authorizationSnapshot']>,
): boolean {
  const compareAnchors = (
    a: { scope: DataScope; organizationId: string | null },
    b: { scope: DataScope; organizationId: string | null },
  ): number =>
    `${a.scope}:${String(a.organizationId)}`.localeCompare(
      `${b.scope}:${String(b.organizationId)}`,
    );
  const normalize = (snapshot: NonNullable<Actor['authorizationSnapshot']>): string =>
    JSON.stringify({
      permissions: [...snapshot.permissions]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([capability, grant]) => ({
          capability,
          fields: grant.fields === null ? null : [...grant.fields].sort(),
          scopes: [...grant.scopes].sort(),
        })),
      scopeAnchors: [...snapshot.scopeAnchors]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([capability, anchors]) => ({
          capability,
          anchors: [...anchors].sort(compareAnchors).map((anchor) => ({ ...anchor })),
        })),
    });
  return normalize(expected) === normalize(current);
}

/**
 * Serializes writes which can change the last structurally usable SYSTEM_ADMIN.
 * The lock is tenant scoped and must be the first database lock in a transaction
 * that changes authentication or effective IAM authorization.
 */
export async function lockAdminReadiness(tx: SqlClient, companyId: string): Promise<Snapshot> {
  await tx.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('admin-readiness:' || $1::text, 0))",
    [companyId],
  );
  return readSnapshot(tx, companyId);
}

export async function assertAdminReadinessPreserved(
  tx: SqlClient,
  companyId: string,
  before: Snapshot,
): Promise<void> {
  const after = await readSnapshot(tx, companyId);
  const readyBefore = [...before.values()].some((row) => row.ready);
  const readyAfter = [...after.values()].some((row) => row.ready);
  if (readyBefore && !readyAfter)
    throw new DomainError(
      'conflict',
      '至少保留一名可接管的系统管理员；请先完成管理员交接，或使用已批准的应急恢复流程。',
    );

  // An already-impaired tenant may be repaired through normal administration,
  // but no protected write may further impair it. A tenant with no SYSTEM_ADMIN
  // candidate has no readiness state to degrade. Preserve legacy/API-neutral
  // operations while the candidate set remains empty; only controlled
  // initialization may establish the first reserved principal.
  if (!readyBefore) {
    if (before.size === 0) {
      if (after.size === 0) return;
      throw new DomainError(
        'conflict',
        '当前租户没有可恢复的系统管理员主体；请按受控初始化或已批准的应急恢复流程处理。',
      );
    }
    let improved = false;
    for (const [employeeId, current] of before) {
      const next = after.get(employeeId);
      if (!next)
        throw new DomainError(
          'conflict',
          '当前租户尚无可接管的系统管理员；请先完成受控恢复，不要移除现有管理员角色。',
        );
      const worsened =
        (current.company_active && !next.company_active) ||
        (current.employee_active && !next.employee_active) ||
        (current.employee_org_active && !next.employee_org_active) ||
        (current.membership_active && !next.membership_active) ||
        (current.identity_active && !next.identity_active) ||
        (current.has_password && !next.has_password) ||
        (!current.must_change_password && next.must_change_password) ||
        Object.entries(current.readiness_dimensions).some(
          ([dimension, value]) => value && !next.readiness_dimensions[dimension],
        );
      if (worsened)
        throw new DomainError(
          'conflict',
          '当前租户尚无可接管的系统管理员；请先完成受控恢复，不要进一步削弱现有管理员。',
        );
      improved ||=
        (!current.company_active && next.company_active) ||
        (!current.employee_active && next.employee_active) ||
        (!current.employee_org_active && next.employee_org_active) ||
        (!current.membership_active && next.membership_active) ||
        (!current.identity_active && next.identity_active) ||
        (!current.has_password && next.has_password) ||
        (current.must_change_password && !next.must_change_password) ||
        Object.entries(current.readiness_dimensions).some(
          ([dimension, value]) => !value && next.readiness_dimensions[dimension],
        );
    }
    if (!readyAfter && !improved)
      throw new DomainError(
        'conflict',
        '当前租户尚无可接管的系统管理员；受保护操作须先修复管理员就绪条件。',
      );
  }
}

async function readSnapshot(tx: SqlClient, companyId: string): Promise<Snapshot> {
  const result = await tx.query<AdminReadinessRow>(
    `WITH capability_scopes AS (
   SELECT era.employee_id,p.capability,
          bool_or(g.data_scopes && ARRAY['COMPANY'::data_scope,'GROUP'::data_scope]) AS broad_scope,
          bool_or(g.field_allowlist IS NULL) AS unrestricted_fields,
          array_agg(DISTINCT fields.field_name) FILTER (WHERE fields.field_name IS NOT NULL) AS allowed_fields
   FROM employee_role_assignments era
   JOIN employees e ON e.id=era.employee_id AND e.company_id=$1 AND e.deleted_at IS NULL
   JOIN roles r ON r.id=era.role_id AND r.organization_id=$1 AND r.deleted_at IS NULL
   JOIN role_permission_grants g ON g.role_id=r.id
   JOIN permissions p ON p.id=g.permission_id
   LEFT JOIN LATERAL unnest(g.field_allowlist) AS fields(field_name) ON true
   GROUP BY era.employee_id,p.capability
 ), candidates AS (
   SELECT e.id employee_id,
          (c.active AND c.deleted_at IS NULL AND c.organization_type='COMPANY') company_active,
          e.active employee_active,
          COALESCE(o.active AND o.deleted_at IS NULL AND o.owner_organization_id=e.company_id,false) employee_org_active,
          EXISTS(SELECT 1 FROM organization_memberships om WHERE om.employee_id=e.id AND om.organization_id=e.company_id AND om.active) membership_active,
          COALESCE(i.active AND i.deleted_at IS NULL,false) identity_active,
          (pc.password_hash IS NOT NULL) has_password,
          COALESCE(pc.must_change_password,true) must_change_password,
          EXISTS(SELECT 1 FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id AND r.organization_id=e.company_id AND r.code='SYSTEM_ADMIN' AND r.deleted_at IS NULL WHERE era.employee_id=e.id) system_admin,
          EXISTS(SELECT 1 FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='identity:read') THEN 'identity:read' ELSE 'authorization:read' END) identity_read_present,
          COALESCE((SELECT cs.broad_scope FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='identity:read') THEN 'identity:read' ELSE 'authorization:read' END),false) identity_read_scope,
          COALESCE((SELECT cs.unrestricted_fields OR cs.allowed_fields @> ARRAY['employeeNumber','displayName','identityId','loginName','identityActive'] FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='identity:read') THEN 'identity:read' ELSE 'authorization:read' END),false) identity_read_fields,
          EXISTS(SELECT 1 FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='identity:manage') THEN 'identity:manage' ELSE 'authorization:manage' END) identity_manage_present,
          COALESCE((SELECT cs.broad_scope FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='identity:manage') THEN 'identity:manage' ELSE 'authorization:manage' END),false) identity_manage_scope,
          COALESCE((SELECT cs.unrestricted_fields OR cs.allowed_fields @> ARRAY['active','revokeSessions'] FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='identity:manage') THEN 'identity:manage' ELSE 'authorization:manage' END),false) identity_manage_fields,
          (COALESCE((SELECT cs.broad_scope AND (cs.unrestricted_fields OR cs.allowed_fields @> ARRAY['employeeNumber','displayName','identityId','loginName','identityActive']) FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='identity:read') THEN 'identity:read' ELSE 'authorization:read' END),false)) identity_read,
          (COALESCE((SELECT cs.broad_scope AND (cs.unrestricted_fields OR cs.allowed_fields @> ARRAY['active','revokeSessions']) FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='identity:manage') THEN 'identity:manage' ELSE 'authorization:manage' END),false)) identity_manage,
          EXISTS(SELECT 1 FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='role:read') THEN 'role:read' ELSE 'authorization:read' END) role_read_present,
          COALESCE((SELECT cs.broad_scope FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='role:read') THEN 'role:read' ELSE 'authorization:read' END),false) role_read,
          EXISTS(SELECT 1 FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='role:manage') THEN 'role:manage' ELSE 'authorization:manage' END) role_manage_present,
          COALESCE((SELECT cs.broad_scope FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='role:manage') THEN 'role:manage' ELSE 'authorization:manage' END),false) role_manage,
          EXISTS(SELECT 1 FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='role-assignment:read') THEN 'role-assignment:read' ELSE 'authorization:read' END) assignment_read_present,
          COALESCE((SELECT cs.broad_scope FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='role-assignment:read') THEN 'role-assignment:read' ELSE 'authorization:read' END),false) assignment_read,
          EXISTS(SELECT 1 FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='role-assignment:manage') THEN 'role-assignment:manage' ELSE 'authorization:manage' END) assignment_manage_present,
          COALESCE((SELECT cs.broad_scope FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='role-assignment:manage') THEN 'role-assignment:manage' ELSE 'authorization:manage' END),false) assignment_manage,
          EXISTS(SELECT 1 FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='data-scope:read') THEN 'data-scope:read' ELSE 'authorization:read' END) scope_read_present,
          COALESCE((SELECT cs.broad_scope FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='data-scope:read') THEN 'data-scope:read' ELSE 'authorization:read' END),false) scope_read,
          EXISTS(SELECT 1 FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='data-scope:manage') THEN 'data-scope:manage' ELSE 'authorization:manage' END) scope_manage_present,
          COALESCE((SELECT cs.broad_scope FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='data-scope:manage') THEN 'data-scope:manage' ELSE 'authorization:manage' END),false) scope_manage,
          EXISTS(SELECT 1 FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='permission:read') THEN 'permission:read' ELSE 'authorization:read' END) permission_read_present,
          COALESCE((SELECT cs.broad_scope FROM capability_scopes cs WHERE cs.employee_id=e.id AND cs.capability=CASE WHEN EXISTS(SELECT 1 FROM capability_scopes pref WHERE pref.employee_id=e.id AND pref.capability='permission:read') THEN 'permission:read' ELSE 'authorization:read' END),false) permission_read
   FROM employees e
   JOIN organizations c ON c.id=e.company_id
   LEFT JOIN organizations o ON o.id=e.organization_id
   LEFT JOIN identities i ON i.employee_id=e.id AND i.deleted_at IS NULL
   LEFT JOIN password_credentials pc ON pc.identity_id=i.id
   WHERE e.company_id=$1 AND e.deleted_at IS NULL
 )
 SELECT employee_id,company_active,employee_active,employee_org_active,membership_active,
        identity_active,has_password,must_change_password,system_admin,
        (identity_read AND identity_manage) AS manages_identity,
        (role_read AND role_manage AND assignment_read AND assignment_manage AND scope_read AND scope_manage AND permission_read) AS manages_authorization,
        jsonb_build_object(
          'identity.read.present',identity_read_present,
          'identity.read.scope',identity_read_scope,
          'identity.read.fields',identity_read_fields,
          'identity.manage.present',identity_manage_present,
          'identity.manage.scope',identity_manage_scope,
          'identity.manage.fields',identity_manage_fields,
          'role.read.present',role_read_present,
          'role.read.scope',role_read,
          'role.manage.present',role_manage_present,
          'role.manage.scope',role_manage,
          'role-assignment.read.present',assignment_read_present,
          'role-assignment.read.scope',assignment_read,
          'role-assignment.manage.present',assignment_manage_present,
          'role-assignment.manage.scope',assignment_manage,
          'data-scope.read.present',scope_read_present,
          'data-scope.read.scope',scope_read,
          'data-scope.manage.present',scope_manage_present,
          'data-scope.manage.scope',scope_manage,
          'permission.read.present',permission_read_present,
          'permission.read.scope',permission_read
        ) AS readiness_dimensions,
        (company_active AND employee_active AND employee_org_active AND membership_active AND identity_active AND has_password AND NOT must_change_password AND system_admin
         AND identity_read AND identity_manage AND role_read AND role_manage AND assignment_read AND assignment_manage AND scope_read AND scope_manage AND permission_read) AS ready
 FROM candidates WHERE system_admin`,
    [companyId],
  );
  return new Map(result.rows.map((row) => [row.employee_id, row]));
}
