import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresCommercialRepository } from '../src/commercial-repositories.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';

describe('legacy opportunity customer-link repair on PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof ownedCommercialGraph>>;
  let repository: PostgresCommercialRepository;
  let opportunityId: string;
  let customerId: string;
  let leadId: string;

  beforeAll(async () => {
    fixture = await ownedCommercialGraph();
    repository = new PostgresCommercialRepository(fixture.db);
    const { db, context, reviewerEmployee, teamId, graph } = fixture;
    const companyId = context.actor.companyId;
    customerId = graph.customerId;
    leadId = randomUUID();
    opportunityId = randomUUID();
    await db.query(
      "INSERT INTO leads(id,tenant_id,title,source,owner_id,owner_organization_id,created_by,updated_by) VALUES($1,$2,'Historical unlinked lead','MIGRATION',$3,$4,$3,$3)",
      [leadId, companyId, reviewerEmployee, teamId],
    );
    await db.query(
      "INSERT INTO opportunities(id,tenant_id,customer_id,lead_id,name,status,owner_id,owner_organization_id,value,currency,probability_basis_points,expected_close_date,created_by,updated_by) VALUES($1,$2,NULL,$3,'Legacy lead-only opportunity','OPEN',$4,$5,0,'CNY',0,'2099-12-31',$4,$4)",
      [opportunityId, companyId, leadId, reviewerEmployee, teamId],
    );
  }, 60_000);

  afterAll(async () => {
    await (fixture as typeof fixture | undefined)?.close();
  });

  it('links once, replays the same receipt, and writes auditable evidence', async () => {
    const { db, context, graph } = fixture;
    const input = {
      customerId,
      reason: 'Connect historical lead-only record to the verified customer before credit review',
      expectedVersion: 1,
      idempotencyKey: `legacy-opportunity-link-${randomUUID()}`,
    };
    const result = await repository.linkLegacyOpportunityCustomer(
      opportunityId,
      input,
      context.actor,
      ['COMPANY'],
      [],
      graph.opportunityId,
    );
    expect(result).toMatchObject({ id: opportunityId, customerId, leadId, version: 2 });
    await expect(
      repository.linkLegacyOpportunityCustomer(
        opportunityId,
        input,
        context.actor,
        ['COMPANY'],
        [],
        graph.opportunityId,
      ),
    ).resolves.toEqual(result);

    const stored = (
      await db.query<{ customer_id: string; version: number }>(
        'SELECT customer_id,version FROM opportunities WHERE tenant_id=$1 AND id=$2',
        [context.actor.companyId, opportunityId],
      )
    ).rows[0];
    expect(stored).toEqual({ customer_id: customerId, version: 2 });
    const evidence = await db.query<{ action: string; metadata: Record<string, unknown> }>(
      'SELECT action,metadata FROM audit_events WHERE organization_id=$1 AND target_id=$2 AND correlation_id=$3',
      [context.actor.companyId, opportunityId, graph.opportunityId],
    );
    expect(
      evidence.rows
        .filter((row) => row.action === 'opportunity.legacy_customer_linked')
        .map((row) => row.metadata),
    ).toContainEqual(expect.objectContaining({ leadId, customerId, reason: input.reason }));
  });

  it('rejects relinking with a different command key and scopes missing records to 404', async () => {
    const { context } = fixture;
    const base = {
      customerId,
      reason: 'Recorded legacy repair rationale',
      expectedVersion: 2,
      idempotencyKey: `legacy-opportunity-link-retry-${randomUUID()}`,
    };
    await expect(
      repository.linkLegacyOpportunityCustomer(
        opportunityId,
        base,
        context.actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      repository.linkLegacyOpportunityCustomer(
        opportunityId,
        { ...base, idempotencyKey: `denied-${randomUUID()}` },
        context.actor,
        [],
        [],
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});
