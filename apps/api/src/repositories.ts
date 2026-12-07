import { addRoleGrants, editRoleGrant, revokeReviewedGrant } from './role-grant-writes.ts';
import type { RoleGrantItem, RoleGrantSettings } from '@kingturf/domain';
import { peopleConditions, peopleOrder } from './people-filter.ts';
import type { PeopleFilter } from '@kingturf/domain';
import type {
  AuditEvent,
  AuditSink,
  AuthorizationContext,
  AuthorizationRepository,
  EmployeeRepository,
  Actor,
  OrganizationRepository,
  PermissionRecord,
  RoleRecord,
  ScopeAnchor,
} from '@kingturf/domain';
import {
  compositeCursor,
  pageEnvelope,
  parseCompositeCursor,
  type Page,
  type PageFilter,
} from './pagination.ts';
import { DomainError, normalizeEmail, RESERVED_ROLE_CODES } from '@kingturf/domain';
import type { Database, SqlClient } from '@kingturf/database';
import type {
  DataScope,
  EmployeeDto,
  EmployeeSelfProfileDto,
  OrganizationDto,
  PermissionKey,
  JsonObject,
} from '@kingturf/types';
import type { CredentialStore } from './security.ts';
import { employeeScopedPredicate } from './scope-sql.ts';
import { writeAuthorizationAudit, writeTransactionalAudit } from './audit-outbox.ts';
import { withAdminReadinessGuard } from './admin-readiness.ts';

type OrganizationRow = {
  id: string;
  owner_organization_id: string;
  parent_id: string | null;
  code: string;
  name: string;
  locale: string;
  currency: string;
  active: boolean;
  version: number;
};
type EmployeeRow = {
  id: string;
  company_id: string;
  organization_id: string;
  employee_number: string;
  display_name: string;
  normalized_email: string;
  active: boolean;
  version: number;
};
type EmployeeSelfProfileRow = {
  display_name: string;
  employee_number: string;
  organization_name: string;
  work_email: string;
  preferred_name: string | null;
  version: number;
};
type TransactionalDatabase = SqlClient & Pick<Database, 'transaction'>;
async function hasAssignedSystemAdmin(
  client: SqlClient,
  actor: Pick<Actor, 'employeeId' | 'companyId'>,
): Promise<boolean> {
  const result = await client.query<{ present: boolean }>(
    "SELECT EXISTS(SELECT 1 FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id AND r.deleted_at IS NULL WHERE era.employee_id=$1 AND r.organization_id=$2 AND r.code='SYSTEM_ADMIN') AS present",
    [actor.employeeId, actor.companyId],
  );
  return result.rows[0]?.present === true;
}
const organization = (row: OrganizationRow): OrganizationDto => ({
  id: row.id,
  ownerOrganizationId: row.owner_organization_id,
  parentId: row.parent_id,
  code: row.code,
  name: row.name,
  locale: row.locale,
  currency: row.currency,
  active: row.active,
  version: row.version,
});
const employee = (row: EmployeeRow): EmployeeDto => ({
  id: row.id,
  companyId: row.company_id,
  organizationId: row.organization_id,
  employeeNumber: row.employee_number,
  displayName: row.display_name,
  email: row.normalized_email,
  active: row.active,
  version: row.version,
});
const employeeSelfProfile = (row: EmployeeSelfProfileRow): EmployeeSelfProfileDto => ({
  displayName: row.display_name,
  employeeNumber: row.employee_number,
  organizationName: row.organization_name,
  workEmail: row.work_email,
  preferredName: row.preferred_name,
  version: row.version,
});

async function findEmployeeSelfProfile(
  client: SqlClient,
  actor: Actor,
): Promise<EmployeeSelfProfileDto | null> {
  const result = await client.query<EmployeeSelfProfileRow>(
    "SELECT e.display_name,e.employee_number,o.name organization_name,e.normalized_email work_email,to_jsonb(e)->>'preferred_name' preferred_name,e.version FROM employees e JOIN organizations c ON c.id=e.company_id AND c.organization_type='COMPANY' AND c.active AND c.deleted_at IS NULL JOIN organizations o ON o.id=e.organization_id AND o.owner_organization_id=e.company_id AND o.active AND o.deleted_at IS NULL JOIN organization_memberships om ON om.employee_id=e.id AND om.organization_id=e.company_id AND om.active WHERE e.id=$1 AND e.company_id=$2 AND e.active AND e.deleted_at IS NULL",
    [actor.employeeId, actor.companyId],
  );
  return result.rows[0] ? employeeSelfProfile(result.rows[0]) : null;
}

