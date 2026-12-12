import { createHmac, randomBytes } from 'node:crypto';
import type { AppConfig } from '@kingturf/config';
import { DomainError, type Actor } from '@kingturf/domain';
import type { CredentialChangeAttemptStore } from './credential-change-attempts.ts';
import type { LoginRateLimiter } from './middleware/login-rate-limit.ts';
import {
  CredentialChangeRateLimited,
  hashSessionToken,
  type CredentialStore,
  type PasswordHasher,
} from './security.ts';
import type { PostgresWorkbenchIdentityStore } from './workbench-identity-repositories.ts';
import {
  WorkbenchTransactions,
  type WorkbenchOidcClient,
  type WorkbenchTransaction,
} from './workbench-oidc.ts';

export type WorkbenchSession = Readonly<{ token: string; expiresAt: string }>;

export class WorkbenchLoginService {
  public readonly transactions: WorkbenchTransactions;

  public constructor(
    public readonly client: WorkbenchOidcClient,
    private readonly store: PostgresWorkbenchIdentityStore,
    private readonly credentials: Pick<CredentialStore, 'findPasswordForEmployee'>,
    private readonly hasher: PasswordHasher,
    private readonly session: AppConfig['session'],
    private readonly attempts: CredentialChangeAttemptStore,
    public readonly limiter: LoginRateLimiter,
  ) {
    this.transactions = new WorkbenchTransactions(session.secret);
  }

  /** Issues an ordinary opaque session for the linked account, or says why none may sign in. */
  public async signIn(
    subject: string,
    correlationId: string,
  ): Promise<WorkbenchSession | 'locked' | 'refused'> {
    const key = { issuer: this.client.issuer, subject };
    const identity = await this.store.findLinked(key);
    if (!identity) return 'refused';
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + this.session.ttlSeconds * 1000);
    const created = await this.store.createSession({
      ...identity,
      ...key,
      tokenHash: hashSessionToken(token, this.session.secret),
      expiresAt,
      correlationId,
    });
    return created === 'created' ? { token, expiresAt: expiresAt.toISOString() } : created;
  }

  /** A stolen session alone must not be able to add a lasting way in. */
  public async confirmPassword(
    actor: Actor,
    password: string,
    token: string,
    source: string,
  ): Promise<void> {
    const incorrect = () => new DomainError('forbidden', 'Current password is incorrect');
    const credential = await this.credentials.findPasswordForEmployee(
      actor.employeeId,
      actor.companyId,
    );
    if (!credential) throw incorrect();
    const reservation = await this.attempts.reserve(
      this.attemptKey('session', token),
      this.attemptKey('account-source', `${credential.identityId}:${source}`),
    );
    if (reservation.kind === 'limited')
      throw new CredentialChangeRateLimited(reservation.retryAfter);
    if (!(await this.hasher.verify(password, credential.passwordHash))) throw incorrect();
    await this.attempts.release(reservation.id);
  }

  private attemptKey(purpose: string, value: string): string {
    return createHmac('sha256', this.session.secret)
      .update(`kingturf:workbench-link:${purpose}:${value}`, 'utf8')
      .digest('hex');
  }

  public begin(returnTo: string, binding: string | null): WorkbenchTransaction {
    return this.transactions.create(returnTo, binding);
  }

  public link(
    actor: Actor,
    subject: string,
    token: string,
    correlationId: string,
  ): Promise<boolean> {
    return this.store.link({
      employeeId: actor.employeeId,
      companyId: actor.companyId,
      issuer: this.client.issuer,
      subject,
      tokenHash: hashSessionToken(token, this.session.secret),
      correlationId,
    });
  }

  public linkedAt(actor: Actor): Promise<Date | null> {
    return this.store.linkedAt(actor, this.client.issuer);
  }

  public unlink(
    actor: Actor,
    target: Readonly<{ employeeId: string } | { identityId: string }>,
    correlationId: string,
  ): Promise<boolean> {
    return this.store.unlink(actor, target, this.client.issuer, correlationId);
  }
}
