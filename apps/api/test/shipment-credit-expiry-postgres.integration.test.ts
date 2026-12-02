import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';

describe('shipment credit expiry boundary on real PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof ownedCommercialGraph>> | undefined;

  beforeEach(async () => {
    fixture = await ownedCommercialGraph();
  }, 30_000);

  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
  });

  it('allows the exact immutable decision immediately before expiry and rejects at and after expiry', async () => {
    if (!fixture) throw new Error('Owned credit expiry fixture missing');
    const { db, graph, context } = fixture;
    const decision = await db.query<{ valid_until: Date; effective_status: string }>(
      `SELECT d.valid_until,c.effective_status FROM sales_orders o
       JOIN credit_decisions d ON d.tenant_id=o.tenant_id AND d.id=o.credit_decision_id
       JOIN effective_credit_decisions c ON c.tenant_id=d.tenant_id AND c.id=d.id
       WHERE o.tenant_id=$1 AND o.id=$2`,
      [context.actor.companyId, graph.orderId],
    );
    expect(decision.rows).toHaveLength(1);
    expect(decision.rows[0]?.effective_status).toBe('APPROVED');
    const validUntil = decision.rows[0]?.valid_until;
    expect(validUntil).toBeInstanceOf(Date);
    const boundaries = await db.query<{
      just_before: boolean;
      exact: boolean;
      just_after: boolean;
      effective_status: string;
    }>(
      `SELECT shipment_credit_is_current(true,$1::timestamptz,$1::timestamptz-interval '1 microsecond') AS just_before,
              shipment_credit_is_current(true,$1::timestamptz,$1::timestamptz) AS exact,
              shipment_credit_is_current(true,$1::timestamptz,$1::timestamptz+interval '1 microsecond') AS just_after,
              $2::text AS effective_status`,
      [validUntil, decision.rows[0]?.effective_status],
    );
    expect(boundaries.rows[0]).toEqual({
      just_before: true,
      exact: false,
      just_after: false,
      effective_status: decision.rows[0]?.effective_status,
    });
  });
});