export class PostgresOrganizationRepository implements OrganizationRepository {
  public constructor(private readonly db: TransactionalDatabase) {}
  public async create(
    input: Omit<OrganizationDto, 'id' | 'version'>,
    actor: Readonly<{ employeeId: string; companyId: string }>,
    correlationId: string,
  ): Promise<OrganizationDto> {
    if (input.ownerOrganizationId !== actor.companyId)
      throw new DomainError('forbidden', 'Organization ownership must match the actor company');
    return this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        actor.companyId,
        async () => {
          const result = await tx.query<OrganizationRow>(
            'INSERT INTO organizations(owner_organization_id,parent_id,code,name,organization_type,locale,currency,active,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) RETURNING *',
            [
              input.ownerOrganizationId,
              input.parentId,
              input.code,
              input.name,
              input.parentId ? 'DEPARTMENT' : 'COMPANY',
              input.locale,
              input.currency,
              input.active,
              actor.employeeId,
            ],
          );
          const created = result.rows[0];
          if (!created)
            throw new DomainError('invalid_request', 'Organization could not be created');
          await auditTx(
            tx,
            'organization.create',
            actor,
            'organization',
            created.id,
            correlationId,
            { parentId: created.parent_id },
          );
          return organization(created);
        },
        actor,
        false,
        false,
      ),
    );
  }
  public async findById(id: string, companyId: string): Promise<OrganizationDto | null> {
    const result = await this.db.query<OrganizationRow>(
      'SELECT * FROM organizations WHERE id=$1 AND owner_organization_id=$2 AND deleted_at IS NULL',
      [id, companyId],
    );
    return result.rows[0] ? organization(result.rows[0]) : null;
  }
  public async list(
    companyId: string,
    filter: PageFilter = { limit: 50 },
  ): Promise<Page<OrganizationDto>> {
    const values: unknown[] = [companyId];
    let keyset = '';
    if (filter.cursor) {
      values.push(filter.cursor);
      keyset = ` AND (o.created_at,o.id)<(SELECT x.created_at,x.id FROM organizations x WHERE x.owner_organization_id=$1 AND x.id=$2::uuid)`;
    }
    values.push(filter.limit + 1);
    const rows = (
      await this.db.query<OrganizationRow>(
        `SELECT o.* FROM organizations o WHERE o.owner_organization_id=$1 AND o.deleted_at IS NULL${keyset} ORDER BY o.created_at DESC,o.id DESC LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    return pageEnvelope(rows.map(organization), filter, (row) => row.id);
  }
  public async update(
    id: string,
    companyId: string,
    patch: Partial<Pick<OrganizationDto, 'name' | 'parentId' | 'active' | 'locale' | 'currency'>>,
    version: number,
    actor: Readonly<{ employeeId: string; companyId: string }>,
    correlationId: string,
  ): Promise<OrganizationDto> {
    if (companyId !== actor.companyId) throw new DomainError('forbidden', 'Company mismatch');
    const readinessRequested = Object.hasOwn(patch, 'active') || Object.hasOwn(patch, 'parentId');
    let previousOrganizationState: { active: boolean; parent_id: string | null } | undefined;
    return this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        companyId,
        async () => {
          const result = await tx.query<OrganizationRow>(
            'UPDATE organizations SET name=COALESCE($3,name),parent_id=CASE WHEN $10 THEN $4 ELSE parent_id END,active=COALESCE($5,active),locale=COALESCE($6,locale),currency=COALESCE($7,currency),version=version+1,updated_at=now(),updated_by=$8 WHERE id=$1 AND owner_organization_id=$2 AND version=$9 AND deleted_at IS NULL RETURNING *',
            [
              id,
              companyId,
              patch.name ?? null,
              patch.parentId ?? null,
              patch.active ?? null,
              patch.locale ?? null,
              patch.currency ?? null,
              actor.employeeId,
              version,
              Object.hasOwn(patch, 'parentId'),
            ],
          );
          const updated = result.rows[0];
          if (!updated)
            throw new DomainError(
              'conflict',
              'Organization version is stale or record is unavailable',
            );
          let sessionsRevoked = 0;
          const readinessChanged =
            previousOrganizationState !== undefined &&
            (updated.active !== previousOrganizationState.active ||
              updated.parent_id !== previousOrganizationState.parent_id);
          if (readinessChanged) {
            const revoked = await tx.query(
              'UPDATE sessions s SET revoked_at=coalesce(s.revoked_at,clock_timestamp()) FROM identities i JOIN employees e ON e.id=i.employee_id WHERE s.identity_id=i.id AND e.company_id=$1 AND e.deleted_at IS NULL AND (e.organization_id=$2 OR $2=$1 OR EXISTS(SELECT 1 FROM organization_scope_relationships rel WHERE rel.ancestor_id=$2 AND rel.descendant_id=e.organization_id)) AND s.revoked_at IS NULL RETURNING s.id',
              [companyId, id],
            );
            sessionsRevoked = revoked.rowCount ?? revoked.rows.length;
          }
          await auditTx(tx, 'organization.update', actor, 'organization', id, correlationId, {
            fields: Object.keys(patch).sort(),
            sessionsRevoked,
          });
          return organization(updated);
        },
        actor,
        false,
        async () => {
          if (!readinessRequested) return false;
          const previous = await tx.query<{
            active: boolean;
            parent_id: string | null;
          }>(
            'SELECT active,parent_id FROM organizations WHERE id=$1 AND owner_organization_id=$2 AND version=$3 AND deleted_at IS NULL FOR UPDATE',
            [id, companyId, version],
          );
          previousOrganizationState = previous.rows[0];
          if (!previousOrganizationState) return false;
          const nextActive = patch.active ?? previousOrganizationState.active;
          const nextParentId = Object.hasOwn(patch, 'parentId')
            ? (patch.parentId ?? null)
            : previousOrganizationState.parent_id;
          return (
            nextActive !== previousOrganizationState.active ||
            nextParentId !== previousOrganizationState.parent_id
          );
        },
      ),
    );
  }
}
export class PostgresEmployeeRepository implements EmployeeRepository {
  public constructor(private readonly db: TransactionalDatabase) {}
  public async create(
    input: Omit<EmployeeDto, 'id' | 'version'>,
    actor: Readonly<{ employeeId: string; companyId: string }>,
    correlationId: string,
  ): Promise<EmployeeDto> {
    if (input.companyId !== actor.companyId) throw new DomainError('forbidden', 'Company mismatch');
    return this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        actor.companyId,
        async () => {
          const result = await tx.query<EmployeeRow>(
            'INSERT INTO employees(company_id,organization_id,employee_number,display_name,normalized_email,active,created_by,updated_by) SELECT $1,$2,$3,$4,$5,$6,$7,$7 WHERE EXISTS(SELECT 1 FROM organizations WHERE id=$2 AND owner_organization_id=$1 AND active AND deleted_at IS NULL) RETURNING *',
            [
              input.companyId,
              input.organizationId,
              input.employeeNumber,
              input.displayName,
              normalizeEmail(input.email),
              input.active,
              actor.employeeId,
            ],
          );
          const created = result.rows[0];
          if (!created)
            throw new DomainError(
              'invalid_request',
              'Organization is not an active member of the company',
            );
          await auditTx(tx, 'employee.create', actor, 'employee', created.id, correlationId, {
            organizationId: created.organization_id,
          });
          return employee(created);
        },
        actor,
        false,
        false,
      ),
    );
  }
  #scoped(
    scopes: readonly DataScope[],
    actorId: string,
    companyId: string,
    anchors: readonly ScopeAnchor[] = [],
    startParameter = 3,
  ): { predicate: string; values: readonly unknown[] } {
    // 谓词实现已收敛至 scope-sql.ts（批次 1a，TD-DUP-001）；SQL 与迁移前逐字一致。
    return employeeScopedPredicate(scopes, actorId, companyId, anchors, startParameter);
  }
  public async findById(
    id: string,
    companyId: string,
    scopes: readonly DataScope[],
    actorId: string,
    anchors: readonly ScopeAnchor[] = [],
  ): Promise<EmployeeDto | null> {
    const scoped = this.#scoped(scopes, actorId, companyId, anchors);
    const result = await this.db.query<EmployeeRow>(
      `SELECT e.* FROM employees e WHERE e.id=$1 AND e.company_id=$2 AND e.deleted_at IS NULL AND ${scoped.predicate}`,
      [id, companyId, ...scoped.values],
    );
    return result.rows[0] ? employee(result.rows[0]) : null;
  }
  public getOwnProfile(actor: Actor): Promise<EmployeeSelfProfileDto | null> {
    return findEmployeeSelfProfile(this.db, actor);
  }
  public async updateOwnPreferredName(
    actor: Actor,
    preferredName: string | null,
    expectedVersion: number,
    correlationId: string,
  ): Promise<EmployeeSelfProfileDto> {
    return this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        actor.companyId,
        async () => {
          const current = await tx.query<{ version: number; preferred_name: string | null }>(
            "SELECT e.version,e.preferred_name FROM employees e JOIN organizations c ON c.id=e.company_id AND c.organization_type='COMPANY' AND c.active AND c.deleted_at IS NULL JOIN organizations o ON o.id=e.organization_id AND o.owner_organization_id=e.company_id AND o.active AND o.deleted_at IS NULL JOIN organization_memberships om ON om.employee_id=e.id AND om.organization_id=e.company_id AND om.active WHERE e.id=$1 AND e.company_id=$2 AND e.active AND e.deleted_at IS NULL FOR UPDATE OF e",
            [actor.employeeId, actor.companyId],
          );
          const row = current.rows[0];
          if (!row) throw new DomainError('not_found', 'Active employee profile not found');
          if (row.version !== expectedVersion)
            throw new DomainError('conflict', 'Employee profile changed. Refresh before saving');
          if (row.preferred_name === preferredName) {
            const profile = await findEmployeeSelfProfile(tx, actor);
            if (!profile) throw new DomainError('not_found', 'Active employee profile not found');
            return profile;
          }

          const updated = await tx.query<{ version: number }>(
            'UPDATE employees SET preferred_name=$3,version=version+1,updated_at=clock_timestamp(),updated_by=$4 WHERE id=$1 AND company_id=$2 AND version=$5 RETURNING version',
            [actor.employeeId, actor.companyId, preferredName, actor.employeeId, expectedVersion],
          );
          if (!updated.rows[0])
            throw new DomainError('conflict', 'Employee profile changed. Refresh before saving');
          await auditTx(
            tx,
            'employee.profile_update',
            actor,
            'employee',
            actor.employeeId,
            correlationId,
            {
              fields: ['preferredName'],
            },
          );
          const profile = await findEmployeeSelfProfile(tx, actor);
          if (!profile) throw new DomainError('not_found', 'Active employee profile not found');
          return profile;
        },
        actor,
        false,
        false,
      ),
    );
  }
  public async list(
    companyId: string,
    scopes: readonly DataScope[],
    actorId: string,
    anchors: readonly ScopeAnchor[] = [],
    filter: PeopleFilter = { limit: 50 },
    organizationId?: string,
  ): Promise<Page<EmployeeDto>> {
    if (filter.cursor && !(await this.findById(filter.cursor, companyId, scopes, actorId, anchors)))
      throw new DomainError(
        'invalid_request',
        'Directory cursor is unavailable. Restart the query',
      );
    // B2：消除 $n 重排 hack——谓词直接以 startParameter=2 生成。
    const scoped = this.#scoped(scopes, actorId, companyId, anchors, 2);
    const values: unknown[] = [companyId, ...scoped.values];
    // UI-M2：选中组织过滤（加性，参数化，DataScope 谓词原样叠加）。
    const peopleFilterSql = peopleConditions(values, filter, false);
    const orgFilter = organizationId
      ? (values.push(organizationId), ` AND e.organization_id=$${String(values.length)}::uuid`)
      : '';
    const { order: peopleSortSql, keyset } = peopleOrder(filter, values);
    values.push(filter.limit + 1);
    const rows = (
      await this.db.query<EmployeeRow>(
        `SELECT e.* FROM employees e WHERE e.company_id=$1 AND e.deleted_at IS NULL AND ${scoped.predicate}${peopleFilterSql}${orgFilter}${keyset} ORDER BY ${peopleSortSql} LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    return pageEnvelope(rows.map(employee), filter, (row) => row.id);
  }
  public async update(
    id: string,
    companyId: string,
    patch: Partial<Pick<EmployeeDto, 'displayName' | 'email' | 'organizationId' | 'active'>>,
    version: number,
    actor: Readonly<{ employeeId: string; companyId: string }>,
    scopes: readonly DataScope[],
    anchors: readonly ScopeAnchor[] = [],
    correlationId: string,
  ): Promise<EmployeeDto> {
    const scoped = this.#scoped(scopes, actor.employeeId, companyId, anchors, 9);
    const readinessRequested =
      Object.hasOwn(patch, 'active') || Object.hasOwn(patch, 'organizationId');
    let previousEmployeeState: { active: boolean; organization_id: string } | undefined;
    return this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        companyId,
        async () => {
          const result = await tx.query<EmployeeRow>(
            `UPDATE employees e SET display_name=COALESCE($3,e.display_name),normalized_email=COALESCE($4,e.normalized_email),organization_id=COALESCE($5,e.organization_id),active=COALESCE($6,e.active),version=e.version+1,updated_at=now(),updated_by=$7 WHERE e.id=$1 AND e.company_id=$2 AND e.version=$8 AND e.deleted_at IS NULL AND ${scoped.predicate} AND ($5::uuid IS NULL OR EXISTS(SELECT 1 FROM organizations o WHERE o.id=$5 AND o.owner_organization_id=$2 AND o.active AND o.deleted_at IS NULL)) RETURNING e.*`,
            [
              id,
              companyId,
              patch.displayName ?? null,
              patch.email ? normalizeEmail(patch.email) : null,
              patch.organizationId ?? null,
              patch.active ?? null,
              actor.employeeId,
              version,
              ...scoped.values,
            ],
          );
          const updated = result.rows[0];
          if (!updated)
            throw new DomainError(
              'conflict',
              'Employee version is stale, outside the granted data scope, or record is unavailable',
            );
          let sessionsRevoked = 0;
          const readinessChanged =
            previousEmployeeState !== undefined &&
            (updated.active !== previousEmployeeState.active ||
              updated.organization_id !== previousEmployeeState.organization_id);
          if (readinessChanged) {
            const revoked = await tx.query(
              'UPDATE sessions s SET revoked_at=coalesce(s.revoked_at,clock_timestamp()) FROM identities i WHERE s.identity_id=i.id AND i.employee_id=$1 AND s.revoked_at IS NULL RETURNING s.id',
              [id],
            );
            sessionsRevoked = revoked.rowCount ?? revoked.rows.length;
          }
          await auditTx(tx, 'employee.update', actor, 'employee', id, correlationId, {
            fields: Object.keys(patch).sort(),
            sessionsRevoked,
          });
          return employee(updated);
        },
        actor,
        false,
        async () => {
          if (!readinessRequested) return false;
          const scoped = this.#scoped(scopes, actor.employeeId, companyId, anchors, 4);
          const previous = await tx.query<{
            active: boolean;
            organization_id: string;
          }>(
            `SELECT e.active,e.organization_id FROM employees e WHERE e.id=$1 AND e.company_id=$2 AND e.version=$3 AND e.deleted_at IS NULL AND ${scoped.predicate} FOR NO KEY UPDATE`,
            [id, companyId, version, ...scoped.values],
          );
          previousEmployeeState = previous.rows[0];
          if (!previousEmployeeState) return false;
          const nextActive = patch.active ?? previousEmployeeState.active;
          const nextOrganizationId = patch.organizationId ?? previousEmployeeState.organization_id;
          return (
            nextActive !== previousEmployeeState.active ||
            nextOrganizationId !== previousEmployeeState.organization_id
          );
        },
      ),
    );
  }
}

