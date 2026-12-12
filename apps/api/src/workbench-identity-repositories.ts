import type { Database, SqlClient } from '@kingturf/database';
import { DomainError } from '@kingturf/domain';
import { writeAuditEvent } from './audit-outbox.ts';

export type WorkbenchIdentity = Readonly<{
  identityId: string;
  employeeId: string;
  companyId: string;
}>;
type Owner = Readonly<{ employeeId: string; companyId: string }>;
type Subject = Readonly<{ issuer: string; subject: string }>;

// The eligibility joins below match password sign-in: identity, employee, company,
// employee organization and membership must all be active.
async function lockEmployee(tx: SqlClient, employeeId: string): Promise<void> {
  // Same lock order as password login and reset: employee, then identity.
  await tx.query('SELECT id FROM employees WHERE id=$1 FOR NO KEY UPDATE', [employeeId]);
}

export class PostgresWorkbenchIdentityStore {
  public constructor(private readonly database: Database) {}

  public async findLinked({ issuer, subject }: Subject): Promise<WorkbenchIdentity | null> {
    const result = await this.database.query<{
      identity_id: string;
      employee_id: string;
      company_id: string;
    }>(
      'SELECT i.id identity_id,e.id employee_id,e.company_id FROM workbench_identity_links l JOIN identities i ON i.id=l.identity_id JOIN employees e ON e.id=i.employee_id WHERE l.issuer=$1 AND l.subject=$2',
      [issuer, subject],
    );
    const row = result.rows[0];
    return row
      ? { identityId: row.identity_id, employeeId: row.employee_id, companyId: row.company_id }
      : null;
  }

  public async createSession(
    input: WorkbenchIdentity &
      Subject &
      Readonly<{ tokenHash: string; expiresAt: Date; correlationId: string }>,
  ): Promise<'created' | 'locked' | 'refused'> {
    return this.database.transaction(async (tx) => {
      await lockEmployee(tx, input.employeeId);
      const identity = await tx.query<{ locked: boolean | null }>(
        "SELECT i.locked_until>now() locked FROM identities i JOIN employees e ON e.id=i.employee_id AND e.active AND e.deleted_at IS NULL JOIN organizations company ON company.id=e.company_id AND company.organization_type='COMPANY' AND company.active AND company.deleted_at IS NULL JOIN organizations employee_org ON employee_org.id=e.organization_id AND employee_org.owner_organization_id=e.company_id AND employee_org.active AND employee_org.deleted_at IS NULL JOIN organization_memberships om ON om.employee_id=e.id AND om.organization_id=e.company_id AND om.active JOIN workbench_identity_links l ON l.identity_id=i.id AND l.issuer=$4 AND l.subject=$5 WHERE i.id=$1 AND e.id=$2 AND e.company_id=$3 AND i.active AND i.deleted_at IS NULL FOR UPDATE OF i",
        [input.identityId, input.employeeId, input.companyId, input.issuer, input.subject],
      );
      const row = identity.rows[0];
      if (!row) return 'refused';
      if (row.locked) {
        // The password lockout covers every way in; signing in here never clears it.
        await writeAuditEvent(
          tx,
          'auth.rate_limited',
          'FAILURE',
          input.employeeId,
          input.companyId,
          'identity',
          input.identityId,
          input.correlationId,
          { reason: 'persistent_lockout', method: 'workbench' },
        );
        return 'locked';
      }
      await tx.query(
        'INSERT INTO sessions(identity_id,organization_id,token_hash,expires_at) VALUES($1,$2,$3,$4)',
        [input.identityId, input.companyId, input.tokenHash, input.expiresAt],
      );
      await writeAuditEvent(
        tx,
        'auth.login',
        'SUCCESS',
        input.employeeId,
        input.companyId,
        'identity',
        input.identityId,
        input.correlationId,
        { method: 'workbench' },
      );
      return 'created';
    });
  }

  public async linkedAt(owner: Owner, issuer: string): Promise<Date | null> {
    const result = await this.database.query<{ created_at: Date | string }>(
      'SELECT l.created_at FROM workbench_identity_links l JOIN identities i ON i.id=l.identity_id JOIN employees e ON e.id=i.employee_id WHERE e.id=$1 AND e.company_id=$2 AND l.issuer=$3',
      [owner.employeeId, owner.companyId, issuer],
    );
    const row = result.rows[0];
    return row ? new Date(row.created_at) : null;
  }

  /** Links the subject to the owner of a still-live session; false when either side is taken. */
  public async link(
    owner: Owner & Subject & Readonly<{ tokenHash: string; correlationId: string }>,
  ): Promise<boolean> {
    return this.database.transaction(async (tx) => {
      await lockEmployee(tx, owner.employeeId);
      const identity = await tx.query<{ id: string }>(
        "SELECT i.id FROM identities i JOIN employees e ON e.id=i.employee_id AND e.active AND e.deleted_at IS NULL JOIN organizations company ON company.id=e.company_id AND company.organization_type='COMPANY' AND company.active AND company.deleted_at IS NULL JOIN organizations employee_org ON employee_org.id=e.organization_id AND employee_org.owner_organization_id=e.company_id AND employee_org.active AND employee_org.deleted_at IS NULL JOIN organization_memberships om ON om.employee_id=e.id AND om.organization_id=e.company_id AND om.active JOIN sessions s ON s.identity_id=i.id AND s.token_hash=$3 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() WHERE e.id=$1 AND e.company_id=$2 AND i.active AND i.deleted_at IS NULL FOR UPDATE OF i",
        [owner.employeeId, owner.companyId, owner.tokenHash],
      );
      const identityId = identity.rows[0]?.id;
      if (!identityId) throw new DomainError('forbidden', 'Session is no longer active');
      const inserted = await tx.query(
        'INSERT INTO workbench_identity_links(identity_id,issuer,subject,created_by) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [identityId, owner.issuer, owner.subject, owner.employeeId],
      );
      if (inserted.rowCount !== 1) return false;
      await writeAuditEvent(
        tx,
        'auth.workbench_link',
        'SUCCESS',
        owner.employeeId,
        owner.companyId,
        'identity',
        identityId,
        owner.correlationId,
        { issuer: owner.issuer },
      );
      return true;
    });
  }

  public async unlink(
    actor: Owner,
    target: Readonly<{ employeeId: string } | { identityId: string }>,
    issuer: string,
    correlationId: string,
  ): Promise<boolean> {
    const byIdentity = 'identityId' in target;
    return this.database.transaction(async (tx) => {
      const removed = await tx.query<{ identity_id: string }>(
        'DELETE FROM workbench_identity_links l USING identities i,employees e WHERE i.id=l.identity_id AND e.id=i.employee_id AND e.company_id=$1 AND l.issuer=$2 AND ($3::uuid IS NULL OR e.id=$3) AND ($4::uuid IS NULL OR i.id=$4) AND num_nonnulls($3::uuid,$4::uuid)=1 RETURNING l.identity_id',
        [
          actor.companyId,
          issuer,
          byIdentity ? null : target.employeeId,
          byIdentity ? target.identityId : null,
        ],
      );
      const identityId = removed.rows[0]?.identity_id;
      if (!identityId) return false;
      await writeAuditEvent(
        tx,
        'auth.workbench_unlink',
        'SUCCESS',
        actor.employeeId,
        actor.companyId,
        'identity',
        identityId,
        correlationId,
        { issuer },
      );
      return true;
    });
  }
}
