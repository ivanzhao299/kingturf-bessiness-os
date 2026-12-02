import { readFile } from 'node:fs/promises';
import type { Database } from '@kingturf/database';

const migration = new URL(
  '../../../../packages/database/migrations/0083_financial_credit_projection_guards.sql',
  import.meta.url,
);

export async function applyFinancialCreditGuardMigration(db: Database): Promise<void> {
  await db.query(await readFile(migration, 'utf8'));
}
