import { randomUUID } from 'node:crypto';
import type { Database } from '@kingturf/database';

const WINDOW_SECONDS = 15 * 60;
const SESSION_LIMIT = 5;
const ACCOUNT_SOURCE_LIMIT = 20;
const PRUNE_BATCH_SIZE = 200;

export type CredentialChangeReservation =
  | Readonly<{
      kind: 'reserved';
      id: string;
    }>
  | Readonly<{
      kind: 'limited';
      retryAfter: number;
    }>;

export type CredentialChangeAttemptStore = {
  reserve(sessionKey: string, accountSourceKey: string): Promise<CredentialChangeReservation>;
  release(id: string): Promise<void>;
};

type CountRow = Readonly<{
  scope: 'session' | 'account_source';
  count: number | string;
  first_at: Date | string;
}>;

export class PostgresCredentialChangeAttemptStore implements CredentialChangeAttemptStore {
  public constructor(private readonly database: Database) {}

  public async reserve(
    sessionKey: string,
    accountSourceKey: string,
  ): Promise<CredentialChangeReservation> {
    return this.database.transaction(async (tx) => {
      // Serialize reservations across API instances. Sorting prevents deadlocks
      // when a session and account/source pair are reserved concurrently.
      const locks = [`session:${sessionKey}`, `account-source:${accountSourceKey}`].sort();
      for (const key of locks)
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);

      const now = await tx.query<{ now: Date | string }>('SELECT clock_timestamp() AS now');
      const databaseNow = new Date(now.rows[0]?.now ?? Date.now());
      const cutoff = new Date(databaseNow.getTime() - WINDOW_SECONDS * 1000);
      // Run bounded cleanup even when a caller is currently over quota.
      await tx.query(
        'DELETE FROM credential_change_attempts WHERE id IN (SELECT id FROM credential_change_attempts WHERE created_at <= $1 ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED)',
        [cutoff, PRUNE_BATCH_SIZE],
      );
      const counts = await tx.query<CountRow>(
        "SELECT scope,count(*)::integer AS count,min(created_at) AS first_at FROM (SELECT 'session'::text AS scope,created_at FROM credential_change_attempts WHERE session_key=$1 AND created_at>$3 UNION ALL SELECT 'account_source'::text AS scope,created_at FROM credential_change_attempts WHERE account_source_key=$2 AND created_at>$3) attempts GROUP BY scope",
        [sessionKey, accountSourceKey, cutoff],
      );
      const byScope = new Map(counts.rows.map((row) => [row.scope, row]));
      const session = byScope.get('session');
      const accountSource = byScope.get('account_source');
      const exceeded = [
        session && Number(session.count) >= SESSION_LIMIT ? session : undefined,
        accountSource && Number(accountSource.count) >= ACCOUNT_SOURCE_LIMIT
          ? accountSource
          : undefined,
      ].filter((row): row is CountRow => row !== undefined);
      if (exceeded.length > 0) {
        let retryAfter = 1;
        for (const row of exceeded) {
          const expiresAt = new Date(row.first_at).getTime() + WINDOW_SECONDS * 1000;
          retryAfter = Math.max(retryAfter, Math.ceil((expiresAt - databaseNow.getTime()) / 1000));
        }
        return { kind: 'limited', retryAfter };
      }

      const id = randomUUID();
      await tx.query(
        'INSERT INTO credential_change_attempts(id,session_key,account_source_key,created_at) VALUES($1,$2,$3,$4)',
        [id, sessionKey, accountSourceKey, databaseNow],
      );
      return { kind: 'reserved', id };
    });
  }

  public async release(id: string): Promise<void> {
    await this.database.transaction(async (tx) => {
      const reservation = await tx.query<{
        session_key: string;
        account_source_key: string;
      }>('SELECT session_key,account_source_key FROM credential_change_attempts WHERE id=$1', [id]);
      const row = reservation.rows[0];
      if (!row) return;
      const locks = [
        `session:${row.session_key}`,
        `account-source:${row.account_source_key}`,
      ].sort();
      for (const key of locks)
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
      await tx.query('DELETE FROM credential_change_attempts WHERE id=$1', [id]);
    });
  }
}
