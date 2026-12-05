import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { migrate, migrationsDirectory, migrationStatus } from '@kingturf/database';
import { expect, it } from 'vitest';
import { PostgresCommissionRepository } from '../src/commission-repositories.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';

it('upgrades the 0092 prefix with immutable historical commission rows and ledger entries', async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'commission-period-prefix-'));
  try {
    await cp(migrationsDirectory, prefix, {
      recursive: true,
      filter: (path) => !path.endsWith('.sql') || Number(basename(path).slice(0, 4)) <= 92,
    });
    const fixture = await ownedCommercialGraph({
      migrationDirectory: prefix,
      skipCommissionAccrual: true,
    });
    try {
      const { db, context, graph } = fixture;
      const { companyId, employeeId } = context.actor;
      const repository = new PostgresCommissionRepository(db);
      const policy = await repository.createPolicy(
        {
          code: 'HISTORICAL',
          name: 'Historical commission',
          applicability: { currency: 'CNY' },
          baseRateBasisPoints: 300,
          minimumMarginBasisPoints: 0,
          releaseCollectionBasisPoints: 0,
          effectiveAt: '2026-01-01T00:00:00Z',
          rules: [],
          publish: true,
        },
        context,
        randomUUID(),
      );
      const historicalCase = randomUUID();
      await db.query(
        `INSERT INTO commission_cases(id,tenant_id,sales_order_id,beneficiary_employee_id,policy_version_id,accounting_period,currency,eligible_revenue,margin_amount,margin_basis_points,collected_amount,collection_basis_points,commission_amount,canonical_input,calculation_trace,canonical_hash,actor_id,correlation_id,idempotency_key,created_at)
         VALUES($1,$2,$3,$4,$5,'2026-07','CNY',1000,500,5000,400,4000,30,'{}','[]',$6,$4,$7,'legacy-case','2026-08-02T00:00:00Z')`,
        [
          historicalCase,
          companyId,
          graph.orderId,
          employeeId,
          policy.id,
          'a'.repeat(64),
          randomUUID(),
        ],
      );
      await db.query(
        `INSERT INTO commission_ledger_entries(tenant_id,commission_case_id,sequence,state,amount,reason,evidence,canonical_hash,actor_id,correlation_id,idempotency_key)
         VALUES ($1,$2,1,'ACCRUED',30,'Historical accrual','{}',$4,$3,$5,'legacy-accrual'),
                ($1,$2,2,'RELEASED',0,'Historical release','{}',$4,$3,$6,'legacy-release'),
                ($1,$2,3,'PAID',30,'Historical payment','{}',$4,$3,$7,'legacy-payment')`,
        [
          companyId,
          historicalCase,
          employeeId,
          'b'.repeat(64),
          randomUUID(),
          randomUUID(),
          randomUUID(),
        ],
      );
      const historical = () =>
        db.query(
          `SELECT to_jsonb(c) - ARRAY['posting_period','supplement_adjustment_id'] AS original,
         (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.sequence) FROM commission_ledger_entries e
          WHERE e.tenant_id=c.tenant_id AND e.commission_case_id=c.id) AS ledger
         FROM commission_cases c WHERE c.tenant_id=$1 AND c.id=$2`,
          [companyId, historicalCase],
        );
      const before = await historical();
      expect(before.rows).toHaveLength(1);
      await migrate(db);
      const after = await historical();
      expect(after.rows).toEqual(before.rows);
      const view = await db.query(
        'SELECT posting_period,supplement_adjustment_id,effective_state,paid_amount::text FROM effective_commission_cases WHERE tenant_id=$1 AND id=$2',
        [companyId, historicalCase],
      );
      expect(view.rows).toEqual([
        {
          posting_period: '2026-07',
          supplement_adjustment_id: null,
          effective_state: 'PAID',
          paid_amount: '30.000000',
        },
      ]);
      const status = await migrationStatus(db);
      const migrations = (await readdir(migrationsDirectory))
        .filter((name) => /^\d+.*\.sql$/u.test(name))
        .sort();
      expect(status.map((item) => item.name)).toEqual(migrations);
      expect(status.every((item) => item.state === 'applied')).toBe(true);
      await expect(
        db.query("UPDATE commission_cases SET posting_period='2026-08' WHERE id=$1", [
          historicalCase,
        ]),
      ).rejects.toThrow(/commission evidence is immutable/u);
      await expect(
        db.query('DELETE FROM commission_ledger_entries WHERE commission_case_id=$1', [
          historicalCase,
        ]),
      ).rejects.toThrow(/commission evidence is immutable/u);
    } finally {
      await fixture.close();
    }
  } finally {
    await rm(prefix, { recursive: true, force: true });
  }
}, 60_000);
