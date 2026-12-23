import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresCommercialRepository } from '../src/commercial-repositories.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';

describe('quote:create policy flow on PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof ownedCommercialGraph>>;
  let repository: PostgresCommercialRepository;
  beforeAll(async () => {
    fixture = await ownedCommercialGraph();
    repository = new PostgresCommercialRepository(fixture.db);
  }, 60_000);
  afterAll(async () => {
    await (fixture as typeof fixture | undefined)?.close();
  });

  it('derives policy economics from the pinned cost and issues a no-approval quote', async () => {
    const { db, context, graph } = fixture;
    const pin = (
      await db.query<{
        cost_decision_id: string;
        cost_total: string;
        currency: string;
        ctr_version_id: string;
        solution_revision_id: string;
        policy_version_id: string;
      }>(
        `SELECT d.id cost_decision_id,d.total::text cost_total,d.currency,r.ctr_version_id,
          r.id solution_revision_id,
          (SELECT id FROM sales_policy_versions WHERE tenant_id=d.tenant_id AND status='PUBLISHED' ORDER BY version DESC LIMIT 1) policy_version_id
         FROM cost_sheet_decisions d
         JOIN technical_solution_revisions r ON r.id=d.technical_solution_revision_id AND r.tenant_id=d.tenant_id
         JOIN technical_solutions s ON s.id=r.technical_solution_id AND s.tenant_id=r.tenant_id
         WHERE s.opportunity_id=$1 AND d.tenant_id=$2 ORDER BY d.evaluated_at DESC LIMIT 1`,
        [graph.opportunityId, context.actor.companyId],
      )
    ).rows[0];
    if (!pin?.policy_version_id) throw new Error('Synthetic published commercial pins missing');

    const input = {
      policyVersionId: pin.policy_version_id,
      costDecisionId: pin.cost_decision_id,
      discount: '0',
      lines: [{ quantity: '1', unitPrice: '1000000' }],
      idempotencyKey: `quote-policy-${randomUUID()}`,
    };
    const evaluation = await repository.evaluateQuotePolicy(
      input,
      context.actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    if (typeof evaluation.id !== 'string') throw new Error('Policy evaluation receipt missing');
    const evaluationId = evaluation.id;
    expect(evaluation).toMatchObject({ passed: true, approvalRequired: false });
    const saved = (
      await db.query<{ canonical_input: Record<string, unknown> }>(
        'SELECT canonical_input FROM sales_policy_evaluations WHERE tenant_id=$1 AND id=$2',
        [context.actor.companyId, evaluationId],
      )
    ).rows[0]?.canonical_input;
    expect(saved).toMatchObject({ marginBasisPoints: 3000, discountBasisPoints: 0 });

    const quote = await repository.createQuote(
      {
        quoteNumber: `QUOTE-MVP-${randomUUID()}`,
        opportunityId: graph.opportunityId,
        ctrVersionId: pin.ctr_version_id,
        technicalSolutionRevisionId: pin.solution_revision_id,
        costDecisionId: pin.cost_decision_id,
        policyVersionId: pin.policy_version_id,
        policyEvaluationId: evaluationId,
        currency: pin.currency,
        subtotal: '1000000',
        discount: '0',
        total: '1000000',
        costTotal: pin.cost_total,
        margin: '300000',
        marginBasisPoints: 3000,
        validUntil: '2099-06-30T23:59:59Z',
        lines: [
          {
            description: 'Synthetic quote line',
            quantity: '1',
            unitCode: 'EA',
            unitPrice: '1000000',
            total: '1000000',
          },
        ],
      },
      context.actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    if (typeof quote.id !== 'string') throw new Error('Quote revision receipt missing');
    const quoteId = quote.id;
    expect(quote).toMatchObject({ status: 'DRAFT', policyEvaluationId: evaluationId });
    expect(
      await repository.findIssuedQuoteCustomerPrint(quoteId, context.actor, ['COMPANY'], []),
    ).toBeNull();
    const issued = await repository.issueQuote(
      quoteId,
      `quote-issue-${randomUUID()}`,
      context.actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(issued).toMatchObject({ id: quoteId, status: 'ISSUED' });
    const print = await repository.findIssuedQuoteCustomerPrint(
      quoteId,
      context.actor,
      ['COMPANY'],
      [],
    );
    expect(print).toMatchObject({
      revision: 1,
      status: 'ISSUED',
      currency: 'CNY',
      fieldProject: false,
      total: '1000000',
      validUntil: '2099-06-30T23:59:59.000Z',
      lines: [
        {
          description: 'Synthetic quote line',
          unitCode: 'EA',
          quantity: '1',
          unitPrice: '1000000',
          total: '1000000',
        },
      ],
    });
    expect(JSON.stringify(print)).not.toMatch(
      /margin|cost|approval|snapshot|created_by|policy|700000/iu,
    );
    expect(
      await repository.findIssuedQuoteCustomerPrint(
        quoteId,
        fixture.otherContext.actor,
        ['COMPANY'],
        [],
      ),
    ).toBeNull();
    expect(
      await repository.findIssuedQuoteCustomerPrint(
        quoteId,
        { ...context.actor, employeeId: fixture.reviewerEmployee },
        ['SELF'],
        [],
      ),
    ).toBeNull();
  });
});
