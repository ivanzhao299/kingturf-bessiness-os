import { randomUUID } from 'node:crypto';
import { DomainError } from '@kingturf/domain';
import { validateNewPassword } from './password-policy.ts';
import type { PostgresSecurityStore } from './repositories.ts';
import { PasswordHasher } from './security.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const RELEASE_SHA = /^[0-9a-f]{40}$/iu;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;

/**
 * Owner-approved, single-use authorization envelope for a sole-administrator recovery.
 * Approval evidence itself is verified by the separately controlled operator process;
 * this service enforces that the verified approval is bound to the live target and runtime.
 */
export type SoleAdministratorRecoveryApproval = Readonly<{
  approvalReference: string;
  approverId: string;
  operatorId: string;
  environment: string;
  tenantId: string;
  employeeId: string;
  identityId: string;
  login: string;
  identityVersion: number;
  releaseSha: string;
  approvedAt: string;
  expiresAt: string;
}>;

export type SoleAdministratorRecoveryReceipt = Readonly<{
  identityId: string;
  correlationId: string;
}>;

/**
 * Deliberately not wired to an HTTP route, CLI, or API server startup path.
 * Invoke only from a separately reviewed operator adapter with a verified approval.
 */
export class SoleAdministratorRecoveryService {
  public constructor(
    private readonly store: PostgresSecurityStore,
    private readonly hasher: PasswordHasher,
    private readonly runtime: Readonly<{ environment: string; releaseSha: string }>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The password exists only in this call's memory and is never returned or audited. */
  public async recover(
    approval: SoleAdministratorRecoveryApproval,
    password: string,
  ): Promise<SoleAdministratorRecoveryReceipt> {
    const authorizationExpiresAt = this.validateApproval(approval);
    const target = await this.store.findRecoveryIdentityTarget(
      approval.employeeId,
      approval.tenantId,
    );
    if (!target) throw new DomainError('conflict', 'Approved recovery target no longer exists');
    if (
      target.company_id !== approval.tenantId ||
      target.employee_id !== approval.employeeId ||
      target.identity_id !== approval.identityId ||
      target.login_name !== approval.login ||
      target.identity_version !== approval.identityVersion ||
      !target.identity_active ||
      !target.employee_active ||
      !target.membership_active ||
      !target.company_active ||
      !target.employee_organization_active ||
      !target.system_admin
    )
      throw new DomainError('conflict', 'Approved recovery target changed; obtain a new approval');

    const normalizedLogin = approval.login.trim().toLocaleLowerCase('en-US');
    if (normalizedLogin !== approval.login || !/^[a-z0-9][a-z0-9._-]{2,63}$/u.test(normalizedLogin))
      throw new DomainError('invalid_request', 'Approved login is not normalized');
    validateNewPassword(password, normalizedLogin);
    const passwordHash = await this.hasher.hash(password);
    this.validateApproval(approval);
    const correlationId = randomUUID();
    await this.store.provisionIdentity({
      operatorRecovery: true,
      authorizationExpiresAt,
      expectedIdentityId: approval.identityId,
      expectedIdentityVersion: approval.identityVersion,
      employeeId: approval.employeeId,
      companyId: approval.tenantId,
      login: normalizedLogin,
      passwordHash,
      actorId: approval.operatorId,
      correlationId,
      auditMetadata: {
        operator_recovery: true,
        approval_reference: approval.approvalReference,
        approver_id: approval.approverId,
        operator_id: approval.operatorId,
        release_sha: approval.releaseSha,
      },
    });
    return { identityId: approval.identityId, correlationId };
  }

  private validateApprovalShape(approval: SoleAdministratorRecoveryApproval): void {
    if (
      !approval.approvalReference.trim() ||
      approval.approvalReference.length > 128 ||
      /\p{Cc}/u.test(approval.approvalReference) ||
      !UUID.test(approval.approverId) ||
      !UUID.test(approval.operatorId) ||
      !approval.environment.trim() ||
      !UUID.test(approval.tenantId) ||
      !UUID.test(approval.employeeId) ||
      !UUID.test(approval.identityId) ||
      !Number.isSafeInteger(approval.identityVersion) ||
      approval.identityVersion < 1 ||
      !RELEASE_SHA.test(approval.releaseSha) ||
      !UTC_TIMESTAMP.test(approval.approvedAt) ||
      !UTC_TIMESTAMP.test(approval.expiresAt)
    )
      throw new DomainError('invalid_request', 'Recovery approval envelope is incomplete');
  }

  private validateApproval(approval: SoleAdministratorRecoveryApproval): Date {
    this.validateApprovalShape(approval);
    if (
      approval.environment !== this.runtime.environment ||
      approval.releaseSha !== this.runtime.releaseSha
    )
      throw new DomainError('conflict', 'Recovery approval does not match this runtime');
    const approvedAt = Date.parse(approval.approvedAt);
    const expiresAt = Date.parse(approval.expiresAt);
    const now = this.now().getTime();
    if (
      !Number.isFinite(approvedAt) ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= approvedAt ||
      now < approvedAt ||
      now >= expiresAt
    )
      throw new DomainError('forbidden', 'Recovery approval is expired or outside its window');
    return new Date(expiresAt);
  }
}