export class PostgresSecurityStore implements CredentialStore, AuditSink {
  public constructor(private readonly database: Database) {}
  public async findRecoveryIdentityTarget(employeeId: string, companyId: string) {
    const result = await this.database.query<{
      employee_id: string;
      company_id: string;
      identity_id: string;
      login_name: string;
      identity_version: number;
      identity_active: boolean;
      employee_active: boolean;
      membership_active: boolean;
      company_active: boolean;
      employee_organization_active: boolean;
      system_admin: boolean;
    }>(
      "SELECT e.id employee_id,e.company_id,i.id identity_id,i.login_name,i.version identity_version,i.active identity_active,e.active employee_active,COALESCE(om.active,false) membership_active,(c.active AND c.deleted_at IS NULL AND c.organization_type='COMPANY') company_active,COALESCE(employee_org.active AND employee_org.deleted_at IS NULL AND employee_org.owner_organization_id=e.company_id,false) employee_organization_active,EXISTS(SELECT 1 FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id AND r.organization_id=e.company_id AND r.code='SYSTEM_ADMIN' AND r.deleted_at IS NULL WHERE era.employee_id=e.id) system_admin FROM employees e JOIN organizations c ON c.id=e.company_id LEFT JOIN organizations employee_org ON employee_org.id=e.organization_id LEFT JOIN organization_memberships om ON om.employee_id=e.id AND om.organization_id=e.company_id JOIN identities i ON i.employee_id=e.id WHERE e.id=$1 AND e.company_id=$2 AND i.deleted_at IS NULL",
      [employeeId, companyId],
    );
    return result.rows[0] ?? null;
  }
  public async findForLogin(login: string) {
    const result = await this.database.query<{
      identity_id: string;
      employee_id: string;
      company_id: string;
      password_hash: string;
      identity_active: boolean;
      employee_active: boolean;
      member_active: boolean;
      failed_attempts: number;
      locked_until: string | Date | null;
    }>(
      'SELECT i.id identity_id,e.id employee_id,e.company_id,pc.password_hash,i.active identity_active,e.active employee_active,COALESCE(bool_or(om.active),false) member_active,i.failed_attempts,i.locked_until FROM identities i JOIN password_credentials pc ON pc.identity_id=i.id JOIN employees e ON e.id=i.employee_id LEFT JOIN organization_memberships om ON om.employee_id=e.id WHERE i.login_name=$1 AND i.deleted_at IS NULL AND e.deleted_at IS NULL GROUP BY i.id,e.id,pc.password_hash',
      [login],
    );
    const r = result.rows[0];
    return r
      ? {
          identityId: r.identity_id,
          employeeId: r.employee_id,
          companyId: r.company_id,
          passwordHash: r.password_hash,
          identityActive: r.identity_active,
          employeeActive: r.employee_active,
          memberActive: r.member_active,
          failedAttempts: r.failed_attempts,
          lockedUntil: r.locked_until === null ? null : new Date(r.locked_until),
        }
      : null;
  }
  public async recordLoginFailure(
    input: Parameters<CredentialStore['recordLoginFailure']>[0],
  ): Promise<void> {
    // A2-F1: the increment and the threshold lock land in one atomic statement;
    // the lock window is fixed at the moment the threshold is first crossed.
    await this.database.query(
      'UPDATE identities SET failed_attempts=failed_attempts+1,locked_until=CASE WHEN failed_attempts+1>=$2 THEN now()+make_interval(secs=>$3) ELSE locked_until END WHERE id=$1',
      [input.identityId, input.attempts, input.windowSeconds],
    );
  }
  public async createSession(
    input: Parameters<CredentialStore['createSession']>[0],
  ): Promise<boolean> {
    return this.database.transaction(async (tx) => {
      // Password reset and login serialize on the same employee, before locking credentials.
      await tx.query('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE', [input.employeeId]);
      const identity = await tx.query(
        "SELECT i.id FROM identities i JOIN employees e ON e.id=i.employee_id AND e.active AND e.deleted_at IS NULL JOIN organizations company ON company.id=e.company_id AND company.organization_type='COMPANY' AND company.active AND company.deleted_at IS NULL JOIN organizations employee_org ON employee_org.id=e.organization_id AND employee_org.owner_organization_id=e.company_id AND employee_org.active AND employee_org.deleted_at IS NULL JOIN organization_memberships om ON om.employee_id=e.id AND om.organization_id=e.company_id AND om.active WHERE i.id=$1 AND e.id=$2 AND e.company_id=$3 AND i.active AND i.deleted_at IS NULL FOR UPDATE OF i",
        [input.identityId, input.employeeId, input.organizationId],
      );
      if (!identity.rows[0]) return false;
      const credential = await tx.query<{ password_hash: string }>(
        'SELECT password_hash FROM password_credentials WHERE identity_id=$1 FOR UPDATE',
        [input.identityId],
      );
      if (credential.rows[0]?.password_hash !== input.expectedPasswordHash) return false;
      // A2-F1: a successful login clears the persistent lockout counters in the
      // same transaction that issues the session.
      await tx.query('UPDATE identities SET failed_attempts=0,locked_until=NULL WHERE id=$1', [
        input.identityId,
      ]);
      await tx.query(
        'INSERT INTO sessions(identity_id,organization_id,token_hash,expires_at) VALUES($1,$2,$3,$4)',
        [input.identityId, input.organizationId, input.tokenHash, input.expiresAt],
      );
      await auditTx(
        tx,
        'auth.login',
        { employeeId: input.employeeId, companyId: input.organizationId },
        'identity',
        input.identityId,
        input.correlationId,
        {},
      );
      return true;
    });
  }
  public async revokeSession(hash: string): Promise<boolean> {
    return (
      (
        await this.database.query(
          'UPDATE sessions SET revoked_at=now() WHERE token_hash=$1 AND revoked_at IS NULL',
          [hash],
        )
      ).rowCount === 1
    );
  }
  public async resolveSession(
    hash: string,
    now: Date,
    idleCutoff: Date,
  ): Promise<AuthorizationContext | null> {
    return this.database.transaction(async (tx) => {
      const base = await tx.query<{
        session_id: string;
        employee_id: string;
        company_id: string;
        organization_id: string;
        must_change: boolean;
      }>(
        "SELECT s.id session_id,e.id employee_id,e.company_id,e.organization_id,COALESCE(pc.must_change_password,false) must_change FROM sessions s JOIN identities i ON i.id=s.identity_id AND i.active AND i.deleted_at IS NULL LEFT JOIN password_credentials pc ON pc.identity_id=i.id JOIN employees e ON e.id=i.employee_id AND e.active AND e.deleted_at IS NULL JOIN organizations company ON company.id=e.company_id AND company.organization_type='COMPANY' AND company.active AND company.deleted_at IS NULL JOIN organizations employee_org ON employee_org.id=e.organization_id AND employee_org.owner_organization_id=e.company_id AND employee_org.active AND employee_org.deleted_at IS NULL JOIN organization_memberships om ON om.employee_id=e.id AND om.organization_id=e.company_id AND om.active WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>$2 AND s.last_seen_at>$3 AND s.organization_id=e.company_id LIMIT 1",
        [hash, now, idleCutoff],
      );
      const actor = base.rows[0];
      if (!actor) return null;
      // Record each successful activity so the configured idle deadline means
      // actual inactivity. GREATEST prevents concurrent requests from moving
      // the timestamp backwards; the dynamic cutoff prevents a request that
      // waited inside this transaction from refreshing an already idle session.
      const activity = await tx.query(
        "UPDATE sessions SET last_seen_at=GREATEST(last_seen_at,clock_timestamp()) WHERE id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp() AND last_seen_at>clock_timestamp()-($2::integer * interval '1 second') RETURNING id",
        [actor.session_id, (now.getTime() - idleCutoff.getTime()) / 1000],
      );
      if (!activity.rowCount) return null;
      const grants = await tx.query<{
        capability: PermissionKey;
        field_allowlist: string[] | null;
        data_scopes: DataScope[];
      }>(
        'SELECT p.capability,g.field_allowlist,g.data_scopes::text[] data_scopes FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id AND r.deleted_at IS NULL JOIN role_permission_grants g ON g.role_id=r.id JOIN permissions p ON p.id=g.permission_id WHERE era.employee_id=$1 AND r.organization_id=$2',
        [actor.employee_id, actor.company_id],
      );
      const explicit = await tx.query<{
        capability: PermissionKey;
        scope: DataScope;
        scope_organization_id: string | null;
      }>(
        "SELECT p.capability,d.scope,d.scope_organization_id FROM data_scope_grants d JOIN employees e ON e.id=d.employee_id AND e.company_id=$2 AND e.active AND e.deleted_at IS NULL JOIN permissions p ON p.id=d.permission_id LEFT JOIN organizations o ON o.id=d.scope_organization_id WHERE d.employee_id=$1 AND ((d.scope IN ('SELF','COMPANY','GROUP') AND d.scope_organization_id IS NULL) OR (d.scope IN ('TEAM','DEPARTMENT','REGION') AND o.owner_organization_id=$2 AND o.organization_type=d.scope::text AND o.active AND o.deleted_at IS NULL)) ORDER BY p.capability,d.scope,d.scope_organization_id",
        [actor.employee_id, actor.company_id],
      );
      const permissions = new Map<
        PermissionKey,
        { fields: readonly string[] | null; scopes: readonly DataScope[] }
      >();
      for (const g of grants.rows) {
        const previous = permissions.get(g.capability);
        const scopes = [...new Set([...(previous?.scopes ?? []), ...g.data_scopes])].sort();
        const fields =
          previous?.fields === null || g.field_allowlist === null
            ? null
            : [...new Set([...(previous?.fields ?? []), ...g.field_allowlist])].sort();
        permissions.set(g.capability, { fields, scopes });
      }
      const scopeAnchors = new Map<
        PermissionKey,
        { scope: DataScope; organizationId: string | null }[]
      >();
      for (const g of explicit.rows) {
        if (!permissions.has(g.capability)) continue;
        scopeAnchors.set(g.capability, [
          ...(scopeAnchors.get(g.capability) ?? []),
          { scope: g.scope, organizationId: g.scope_organization_id },
        ]);
      }
      return {
        actor: {
          employeeId: actor.employee_id,
          companyId: actor.company_id,
          sessionId: actor.session_id,
          sessionIdleSeconds: (now.getTime() - idleCutoff.getTime()) / 1000,
          authenticatedOrganizationId: actor.organization_id,
          authorizationSnapshot: { permissions, scopeAnchors },
        },
        permissions,
        scopeAnchors,
        credentialState: actor.must_change ? 'MUST_CHANGE' : 'OK',
      };
    });
  }
  public async findPasswordForEmployee(
    employeeId: string,
    companyId: string,
  ): Promise<Readonly<{ identityId: string; login: string; passwordHash: string }> | null> {
    const result = await this.database.query<{
      identity_id: string;
      login_name: string;
      password_hash: string;
    }>(
      'SELECT i.id identity_id,i.login_name,pc.password_hash FROM password_credentials pc JOIN identities i ON i.id=pc.identity_id AND i.active AND i.deleted_at IS NULL JOIN employees e ON e.id=i.employee_id AND e.active AND e.deleted_at IS NULL WHERE e.id=$1 AND e.company_id=$2',
      [employeeId, companyId],
    );
    const row = result.rows[0];
    return row
      ? { identityId: row.identity_id, login: row.login_name, passwordHash: row.password_hash }
      : null;
  }
  public async replacePasswordForEmployee(
    input: Parameters<CredentialStore['replacePasswordForEmployee']>[0],
  ): Promise<void> {
    await this.database.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        input.companyId,
        async () => {
          const employee = await tx.query(
            'SELECT id FROM employees WHERE id=$1 AND company_id=$2 AND active AND deleted_at IS NULL FOR NO KEY UPDATE',
            [input.employeeId, input.companyId],
          );
          if (!employee.rows[0]) throw new DomainError('not_found', 'Active employee not found');
          const identity = await tx.query<{ identity_id: string }>(
            'SELECT id identity_id FROM identities WHERE employee_id=$1 AND active AND deleted_at IS NULL FOR UPDATE',
            [input.employeeId],
          );
          const identityId = identity.rows[0]?.identity_id;
          if (!identityId)
            throw new DomainError('conflict', 'Credential changed; authenticate again');
          const credential = await tx.query<{ password_hash: string }>(
            'SELECT password_hash FROM password_credentials WHERE identity_id=$1 FOR UPDATE',
            [identityId],
          );
          if (credential.rows[0]?.password_hash !== input.expectedPasswordHash)
            throw new DomainError('conflict', 'Credential changed; authenticate again');
          const session = await tx.query(
            'SELECT 1 FROM sessions WHERE identity_id=$1 AND organization_id=$2 AND token_hash=$3 AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE',
            [identityId, input.companyId, input.tokenHash],
          );
          if (!session.rows[0]) throw new DomainError('forbidden', 'Session is no longer active');
          // A1：自助改密成功即清位（同事务）；MUST_CHANGE 门随之解除。
          await tx.query(
            'UPDATE password_credentials SET password_hash=$2,must_change_password=false,changed_at=clock_timestamp(),updated_by=$3 WHERE identity_id=$1',
            [identityId, input.passwordHash, input.employeeId],
          );
          await tx.query(
            'UPDATE sessions SET revoked_at=clock_timestamp() WHERE identity_id=$1 AND revoked_at IS NULL',
            [identityId],
          );
          await auditTx(
            tx,
            'auth.password_change',
            { employeeId: input.employeeId, companyId: input.companyId },
            'employee',
            input.employeeId,
            input.correlationId,
            { must_change_cleared: true },
          );
        },
        undefined,
        false,
        false,
      ),
    );
  }
  public async provisionIdentity(
    input: Readonly<{
      createOnly?: boolean;
      operatorRecovery?: boolean;
      authorizationExpiresAt?: Date;
      expectedIdentityId?: string;
      expectedIdentityVersion?: number;
      employeeId: string;
      companyId: string;
      actorContext?: Actor;
      login: string;
      passwordHash: string;
      actorId: string;
      correlationId: string;
      auditMetadata?: Readonly<Record<string, unknown>>;
    }>,
  ): Promise<string> {
    if (
      input.operatorRecovery &&
      (!input.expectedIdentityId ||
        input.expectedIdentityVersion === undefined ||
        !input.authorizationExpiresAt ||
        input.auditMetadata?.operator_recovery !== true ||
        typeof input.auditMetadata.approval_reference !== 'string' ||
        typeof input.auditMetadata.approver_id !== 'string' ||
        typeof input.auditMetadata.operator_id !== 'string' ||
        typeof input.auditMetadata.release_sha !== 'string')
    )
      throw new DomainError(
        'invalid_request',
        'Operator recovery requires an exact identity version and approval expiry',
      );
    return this.database.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        input.companyId,
        async () => {
          const employee = input.operatorRecovery
            ? await tx.query<{ id: string }>(
                "SELECT e.id FROM employees e JOIN organizations c ON c.id=e.company_id AND c.organization_type='COMPANY' AND c.active AND c.deleted_at IS NULL JOIN organizations employee_org ON employee_org.id=e.organization_id AND employee_org.owner_organization_id=e.company_id AND employee_org.active AND employee_org.deleted_at IS NULL JOIN organization_memberships om ON om.employee_id=e.id AND om.organization_id=e.company_id AND om.active WHERE e.id=$1 AND e.company_id=$2 AND e.active AND e.deleted_at IS NULL FOR NO KEY UPDATE OF e,c,employee_org,om",
                [input.employeeId, input.companyId],
              )
            : await tx.query<{ id: string }>(
                'SELECT id FROM employees WHERE id=$1 AND company_id=$2 AND active AND deleted_at IS NULL FOR NO KEY UPDATE',
                [input.employeeId, input.companyId],
              );
          if (!employee.rows[0]) throw new DomainError('not_found', 'Active employee not found');
          if (input.operatorRecovery) {
            const systemAdmin = await tx.query(
              "SELECT r.id FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id AND r.organization_id=$2 AND r.code='SYSTEM_ADMIN' AND r.deleted_at IS NULL WHERE era.employee_id=$1 FOR UPDATE OF era,r",
              [input.employeeId, input.companyId],
            );
            if (!systemAdmin.rowCount)
              throw new DomainError('conflict', 'Approved target is not an active SYSTEM_ADMIN');
          }
          if (input.expectedIdentityVersion !== undefined) {
            const identity = await tx.query(
              'SELECT id FROM identities WHERE employee_id=$1 AND version=$2 AND login_name=$3 AND ($4::uuid IS NULL OR id=$4) AND deleted_at IS NULL AND (NOT $5::boolean OR active) FOR UPDATE',
              [
                input.employeeId,
                input.expectedIdentityVersion,
                input.login,
                input.expectedIdentityId ?? null,
                input.operatorRecovery === true,
              ],
            );
            if (!identity.rowCount)
              throw new DomainError(
                'conflict',
                'Identity changed. Refresh before resetting credentials',
              );
          }
          if (input.operatorRecovery) {
            const withinWindow = await tx.query<{ active: boolean }>(
              'SELECT clock_timestamp() < $1::timestamptz AS active',
              [input.authorizationExpiresAt],
            );
            if (!withinWindow.rows[0]?.active)
              throw new DomainError(
                'forbidden',
                'Recovery approval expired before transaction write',
              );
          }
          if (input.createOnly) {
            const existing = await tx.query('SELECT id FROM identities WHERE employee_id=$1', [
              input.employeeId,
            ]);
            if (existing.rowCount)
              throw new DomainError('conflict', 'An identity already exists for this employee');
          }
          if (!input.operatorRecovery)
            await tx.query(
              'INSERT INTO organization_memberships(organization_id,employee_id,active,created_by) VALUES($1,$2,true,$3) ON CONFLICT(organization_id,employee_id) DO UPDATE SET active=true',
              [input.companyId, input.employeeId, input.actorId],
            );
          const identity = await tx.query<{ id: string }>(
            'INSERT INTO identities(employee_id,login_name,created_by,updated_by) VALUES($1,$2,$3,$3) ON CONFLICT(employee_id) DO UPDATE SET login_name=excluded.login_name,active=true,deleted_at=NULL,version=identities.version+1,updated_at=now(),updated_by=$3 RETURNING id',
            [input.employeeId, input.login, input.actorId],
          );
          const identityId = identity.rows[0]?.id;
          if (!identityId) throw new DomainError('conflict', 'Identity could not be provisioned');
          // A1（TD-SEC-012→011）：开通/重置写入的临时密码必须首登改密。
          await tx.query(
            "INSERT INTO password_credentials(identity_id,algorithm,password_hash,must_change_password,created_by,updated_by) VALUES($1,'scrypt',$2,true,$3,$3) ON CONFLICT(identity_id) DO UPDATE SET password_hash=excluded.password_hash,must_change_password=true,changed_at=now(),updated_by=$3",
            [identityId, input.passwordHash, input.actorId],
          );
          await tx.query(
            'UPDATE sessions SET revoked_at=clock_timestamp() WHERE identity_id=$1 AND revoked_at IS NULL',
            [identityId],
          );
          await auditTx(
            tx,
            'auth.identity_provision',
            { employeeId: input.actorId, companyId: input.companyId },
            'identity',
            identityId,
            input.correlationId,
            input.auditMetadata ?? {},
          );
          return identityId;
        },
        input.operatorRecovery ? undefined : input.actorContext,
        input.operatorRecovery === true,
        input.operatorRecovery
          ? true
          : () =>
              hasAssignedSystemAdmin(tx, {
                employeeId: input.employeeId,
                companyId: input.companyId,
              }),
      ),
    );
  }
  public async record(event: AuditEvent): Promise<void> {
    await writeAuthorizationAudit(this.database, {
      ...event,
      metadata: (event.metadata ?? {}) as JsonObject,
    });
  }
}

