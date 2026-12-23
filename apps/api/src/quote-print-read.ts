import { DomainError, type Actor, type ScopeAnchor } from '@kingturf/domain';
import type { SqlClient } from '@kingturf/database';
import type { DataScope, JsonObject } from '@kingturf/types';
import { recordScopeSql } from './scope-sql.ts';

export type QuoteCustomerPrintLine = Readonly<{
  description: string;
  quantity: string;
  unitCode: string;
  unitPrice: string;
  total: string;
}>;

export type QuoteCustomerPrint = Readonly<{
  quoteNumber: string;
  revision: number;
  status: 'ISSUED';
  issuedAt: string;
  validUntil: string;
  currency: string;
  subtotal: string;
  discount: string;
  total: string;
  lines: readonly QuoteCustomerPrintLine[];
  fieldProject: boolean;
}>;

const text = (value: unknown): string | null => {
  if (typeof value === 'string' && value.trim() !== '') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
};

const timestamp = (value: unknown): string | null => {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
};

const positiveInteger = (value: unknown): number | null => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return null;
  return value;
};

const object = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export function projectIssuedQuoteForCustomer(
  snapshotValue: unknown,
  quoteNumberValue: unknown,
  expected: Readonly<{ revisionId: string; quoteId: string; revision: number }>,
): QuoteCustomerPrint | null {
  const snapshot = object(snapshotValue);
  const quoteNumber = text(quoteNumberValue);
  if (
    !snapshot ||
    quoteNumber === null ||
    snapshot.status !== 'ISSUED' ||
    snapshot.id !== expected.revisionId ||
    snapshot.quote_id !== expected.quoteId ||
    snapshot.revision !== expected.revision
  )
    return null;
  const revision = positiveInteger(snapshot.revision);
  const issuedAt = timestamp(snapshot.issued_at ?? snapshot.issuedAt);
  const validUntil = timestamp(snapshot.valid_until ?? snapshot.validUntil);
  const currency = text(snapshot.currency);
  const subtotal = text(snapshot.subtotal);
  const discount = text(snapshot.discount);
  const total = text(snapshot.total);
  if (
    revision === null ||
    issuedAt === null ||
    validUntil === null ||
    currency === null ||
    subtotal === null ||
    discount === null ||
    total === null ||
    !Array.isArray(snapshot.lines) ||
    snapshot.lines.length === 0
  )
    return null;
  const lines: QuoteCustomerPrintLine[] = [];
  for (const value of snapshot.lines) {
    const line = object(value);
    if (!line) return null;
    const description = text(line.description);
    const quantity = text(line.quantity);
    const unitCode = text(line.unit_code ?? line.unitCode);
    const unitPrice = text(line.unit_price ?? line.unitPrice);
    const lineTotal = text(line.total);
    if (
      description === null ||
      quantity === null ||
      unitCode === null ||
      unitPrice === null ||
      lineTotal === null
    )
      return null;
    lines.push({ description, quantity, unitCode, unitPrice, total: lineTotal });
  }
  return {
    quoteNumber,
    revision,
    status: 'ISSUED',
    issuedAt,
    validUntil,
    currency,
    subtotal,
    discount,
    total,
    lines,
    fieldProject: snapshot.fieldProject !== undefined && snapshot.fieldProject !== false,
  };
}

export async function findIssuedQuoteCustomerPrint(
  db: SqlClient,
  revisionId: string,
  actor: Actor,
  scopes: readonly DataScope[],
  anchors: readonly ScopeAnchor[],
): Promise<QuoteCustomerPrint | null> {
  const secured = recordScopeSql(scopes, anchors, actor, 'o', 3);
  const { rows } = await db.query<{
    snapshot: JsonObject;
    quote_number: string;
    revision_id: string;
    quote_id: string;
    revision: number;
  }>(
    "SELECT s.snapshot,q.quote_number,r.id AS revision_id,q.id AS quote_id,r.revision FROM quote_revisions r JOIN quotes q ON q.id=r.quote_id AND q.tenant_id=r.tenant_id JOIN opportunities o ON o.id=q.opportunity_id AND o.tenant_id=q.tenant_id JOIN quote_issued_snapshots s ON s.quote_revision_id=r.id AND s.tenant_id=r.tenant_id WHERE r.id=$1 AND r.tenant_id=$2 AND r.status='ISSUED' AND q.deleted_at IS NULL AND o.deleted_at IS NULL AND " +
      secured.sql,
    [revisionId, actor.companyId, ...secured.values],
  );
  const row = rows[0];
  if (!row) return null;
  const projection = projectIssuedQuoteForCustomer(row.snapshot, row.quote_number, {
    revisionId: row.revision_id,
    quoteId: row.quote_id,
    revision: row.revision,
  });
  if (!projection) throw new DomainError('conflict', '签发快照缺少客户报价必需字段，无法打印');
  return projection;
}
