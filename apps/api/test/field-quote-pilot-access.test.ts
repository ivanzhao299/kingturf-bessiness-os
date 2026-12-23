import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import { describe, expect, it } from 'vitest';
import type { Database, SqlClient } from '@kingturf/database';
import { canUseFieldQuotePilot } from '../src/field-quote-pilot.js';
import { PostgresAuthorizationRepository, PostgresSecurityStore } from '../src/repositories.js';

const companyId = randomUUID();
const employeeId = randomUUID();
const formalEmployeeId = randomUUID();
const administratorId = randomUUID();
const sessionId = randomUUID();
const formalSessionId = randomUUID();
const pilotIssuerRoleId = randomUUID();
const actor = { employeeId, companyId } as const;

type QueryResult<T extends QueryResultRow> = Readonly<{ rows: T[]; rowCount: number | null }>;

const resolvedRows = <T extends QueryResultRow>(
  rows: readonly unknown[],
  rowCount: number | null,
): Promise<QueryResult<T>> => Promise.resolve({ rows: rows as T[], rowCount });

function pilotSetting(value: unknown): SqlClient {
  return {
    query: <T extends QueryResultRow>(): Promise<QueryResult<T>> => resolvedRows<T>([{ value }], 1),
  };
}

function authorizationDatabase(state: {
  assigned: boolean;
  revoked: boolean;
  audits: unknown[][];
}) {
  const sessionForToken = (tokenHash: string) =>
    tokenHash === 'pilot-session-hash'
      ? { sessionId, employeeId, revoked: state.revoked }
      : tokenHash === 'formal-session-hash'
        ? { sessionId: formalSessionId, employeeId: formalEmployeeId, revoked: false }
        : undefined;

  const query = <T extends QueryResultRow>(
    sql: string,
    values: readonly unknown[] = [],
  ): Promise<QueryResult<T>> => {
    if (sql.includes('UPDATE sessions SET revoked_at')) {
      if (values[0] !== 'pilot-session-hash' || state.revoked) return resolvedRows<T>([], 0);
      state.revoked = true;
      return resolvedRows<T>([], 1);
    }
    if (sql.includes('INSERT INTO audit_events')) {
      state.audits.push([...values]);
      return resolvedRows<T>([], 1);
    }
    throw new Error(`Unexpected database query: ${sql}`);
  };

  const transaction = <T>(work: (tx: SqlClient) => Promise<T>) =>
    work({
      query: <Tx extends QueryResultRow>(
        sql: string,
        values: readonly unknown[] = [],
      ): Promise<QueryResult<Tx>> => {
        if (sql.startsWith('DELETE FROM employee_role_assignments era')) {
          const deleted =
            state.assigned &&
            values[0] === employeeId &&
            values[1] === pilotIssuerRoleId &&
            values[2] === companyId;
          state.assigned = deleted ? false : state.assigned;
          return resolvedRows<Tx>([], deleted ? 1 : 0);
        }
        if (sql.includes('FROM sessions s JOIN identities i')) {
          const session = sessionForToken(String(values[0]));
          return resolvedRows<Tx>(
            session && !session.revoked
              ? [
                  {
                    session_id: session.sessionId,
                    employee_id: session.employeeId,
                    company_id: companyId,
                    organization_id: companyId,
                    must_change: false,
                  },
                ]
              : [],
            session && !session.revoked ? 1 : 0,
          );
        }
        if (sql.includes('UPDATE sessions SET last_seen_at'))
          return resolvedRows<Tx>([{ id: sessionId }], 1);
        if (sql.includes('FROM employee_role_assignments era')) {
          const resolvedEmployeeId = String(values[0]);
          const hasQuoteRole =
            resolvedEmployeeId === employeeId
              ? state.assigned
              : resolvedEmployeeId === formalEmployeeId;
          return resolvedRows<Tx>(
            hasQuoteRole
              ? [
                  {
                    capability: 'quote:read',
                    field_allowlist: null,
                    data_scopes: ['COMPANY'],
                  },
                  {
                    capability: 'quote:issue',
                    field_allowlist: null,
                    data_scopes: ['COMPANY'],
                  },
                ]
              : [],
            hasQuoteRole ? 2 : 0,
          );
        }
        if (sql.includes('FROM data_scope_grants d')) return resolvedRows<Tx>([], 0);
        if (sql.includes("SELECT pg_advisory_xact_lock(hashtextextended('admin-readiness:'"))
          return resolvedRows<Tx>([], null);
        if (sql.includes('WITH capability_scopes AS')) return resolvedRows<Tx>([], 0);
        if (sql.startsWith('INSERT INTO audit_events')) {
          state.audits.push([...values]);
          return resolvedRows<Tx>([], 1);
        }
        throw new Error(`Unexpected transaction query: ${sql}`);
      },
    });

  return { transaction, query } as unknown as Database;
}

describe('field quote pilot access boundaries', () => {
  it('uses only the current published roster to determine field pilot eligibility', async () => {
    expect(await canUseFieldQuotePilot(pilotSetting(employeeId), actor)).toBe(true);
    expect(await canUseFieldQuotePilot(pilotSetting(''), actor)).toBe(false);
    expect(await canUseFieldQuotePilot(pilotSetting(undefined), actor)).toBe(false);
  });

  it('refreshes role grants on the next request for an existing session', async () => {
    const state = { assigned: true, revoked: false, audits: [] as unknown[][] };
    const database = authorizationDatabase(state);
    const security = new PostgresSecurityStore(database);
    const authorization = new PostgresAuthorizationRepository(database);
    const now = new Date('2026-12-23T02:00:00.000Z');
    const idleCutoff = new Date(now.getTime() - 3600_000);

    const pilotBefore = await security.resolveSession('pilot-session-hash', now, idleCutoff);
    const formalBefore = await security.resolveSession('formal-session-hash', now, idleCutoff);
    expect(pilotBefore?.permissions.has('quote:read')).toBe(true);
    expect(pilotBefore?.permissions.has('quote:issue')).toBe(true);
    expect(formalBefore?.permissions.has('quote:read')).toBe(true);
    expect(formalBefore?.permissions.has('quote:issue')).toBe(true);

    const correlationId = randomUUID();
    await authorization.unassign(
      employeeId,
      pilotIssuerRoleId,
      { employeeId: administratorId, companyId },
      correlationId,
    );
    const pilotAfter = await security.resolveSession('pilot-session-hash', now, idleCutoff);
    const formalAfter = await security.resolveSession('formal-session-hash', now, idleCutoff);
    expect(pilotAfter?.actor.employeeId).toBe(employeeId);
    expect(pilotAfter?.permissions.has('quote:read')).toBe(false);
    expect(pilotAfter?.permissions.has('quote:issue')).toBe(false);
    expect(formalAfter?.actor.employeeId).toBe(formalEmployeeId);
    expect(formalAfter?.permissions.has('quote:read')).toBe(true);
    expect(formalAfter?.permissions.has('quote:issue')).toBe(true);
    expect(state.assigned).toBe(false);
    expect(state.audits).toEqual([
      [
        'authorization.unassign',
        'SUCCESS',
        administratorId,
        companyId,
        'employee',
        employeeId,
        correlationId,
        { roleId: pilotIssuerRoleId },
      ],
    ]);

    expect(await security.revokeSession('pilot-session-hash')).toBe(true);
    expect(await security.resolveSession('pilot-session-hash', now, idleCutoff)).toBeNull();
  });
});
