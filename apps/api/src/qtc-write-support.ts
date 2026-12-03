import { createHash } from 'node:crypto';
import { canonicalize, DomainError, type Actor, type ScopeAnchor } from '@kingturf/domain';
import type { Database, SqlClient } from '@kingturf/database';
import type { DataScope, JsonObject } from '@kingturf/types';
import { recordScopeSql } from './scope-sql.ts';
import {
  lockCommercialCommand,
  replayCommercialCommandAfterLock,
  retainCommercialCommand,
} from './command-results.ts';

export type QtcDb = SqlClient & Pick<Database, 'transaction'>;
type ScopedResourceRead = Readonly<{
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
}>;
export type QtcContext = Readonly<{
  actor: Actor;
  scopes: readonly DataScope[];
  anchors: readonly ScopeAnchor[];
  paymentRead?: ScopedResourceRead;
  arRead?: ScopedResourceRead;
}>;
export const qtcHash = (value: unknown) =>
  createHash('sha256').update(canonicalize(value)).digest('hex');
export const qtcJson = (value: unknown) => value as JsonObject;

export const requireCustomer = async (tx: SqlClient, customerId: string, context: QtcContext) => {
  const secured = recordScopeSql(context.scopes, context.anchors, context.actor, 'c', 3);
  const found = await tx.query(
    `SELECT 1 FROM customers c WHERE c.id=$1 AND c.tenant_id=$2 AND c.deleted_at IS NULL AND ${secured.sql}`,
    [customerId, context.actor.companyId, ...secured.values],
  );
  if (!found.rowCount) throw new DomainError('not_found', 'Customer not found');
};

export const command = async <T extends JsonObject>(
  tx: SqlClient,
  key: string,
  type: string,
  subject: string,
  actor: Actor,
  input: unknown,
  authorize: () => Promise<void>,
  work: () => Promise<T>,
): Promise<T> => {
  const requestHash = qtcHash(input);
  await lockCommercialCommand(tx, actor.companyId, key);
  await authorize();
  const prior = await replayCommercialCommandAfterLock<T>(tx, actor.companyId, key, {
    type,
    subjectId: subject,
    actorId: actor.employeeId,
    requestHash,
  });
  if (prior) return prior;
  const result = await work();
  await retainCommercialCommand(
    tx,
    actor.companyId,
    key,
    { type, subjectId: subject, actorId: actor.employeeId, requestHash },
    result,
  );
  return result;
};
