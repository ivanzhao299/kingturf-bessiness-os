export type SessionDto = Readonly<{
  employeeId: string;
  companyId: string;
  displayName: string | null;
  employeeNumber: string | null;
  preferredName?: string | null;
  permissions: readonly string[];
  fieldQuotePilot?: true;
  // A1（TD-SEC-011）：加性字段；MUST_CHANGE 时前端进入强制改密屏。
  credentialState?: 'OK' | 'MUST_CHANGE';
}>;

export class SessionOwner {
  private active = true;
  private writable = true;
  private readonly cleanups = new Set<() => void>();
  private preferredName: string | null;
  private preferredNameRevision = 0;
  private readonly preferredNameListeners = new Set<(value: string | null) => void>();
  public constructor(preferredName: string | null = null) {
    this.preferredName = preferredName;
  }
  public isCurrent(): boolean {
    return this.active;
  }
  public canWrite(): boolean {
    return this.active && this.writable;
  }
  public pause(): void {
    this.writable = false;
  }
  public resume(): void {
    if (this.active) this.writable = true;
  }
  public onDispose(cleanup: () => void): () => void {
    if (this.active) this.cleanups.add(cleanup);
    else cleanup();
    return () => this.cleanups.delete(cleanup);
  }
  public onPreferredNameChange(listener: (value: string | null) => void): () => void {
    if (!this.active) return () => undefined;
    this.preferredNameListeners.add(listener);
    listener(this.preferredName);
    let unregisterDispose: () => void = () => undefined;
    const unsubscribe = () => {
      this.preferredNameListeners.delete(listener);
      unregisterDispose();
    };
    unregisterDispose = this.onDispose(() => this.preferredNameListeners.delete(listener));
    return unsubscribe;
  }
  public updatePreferredName(value: string | null): void {
    if (!this.active || value === this.preferredName) return;
    this.preferredName = value;
    this.preferredNameRevision++;
    for (const listener of this.preferredNameListeners) listener(value);
  }
  public getPreferredNameRevision(): number {
    return this.preferredNameRevision;
  }
  public getPreferredName(): string | null {
    return this.preferredName;
  }
  public dispose(): void {
    if (!this.active) return;
    this.active = false;
    for (const cleanup of this.cleanups) cleanup();
    this.cleanups.clear();
    this.preferredNameListeners.clear();
  }
}

export type SessionResponse = SessionDto & Readonly<{ generation: string; csrfToken: string }>;
export type LoginProof = Readonly<{ csrfToken: string }>;
export type SessionContext = Readonly<{
  session: SessionDto;
  generation: string;
  csrfToken: string;
  owner: SessionOwner;
  epoch: number;
}>;

export class SessionState {
  public current: SessionContext | null = null;
  private revision = 0;
  public begin(): number {
    this.current?.owner.dispose();
    this.current = null;
    return ++this.revision;
  }
  public accepts(epoch: number): boolean {
    return epoch === this.revision;
  }
  public install(value: SessionResponse, epoch: number): SessionContext | null {
    if (!this.accepts(epoch)) return null;
    this.current?.owner.dispose();
    const session = Object.freeze({
      employeeId: value.employeeId,
      companyId: value.companyId,
      displayName: value.displayName,
      employeeNumber: value.employeeNumber,
      preferredName: value.preferredName ?? null,
      permissions: Object.freeze([...value.permissions]),
      ...(value.fieldQuotePilot === true ? { fieldQuotePilot: true as const } : {}),
      credentialState: value.credentialState ?? 'OK',
    });
    const context = Object.freeze({
      session,
      generation: value.generation,
      csrfToken: value.csrfToken,
      owner: new SessionOwner(value.preferredName ?? null),
      epoch,
    });
    this.current = context;
    return context;
  }
  public isCurrent(context: SessionContext): boolean {
    return this.current === context && this.accepts(context.epoch) && context.owner.isCurrent();
  }
}

export { clearLegacySession } from './legacy-session';

/** Match the captured owner/epoch so a delayed response cannot invalidate a newer UI. */
export function expireSession(
  context: SessionContext | null,
  state: SessionState,
  expired: () => void,
): boolean {
  if (!context || !state.isCurrent(context)) return false;
  state.begin();
  expired();
  return true;
}
