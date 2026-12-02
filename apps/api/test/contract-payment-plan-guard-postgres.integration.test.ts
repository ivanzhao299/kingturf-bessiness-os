import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PostgresQuoteToCashRepository } from '../src/qtc-repositories.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';

describe('signed payment plan guard on real PostgreSQL', () => {
  it('rejects missing or incomplete plans and accepts a schedule covering the signed total', async () => {
    const fixture = await ownedCommercialGraph({ stopAfterSignature: true });
    const { db, context, graph } = fixture;
    try {
      const original = (
        await db.query<{
          tenant_id: string;
          contract_id: string;
          quote_revision_id: string;
          quote_snapshot_id: string;
          customer_id: string;
          opportunity_id: string;
          currency: string;
          total: string;
        }>(
          `SELECT cr.tenant_id,cr.contract_id,cr.quote_revision_id,cr.quote_snapshot_id,
                c.customer_id,c.opportunity_id,qr.currency::text,qr.total::text
         FROM contract_revisions cr
         JOIN contracts c ON c.id=cr.contract_id AND c.tenant_id=cr.tenant_id
         JOIN quote_revisions qr ON qr.id=cr.quote_revision_id AND qr.tenant_id=cr.tenant_id
         WHERE cr.id=$1`,
          [graph.contractRevisionId],
        )
      ).rows[0];
      if (!original) throw new Error('Signed contract fixture is missing its quote revision');
      const revisionId = randomUUID();
      const correlationId = randomUUID();
      await db.query(
        `INSERT INTO contract_revisions(id,tenant_id,contract_id,revision,quote_revision_id,quote_snapshot_id,
          content,content_hash,actor_id,correlation_id,idempotency_key)
         VALUES($1,$2,$3,2,$4,$5,'{}',repeat('a',64),$6,$7,$8)`,
        [
          revisionId,
          original.tenant_id,
          original.contract_id,
          original.quote_revision_id,
          original.quote_snapshot_id,
          context.actor.employeeId,
          correlationId,
          randomUUID(),
        ],
      );
      await expect(
        db.query(
          `INSERT INTO contract_signature_evidence(tenant_id,contract_revision_id,provider,provider_receipt_id,
          payload,payload_hash,signed_at,actor_id,correlation_id,idempotency_key,payment_plan_version_id)
         VALUES($1,$2,'TEST','MISSING-PLAN','{}',repeat('b',64),now(),$3,$4,$5,NULL)`,
          [original.tenant_id, revisionId, context.actor.employeeId, randomUUID(), randomUUID()],
        ),
      ).rejects.toThrow(/new signature requires a complete payment plan/u);

      const planId = randomUUID();
      await db.query(
        `INSERT INTO contract_payment_plan_versions(id,tenant_id,contract_revision_id,version,quote_snapshot_id,currency,signed_total,created_by)
         VALUES($1,$2,$3,1,$4,$5,$6,$7)`,
        [
          planId,
          original.tenant_id,
          revisionId,
          original.quote_snapshot_id,
          original.currency,
          original.total,
          context.actor.employeeId,
        ],
      );
      await db.query(
        `INSERT INTO contract_payment_plan_stages(tenant_id,plan_version_id,stage_number,stage_code,currency,due_event,
          cumulative_kind,cumulative_ratio,cumulative_due_amount)
         VALUES($1,$2,1,'PREPAYMENT',$3,'ORDER_RELEASE','RATIO',0,0),
               ($1,$2,2,'FINAL',$3,'SHIPMENT','RATIO',0.95,ceil($4::numeric*0.95*1000000)/1000000)`,
        [original.tenant_id, planId, original.currency, original.total],
      );
      await expect(
        db.query(
          `INSERT INTO contract_signature_evidence(tenant_id,contract_revision_id,provider,provider_receipt_id,
          payload,payload_hash,signed_at,actor_id,correlation_id,idempotency_key,payment_plan_version_id)
         VALUES($1,$2,'TEST','INCOMPLETE-PLAN','{}',repeat('c',64),now(),$3,$4,$5,$6)`,
          [
            original.tenant_id,
            revisionId,
            context.actor.employeeId,
            randomUUID(),
            randomUUID(),
            planId,
          ],
        ),
      ).rejects.toThrow(/payment plan covering the signed total/u);
      await db.query(
        `INSERT INTO contract_payment_plan_stages(tenant_id,plan_version_id,stage_number,stage_code,currency,due_event,
          cumulative_kind,cumulative_ratio,cumulative_due_amount)
         VALUES($1,$2,3,'BALANCE',$3,'SHIPMENT','RATIO',1,$4)`,
        [original.tenant_id, planId, original.currency, original.total],
      );
      const signed = await db.query<{ id: string }>(
        `INSERT INTO contract_signature_evidence(tenant_id,contract_revision_id,provider,provider_receipt_id,
          payload,payload_hash,signed_at,actor_id,correlation_id,idempotency_key,payment_plan_version_id)
         VALUES($1,$2,'TEST','COMPLETE-PLAN','{}',repeat('d',64),now(),$3,$4,$5,$6) RETURNING id`,
        [
          original.tenant_id,
          revisionId,
          context.actor.employeeId,
          randomUUID(),
          randomUUID(),
          planId,
        ],
      );
      expect(signed.rows).toHaveLength(1);

      const supplementRevisionId = randomUUID();
      await db.query(
        `INSERT INTO contract_revisions(id,tenant_id,contract_id,revision,quote_revision_id,quote_snapshot_id,
          content,content_hash,actor_id,correlation_id,idempotency_key)
         VALUES($1,$2,$3,3,$4,$5,'{}',repeat('e',64),$6,$7,$8)`,
        [
          supplementRevisionId,
          original.tenant_id,
          original.contract_id,
          original.quote_revision_id,
          original.quote_snapshot_id,
          context.actor.employeeId,
          randomUUID(),
          randomUUID(),
        ],
      );
      const supplement = await new PostgresQuoteToCashRepository(db).addContractPaymentPlan(
        supplementRevisionId,
        [
          {
            stageCode: 'PREPAYMENT',
            dueEvent: 'ORDER_RELEASE',
            dueAt: null,
            cumulativeKind: 'RATIO',
            cumulativeRatio: '0',
            cumulativeFixedAmount: null,
          },
          {
            stageCode: 'FINAL',
            dueEvent: 'SHIPMENT',
            dueAt: null,
            cumulativeKind: 'RATIO',
            cumulativeRatio: '1',
            cumulativeFixedAmount: null,
          },
        ],
        randomUUID(),
        context,
        randomUUID(),
      );
      expect(supplement).toMatchObject({
        contractRevisionId: supplementRevisionId,
        version: 1,
        status: 'DRAFT',
      });
    } finally {
      await fixture.close();
    }
  }, 60_000);
});