export class PostgresAuthorizationRepository implements AuthorizationRepository {
  public constructor(private readonly db: Database) {}
  public async listRoles(
    companyId: string,
    filter: PageFilter = { limit: 50 },
  ): Promise<Page<RoleRecord>> {
    const values: unknown[] = [companyId];
    let keyset = '';
    if (filter.cursor) {
      values.push(filter.cursor);
      keyset = ` AND (r.code,r.id)>(SELECT x.code,x.id FROM roles x WHERE x.organization_id=$1 AND x.id=$2::uuid)`;
    }
    values.push(filter.limit + 1);
    const rows = (
      await this.db.query<{
        id: string;
        organization_id: string;
        code: string;
        name: string;
        version: number;
      }>(
        `SELECT r.id,r.organization_id,r.code,r.name,r.version FROM roles r WHERE r.organization_id=$1 AND r.deleted_at IS NULL${keyset} ORDER BY r.code,r.id LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    return pageEnvelope(
      rows.map((r) => ({
        id: r.id,
        organizationId: r.organization_id,
        code: r.code,
        name: r.name,
        version: r.version,
      })),
      filter,
      (row) => row.id,
    );
  }
  public async listUserAccessProfiles(companyId: string, filter: PeopleFilter = { limit: 50 }) {
    if (filter.cursor) {
      const anchor = await this.db.query(
        'SELECT id FROM employees WHERE id=$1 AND company_id=$2 AND deleted_at IS NULL',
        [filter.cursor, companyId],
      );
      if (!anchor.rowCount)
        throw new DomainError(
          'invalid_request',
          'Directory cursor is unavailable. Restart the query',
        );
    }
    const values: unknown[] = [companyId];
    const peopleFilterSql = peopleConditions(values, filter, true);
    const { order: peopleSortSql, keyset } = peopleOrder(filter, values);
    values.push(filter.limit + 1);
    const rows = await this.db.query<{
      employeeId: string;
      employeeNumber: string;
      displayName: string;
      organizationId: string;
      employeeActive: boolean;
      identityId: string | null;
      loginName: string | null;
      identityActive: boolean | null;
      identityVersion: number | null;
      passwordChangedAt: Date | null;
      activeSessionCount: string;
      roles: { id: string; code: string; name: string }[];
      capabilities: PermissionKey[];
      directScopes: {
        permissionId: string;
        capability: PermissionKey;
        scope: DataScope;
        organizationId: string | null;
      }[];
    }>(
      `SELECT e.id AS "employeeId",e.employee_number AS "employeeNumber",e.display_name AS "displayName",e.organization_id AS "organizationId",e.active AS "employeeActive",
      i.id AS "identityId",i.version AS "identityVersion",i.login_name AS "loginName",i.active AS "identityActive",pc.changed_at AS "passwordChangedAt",
      (SELECT count(*) FROM sessions s WHERE s.identity_id=i.id AND s.revoked_at IS NULL AND s.expires_at>now())::text AS "activeSessionCount",
      coalesce((SELECT jsonb_agg(jsonb_build_object('id',r.id,'code',r.code,'name',r.name) ORDER BY r.code) FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id AND r.organization_id=e.company_id AND r.deleted_at IS NULL WHERE era.employee_id=e.id),'[]'::jsonb) AS roles,
      coalesce((SELECT jsonb_agg(DISTINCT p.capability ORDER BY p.capability) FROM employee_role_assignments era JOIN roles r ON r.id=era.role_id AND r.organization_id=e.company_id AND r.deleted_at IS NULL JOIN role_permission_grants g ON g.role_id=r.id JOIN permissions p ON p.id=g.permission_id WHERE era.employee_id=e.id),'[]'::jsonb) AS capabilities,
      coalesce((SELECT jsonb_agg(jsonb_build_object('permissionId',d.permission_id,'capability',p.capability,'scope',d.scope,'organizationId',d.scope_organization_id) ORDER BY p.capability,d.scope) FROM data_scope_grants d JOIN permissions p ON p.id=d.permission_id WHERE d.employee_id=e.id),'[]'::jsonb) AS "directScopes"
      FROM employees e LEFT JOIN identities i ON i.employee_id=e.id AND i.deleted_at IS NULL LEFT JOIN password_credentials pc ON pc.identity_id=i.id
      WHERE e.company_id=$1 AND e.deleted_at IS NULL${peopleFilterSql}${keyset} ORDER BY ${peopleSortSql} LIMIT $${String(values.length)}`,
      values,
    );
    return pageEnvelope(
      rows.rows.map((row) => ({
        ...row,
        passwordChangedAt: row.passwordChangedAt?.toISOString() ?? null,
        activeSessionCount: Number(row.activeSessionCount),
      })),
      filter,
      (row) => row.employeeId,
    );
  }
  public async setIdentityActive(
    identityId: string,
    active: boolean,
    revokeSessions: boolean,
    actor: { employeeId: string; companyId: string },
    correlationId: string,
    expectedVersion?: number,
  ): Promise<void> {
    let previousIdentityActive: boolean | undefined;
    await this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        actor.companyId,
        async () => {
          const result = await tx.query(
            `UPDATE identities i SET active=$2,version=i.version+1,updated_at=now(),updated_by=$3 FROM employees e WHERE i.id=$1 AND e.id=i.employee_id AND e.company_id=$4 AND i.deleted_at IS NULL AND ($5::integer IS NULL OR i.version=$5)`,
            [identityId, active, actor.employeeId, actor.companyId, expectedVersion ?? null],
          );
          if (result.rowCount !== 1 && expectedVersion !== undefined)
            throw new DomainError('conflict', 'Identity changed. Refresh and try again');
          if (result.rowCount !== 1) throw new DomainError('not_found', 'Login identity not found');
          // Deactivation and an actual transition in either direction revoke
          // outstanding sessions. A same-state enable preserves them unless
          // the caller explicitly requested revocation.
          let sessionsRevoked = 0;
          if (revokeSessions || !active || previousIdentityActive !== active) {
            const sessions = await tx.query(
              'UPDATE sessions SET revoked_at=coalesce(revoked_at,clock_timestamp()) WHERE identity_id=$1 AND revoked_at IS NULL RETURNING id',
              [identityId],
            );
            sessionsRevoked = sessions.rowCount ?? sessions.rows.length;
          }
          await auditTx(
            tx,
            active ? 'identity.enabled' : 'identity.disabled',
            actor,
            'identity',
            identityId,
            correlationId,
            { active, sessionsRevoked },
          );
        },
        actor,
        false,
        async () => {
          const current = await tx.query<{ active: boolean }>(
            'SELECT i.active FROM identities i JOIN employees e ON e.id=i.employee_id WHERE i.id=$1 AND e.company_id=$2 AND i.deleted_at IS NULL AND ($3::integer IS NULL OR i.version=$3) FOR UPDATE OF i',
            [identityId, actor.companyId, expectedVersion ?? null],
          );
          previousIdentityActive = current.rows[0]?.active;
          return previousIdentityActive !== undefined && previousIdentityActive !== active;
        },
      ),
    );
  }
  public async createRole(
    input: { code: string; name: string },
    actor: { employeeId: string; companyId: string },
    correlationId: string,
  ): Promise<RoleRecord> {
    return this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        actor.companyId,
        async () => {
          const r = (
            await tx.query<{
              id: string;
              organization_id: string;
              code: string;
              name: string;
              version: number;
            }>(
              'INSERT INTO roles(organization_id,code,name,created_by,updated_by) VALUES($1,$2,$3,$4,$4) RETURNING id,organization_id,code,name,version',
              [actor.companyId, input.code, input.name, actor.employeeId],
            )
          ).rows[0];
          if (!r) throw new DomainError('conflict', 'Role already exists');
          await auditTx(tx, 'authorization.role.create', actor, 'role', r.id, correlationId, {
            code: r.code,
          });
          return {
            id: r.id,
            organizationId: r.organization_id,
            code: r.code,
            name: r.name,
            version: r.version,
          };
        },
        actor,
      ),
    );
  }
  public async listPermissions(
    filter: PageFilter = { limit: 50 },
  ): Promise<Page<PermissionRecord>> {
    const values: unknown[] = [];
    let keyset = '';
    if (filter.cursor) {
      values.push(filter.cursor);
      keyset = ` WHERE (p.capability,p.id)>(SELECT x.capability,x.id FROM permissions x WHERE x.id=$1::uuid)`;
    }
    values.push(filter.limit + 1);
    const rows = (
      await this.db.query<{ id: string; capability: PermissionKey; description: string }>(
        `SELECT p.id,p.capability,p.description FROM permissions p${keyset} ORDER BY p.capability,p.id LIMIT $${String(values.length)}`,
        values,
      )
    ).rows;
    return pageEnvelope(rows, filter, (row) => row.id);
  }
  public async createPermission(
    input: { capability: PermissionKey; description: string },
    actor: Actor,
    correlationId: string,
  ): Promise<PermissionRecord> {
    return this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        actor.companyId,
        async () => {
          // The route keeps its fast preflight, but a real HTTP actor must still
          // hold the reserved role after waiting for this tenant lock. Permission
          // catalog entries are unassigned, so this write is readiness-neutral.
          if (actor.sessionId && !(await hasAssignedSystemAdmin(tx, actor)))
            throw new DomainError(
              'forbidden',
              'Permission catalog writes require the SYSTEM_ADMIN role',
            );
          const r = (
            await tx.query<{ id: string; capability: PermissionKey; description: string }>(
              'INSERT INTO permissions(capability,description,created_by) VALUES($1,$2,$3) RETURNING id,capability,description',
              [input.capability, input.description, actor.employeeId],
            )
          ).rows[0];
          if (!r) throw new DomainError('conflict', 'Permission already exists');
          await auditTx(
            tx,
            'authorization.permission.create',
            actor,
            'permission',
            r.id,
            correlationId,
            { capability: r.capability },
          );
          return r;
        },
        actor,
        false,
        false,
      ),
    );
  }
  // A2（TD-SEC-012）：目录写入门禁按角色编码直查，不新增 capability。
  public async isSystemAdministrator(actor: {
    employeeId: string;
    companyId: string;
  }): Promise<boolean> {
    return hasAssignedSystemAdmin(this.db, actor);
  }
  public async listGrants(
    companyId: string,
    filter: PageFilter & { roleId?: string } = { limit: 50 },
  ) {
    const values: unknown[] = [companyId];
    let keyset = '';
    const position = filter.cursor ? parseCompositeCursor(filter.cursor) : undefined;
    if (filter.roleId) {
      values.push(filter.roleId);
      keyset = ' AND g.role_id=$2::uuid';
      if (position) {
        if (position[0] !== filter.roleId)
          throw new DomainError('invalid_request', '分页游标不属于该角色');
        values.push(position[1]);
        keyset += ' AND g.permission_id > $3::uuid';
      }
    } else if (position) {
      values.push(...position);
      keyset =
        ' AND (g.created_at,g.role_id,g.permission_id)<(SELECT x.created_at,x.role_id,x.permission_id FROM role_permission_grants x JOIN roles xr ON xr.id=x.role_id WHERE xr.organization_id=$1 AND x.role_id=$2::uuid AND x.permission_id=$3::uuid)';
    }
    values.push(filter.limit + 1);
    return pageEnvelope(
      (
        await this.db.query<{
          roleId: string;
          permissionId: string;
          fields: string[] | null;
          scopes: DataScope[];
        }>(
          `SELECT g.role_id AS "roleId",g.permission_id AS "permissionId",g.field_allowlist AS fields,g.data_scopes::text[] AS scopes FROM role_permission_grants g JOIN roles r ON r.id=g.role_id WHERE r.organization_id=$1 AND r.deleted_at IS NULL${keyset} ORDER BY ${filter.roleId ? 'g.permission_id' : 'g.created_at DESC,g.role_id DESC,g.permission_id DESC'} LIMIT $${String(values.length)}`,
          values,
        )
      ).rows,
      filter,
      (row) => compositeCursor(row.roleId, row.permissionId),
    );
  }
  public async grant(
    input: {
      roleId: string;
      permissionId: string;
      scopes: readonly DataScope[];
      fields: readonly string[] | null;
    },
    actor: { employeeId: string; companyId: string },
    correlationId: string,
  ): Promise<void> {
    await this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        actor.companyId,
        async () => {
          const r = await tx.query(
            'INSERT INTO role_permission_grants(role_id,permission_id,field_allowlist,data_scopes,created_by,updated_by) SELECT r.id,p.id,$3,$4::data_scope[],$5,$5 FROM roles r CROSS JOIN permissions p WHERE r.id=$1 AND r.organization_id=$6 AND r.deleted_at IS NULL AND p.id=$2 ON CONFLICT(role_id,permission_id) DO UPDATE SET field_allowlist=EXCLUDED.field_allowlist,data_scopes=EXCLUDED.data_scopes,updated_by=EXCLUDED.updated_by WHERE role_permission_grants.field_allowlist IS DISTINCT FROM EXCLUDED.field_allowlist OR role_permission_grants.data_scopes IS DISTINCT FROM EXCLUDED.data_scopes',
            [
              input.roleId,
              input.permissionId,
              input.fields,
              input.scopes,
              actor.employeeId,
              actor.companyId,
            ],
          );
          if (r.rowCount !== 1)
            throw new DomainError(
              'not_found',
              'Role or permission not found, or grant is unchanged',
            );
          await auditTx(tx, 'authorization.grant', actor, 'role', input.roleId, correlationId, {
            permissionId: input.permissionId,
            scopes: input.scopes,
            fields: input.fields,
          });
        },
        actor,
      ),
    );
  }
  public addRoleGrants(
    roleId: string,
    items: readonly RoleGrantItem[],
    actor: Actor,
    correlationId: string,
  ) {
    return addRoleGrants(this.db, roleId, items, actor, correlationId);
  }
  public editRoleGrant(
    roleId: string,
    item: RoleGrantItem,
    expected: RoleGrantSettings,
    actor: Actor,
    correlationId: string,
  ) {
    return editRoleGrant(this.db, roleId, item, expected, actor, correlationId);
  }
  public async revoke(
    roleId: string,
    permissionId: string,
    actor: { employeeId: string; companyId: string },
    correlationId: string,
    expected?: RoleGrantSettings,
  ): Promise<void> {
    if (expected)
      return revokeReviewedGrant(this.db, roleId, permissionId, expected, actor, correlationId);
    await this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        actor.companyId,
        async () => {
          const r = await tx.query(
            'DELETE FROM role_permission_grants g USING roles r WHERE g.role_id=r.id AND g.role_id=$1 AND g.permission_id=$2 AND r.organization_id=$3',
            [roleId, permissionId, actor.companyId],
          );
          if (r.rowCount !== 1) throw new DomainError('not_found', 'Grant not found');
          await auditTx(tx, 'authorization.revoke', actor, 'role', roleId, correlationId, {
            permissionId,
          });
        },
        actor,
      ),
    );
  }
  public async listAssignments(companyId: string, filter: PageFilter = { limit: 50 }) {
    const values: unknown[] = [companyId];
    let keyset = '';
    if (filter.cursor) {
      const [employeeId, roleId] = parseCompositeCursor(filter.cursor);
      values.push(employeeId, roleId);
      keyset = ` AND (era.created_at,era.employee_id,era.role_id)<(SELECT x.created_at,x.employee_id,x.role_id FROM employee_role_assignments x JOIN employees xe ON xe.id=x.employee_id WHERE xe.company_id=$1 AND x.employee_id=$2::uuid AND x.role_id=$3::uuid)`;
    }
    values.push(filter.limit + 1);
    return pageEnvelope(
      (
        await this.db.query<{ employeeId: string; roleId: string }>(
          `SELECT era.employee_id AS "employeeId",era.role_id AS "roleId" FROM employee_role_assignments era JOIN employees e ON e.id=era.employee_id JOIN roles r ON r.id=era.role_id WHERE e.company_id=$1 AND r.organization_id=$1${keyset} ORDER BY era.created_at DESC,era.employee_id DESC,era.role_id DESC LIMIT $${String(values.length)}`,
          values,
        )
      ).rows,
      filter,
      (row) => compositeCursor(row.employeeId, row.roleId),
    );
  }
  public async assign(
    employeeId: string,
    roleId: string,
    actor: { employeeId: string; companyId: string },
    correlationId: string,
  ): Promise<void> {
    await this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        actor.companyId,
        async () => {
          // A2-F4②（A-F1）：指派路径与创建路径对齐——保留管理员角色编码拒绝 API 指派。
          const reserved = (
            await tx.query<{ code: string }>(
              'SELECT code FROM roles WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL',
              [roleId, actor.companyId],
            )
          ).rows[0];
          if (reserved && RESERVED_ROLE_CODES.has(reserved.code.toUpperCase()))
            throw new DomainError(
              'forbidden',
              'Reserved administrator role codes cannot be assigned through the API',
            );
          const conflict = (
            await tx.query<{ incomingCode: string; existingCode: string; reason: string }>(
              `SELECT incoming.code AS "incomingCode",existing.code AS "existingCode",c.reason
           FROM roles incoming
           JOIN employee_role_assignments era ON era.employee_id=$1
           JOIN roles existing ON existing.id=era.role_id
           JOIN atomic_role_conflicts c ON c.left_role_code=least(incoming.code,existing.code)
             AND c.right_role_code=greatest(incoming.code,existing.code)
           WHERE incoming.id=$2 AND incoming.organization_id=$3 LIMIT 1`,
              [employeeId, roleId, actor.companyId],
            )
          ).rows[0];
          if (conflict)
            throw new DomainError(
              'conflict',
              `Role assignment violates segregation of duties: ${conflict.incomingCode} conflicts with ${conflict.existingCode} (${conflict.reason})`,
            );
          const r = await tx.query(
            'INSERT INTO employee_role_assignments(employee_id,role_id,created_by) SELECT e.id,r.id,$3 FROM employees e JOIN roles r ON r.id=$2 AND r.organization_id=e.company_id WHERE e.id=$1 AND e.company_id=$4 AND e.deleted_at IS NULL AND r.deleted_at IS NULL ON CONFLICT DO NOTHING',
            [employeeId, roleId, actor.employeeId, actor.companyId],
          );
          if (r.rowCount !== 1)
            throw new DomainError('conflict', 'Assignment exists or targets are unavailable');
          await auditTx(tx, 'authorization.assign', actor, 'employee', employeeId, correlationId, {
            roleId,
          });
        },
        actor,
      ),
    );
  }
  public async unassign(
    employeeId: string,
    roleId: string,
    actor: { employeeId: string; companyId: string },
    correlationId: string,
  ): Promise<void> {
    await this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        actor.companyId,
        async () => {
          const r = await tx.query(
            'DELETE FROM employee_role_assignments era USING employees e,roles ro WHERE era.employee_id=e.id AND era.role_id=ro.id AND e.id=$1 AND ro.id=$2 AND e.company_id=$3 AND ro.organization_id=$3',
            [employeeId, roleId, actor.companyId],
          );
          if (r.rowCount !== 1) throw new DomainError('not_found', 'Assignment not found');
          await auditTx(
            tx,
            'authorization.unassign',
            actor,
            'employee',
            employeeId,
            correlationId,
            {
              roleId,
            },
          );
        },
        actor,
      ),
    );
  }
  public async listScopeGrants(companyId: string, filter: PageFilter = { limit: 50 }) {
    const values: unknown[] = [companyId];
    let keyset = '';
    if (filter.cursor) {
      values.push(filter.cursor);
      keyset = ` AND (d.created_at,d.id)<(SELECT x.created_at,x.id FROM data_scope_grants x JOIN employees xe ON xe.id=x.employee_id AND xe.company_id=$1 AND xe.deleted_at IS NULL WHERE x.id=$2::uuid)`;
    }
    values.push(filter.limit + 1);
    return pageEnvelope(
      (
        await this.db.query<{
          id: string;
          employeeId: string;
          permissionId: string;
          scope: DataScope;
          organizationId: string | null;
        }>(
          `SELECT d.id,d.employee_id AS "employeeId",d.permission_id AS "permissionId",d.scope,d.scope_organization_id AS "organizationId" FROM data_scope_grants d JOIN employees e ON e.id=d.employee_id AND e.company_id=$1 AND e.deleted_at IS NULL LEFT JOIN organizations o ON o.id=d.scope_organization_id WHERE (d.scope_organization_id IS NULL OR (o.owner_organization_id=$1 AND o.deleted_at IS NULL))${keyset} ORDER BY d.created_at DESC,d.id DESC LIMIT $${String(values.length)}`,
          values,
        )
      ).rows,
      filter,
      (row) => row.id,
    );
  }
  public async grantScope(
    input: {
      employeeId: string;
      permissionId: string;
      scope: DataScope;
      organizationId: string | null;
    },
    actor: { employeeId: string; companyId: string },
    correlationId: string,
  ) {
    return this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        actor.companyId,
        async () => {
          const r = (
            await tx.query<{
              id: string;
              employeeId: string;
              permissionId: string;
              scope: DataScope;
              organizationId: string | null;
            }>(
              'INSERT INTO data_scope_grants(employee_id,permission_id,scope,scope_organization_id,created_by) SELECT e.id,p.id,$3::data_scope,$4,$5 FROM employees e CROSS JOIN permissions p WHERE e.id=$1 AND e.company_id=$6 AND e.active AND e.deleted_at IS NULL AND p.id=$2 RETURNING id,employee_id AS "employeeId",permission_id AS "permissionId",scope,scope_organization_id AS "organizationId"',
              [
                input.employeeId,
                input.permissionId,
                input.scope,
                input.organizationId,
                actor.employeeId,
                actor.companyId,
              ],
            )
          ).rows[0];
          if (!r) throw new DomainError('not_found', 'Employee or permission not found');
          await auditTx(
            tx,
            'authorization.scope-grant.create',
            actor,
            'employee',
            input.employeeId,
            correlationId,
            {
              grantId: r.id,
              permissionId: input.permissionId,
              scope: input.scope,
              organizationId: input.organizationId,
            },
          );
          return r;
        },
        actor,
      ),
    );
  }
  public async revokeScope(
    id: string,
    actor: { employeeId: string; companyId: string },
    correlationId: string,
  ): Promise<void> {
    await this.db.transaction(async (tx) =>
      withAdminReadinessGuard(
        tx,
        actor.companyId,
        async () => {
          const r = await tx.query<{
            employee_id: string;
            permission_id: string;
            scope: DataScope;
            scope_organization_id: string | null;
          }>(
            'DELETE FROM data_scope_grants d USING employees e WHERE d.id=$1 AND d.employee_id=e.id AND e.company_id=$2 RETURNING d.employee_id,d.permission_id,d.scope,d.scope_organization_id',
            [id, actor.companyId],
          );
          const removed = r.rows[0];
          if (!removed) throw new DomainError('not_found', 'Scope grant not found');
          await auditTx(
            tx,
            'authorization.scope-grant.revoke',
            actor,
            'employee',
            removed.employee_id,
            correlationId,
            {
              grantId: id,
              permissionId: removed.permission_id,
              scope: removed.scope,
              organizationId: removed.scope_organization_id,
            },
          );
        },
        actor,
      ),
    );
  }
}
const auditTx = writeTransactionalAudit;
