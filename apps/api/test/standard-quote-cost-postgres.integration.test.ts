import { createHash, randomUUID } from 'node:crypto';
import { canonicalize } from '@kingturf/domain';
import { retainCommercialCommand } from '../src/command-results.ts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresCommercialRepository } from '../src/commercial-repositories.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';

describe('P1 standard quote matrix cost on PostgreSQL', () => {
  const identifier = (value: Record<string, unknown>, key = 'id'): string => {
    const candidate = value[key];
    if (typeof candidate !== 'string') throw new Error(`Missing ${key}`);
    return candidate;
  };
  let fixture: Awaited<ReturnType<typeof ownedCommercialGraph>>;
  let repository: PostgresCommercialRepository;
  beforeAll(async () => {
    fixture = await ownedCommercialGraph({ stopAfterSignature: true, skipCommissionAccrual: true });
    repository = new PostgresCommercialRepository(fixture.db);
  }, 60_000);
  afterAll(async () => {
    await (fixture as typeof fixture | undefined)?.close();
  });

  it('freezes a 1,000 m² matrix as order cost, validates policy lines and signs the same snapshot', async () => {
    const { db, context, graph } = fixture;
    const actor = context.actor;
    const pin = (
      await db.query<{
        model_version_id: string;
        ctr_version_id: string;
        solution_revision_id: string;
        policy_version_id: string;
      }>(
        `SELECT d.cost_model_version_id AS model_version_id,r.ctr_version_id,
          r.id AS solution_revision_id,
          (SELECT id FROM sales_policy_versions WHERE tenant_id=d.tenant_id AND status='PUBLISHED' ORDER BY version DESC LIMIT 1) AS policy_version_id
         FROM cost_sheet_decisions d
         JOIN technical_solution_revisions r ON r.id=d.technical_solution_revision_id AND r.tenant_id=d.tenant_id
         JOIN technical_solutions s ON s.id=r.technical_solution_id AND s.tenant_id=r.tenant_id
         WHERE s.opportunity_id=$1 AND d.tenant_id=$2 ORDER BY d.evaluated_at DESC LIMIT 1`,
        [graph.opportunityId, actor.companyId],
      )
    ).rows[0];
    if (!pin?.policy_version_id) throw new Error('Synthetic commercial graph pins missing');

    const matrix = await repository.createCostMatrix(
      {
        code: `P1-${randomUUID()}`,
        name: '1000 square metre standard quote acceptance',
        productSpecification: { costBasis: 'M2' },
        currency: 'CNY',
        defaultTaxRate: '0.13',
      },
      actor,
      ['COMPANY'],
      randomUUID(),
    );
    await repository.addCostMatrixFactor(
      identifier(matrix),
      {
        factorCode: 'TURF',
        factorName: 'Synthetic turf',
        category: 'DIRECT_MATERIAL',
        sourceType: 'MARKET_REFERENCE',
        quantity: '1',
        unitCode: 'M2',
        manualUnitPriceTaxInclusive: '45.2',
        taxRate: '0.13',
        priceSourceName: 'Synthetic fixed acceptance input',
        priceSourceReference: `P1-${randomUUID()}`,
        priceEffectiveAt: '2026-12-23',
        adjustable: true,
        sortOrder: 1,
      },
      actor,
      ['COMPANY'],
      randomUUID(),
    );
    const calculation = await repository.calculateCostMatrix(
      identifier(matrix),
      'TAX_EXCLUSIVE',
      `matrix-${randomUUID()}`,
      actor,
      ['COMPANY'],
      randomUUID(),
    );
    expect(calculation).toMatchObject({ totalCost: '40.000000' });

    const decisionKey = `decision-${randomUUID()}`;
    const decisionInput = {
      technicalSolutionRevisionId: pin.solution_revision_id,
      modelVersionId: pin.model_version_id,
      costBasis: 'PER_M2' as const,
      turfArea: '1000',
      idempotencyKey: decisionKey,
    };
    const cost = await repository.createQuoteCostDecisionFromMatrix(
      identifier(calculation),
      decisionInput,
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(cost).toMatchObject({ costBasis: 'ORDER_TOTAL', turfArea: '1000', total: '40000' });
    const replayedCost = await repository.createQuoteCostDecisionFromMatrix(
      identifier(calculation),
      decisionInput,
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(replayedCost).toEqual(cost);

    const line = { description: '人造草坪系统', quantity: '1000', unitCode: 'M2', unitPrice: '70' };
    const policyInput = {
      policyVersionId: pin.policy_version_id,
      costDecisionId: identifier(cost, 'costDecisionId'),
      discount: '0',
      lines: [line],
      idempotencyKey: `policy-${randomUUID()}`,
    };
    await expect(
      repository.evaluateQuotePolicy(
        {
          ...policyInput,
          idempotencyKey: `bad-quantity-${randomUUID()}`,
          lines: [{ ...line, quantity: '1', unitPrice: '70000' }],
        },
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      repository.evaluateQuotePolicy(
        {
          ...policyInput,
          idempotencyKey: `bad-unit-${randomUUID()}`,
          lines: [{ ...line, unitCode: 'EA' }],
        },
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      repository.evaluatePolicy(
        {
          policyVersionId: pin.policy_version_id,
          costDecisionId: identifier(cost, 'costDecisionId'),
          context: { marginBasisPoints: 4285, discountBasisPoints: 0 },
          idempotencyKey: `generic-policy-${randomUUID()}`,
        },
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });

    const evaluation = await repository.evaluateQuotePolicy(
      policyInput,
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(evaluation).toMatchObject({ passed: true, approvalRequired: false });
    expect(evaluation).toHaveProperty('id');
    expect(
      await repository.evaluateQuotePolicy(policyInput, actor, ['COMPANY'], [], randomUUID()),
    ).toEqual(evaluation);
    await expect(
      repository.evaluateQuotePolicy(
        { ...policyInput, lines: [{ ...line, unitCode: 'EA' }] },
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    const draft = {
      quoteNumber: `QUOTE-P1-${randomUUID()}`,
      opportunityId: graph.opportunityId,
      ctrVersionId: pin.ctr_version_id,
      technicalSolutionRevisionId: pin.solution_revision_id,
      costDecisionId: identifier(cost, 'costDecisionId'),
      policyVersionId: pin.policy_version_id,
      policyEvaluationId: identifier(evaluation),
      currency: 'CNY',
      subtotal: '70000',
      discount: '0',
      total: '70000',
      costTotal: '40000',
      margin: '30000',
      marginBasisPoints: 4285,
      validUntil: '2099-06-30T23:59:59Z',
      lines: [{ ...line, total: '70000' }],
    };
    // Neither change moves the truncated 4285 / 0 basis points.
    for (const changed of [
      { ...draft, discount: '0.01', total: '69999.99', margin: '29999.99' },
      {
        ...draft,
        subtotal: '70000.01',
        total: '70000.01',
        margin: '30000.01',
        lines: [{ ...line, unitPrice: '70.00001', total: '70000.01' }],
      },
    ]) {
      await expect(
        repository.createQuote(changed, actor, ['COMPANY'], [], randomUUID()),
      ).rejects.toThrow('请重新评估销售政策');
    }
    const quote = await repository.createQuote(draft, actor, ['COMPANY'], [], randomUUID());
    expect(quote).toMatchObject({
      status: 'DRAFT',
      costTotal: '40000.000000',
      total: '70000.000000',
      margin: '30000.000000',
      marginBasisPoints: 4285,
    });
    const issued = await repository.issueQuote(
      identifier(quote),
      `issue-${randomUUID()}`,
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(issued).toMatchObject({ id: quote.id, status: 'ISSUED' });
    const print = await repository.findIssuedQuoteCustomerPrint(
      identifier(quote),
      actor,
      ['COMPANY'],
      [],
    );
    expect(print).toMatchObject({
      status: 'ISSUED',
      total: '70000',
      lines: [
        {
          description: '人造草坪系统',
          quantity: '1000',
          unitCode: 'M2',
          unitPrice: '70',
          total: '70000',
        },
      ],
    });
    expect(JSON.stringify(print)).not.toMatch(/margin|costTotal|approval/iu);
    const legacy = await repository.calculateCostMatrix(
      identifier(matrix),
      'TAX_EXCLUSIVE',
      randomUUID(),
      actor,
      ['COMPANY'],
      randomUUID(),
    );
    const oldRequest = {
      technicalSolutionRevisionId: pin.solution_revision_id,
      modelVersionId: pin.model_version_id,
      idempotencyKey: randomUUID(),
    };
    await expect(
      repository.createQuoteCostDecisionFromMatrix(
        identifier(legacy),
        oldRequest,
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    // Old decisions had both the FK and the matrix source but no frozen sales scope.
    const oldId = randomUUID();
    await db.query(
      `INSERT INTO cost_sheet_decisions(id,tenant_id,cost_model_version_id,technical_solution_revision_id,
         input_hash,canonical_input,currency,subtotal,total,trace,evaluated_by,idempotency_key)
       VALUES($1,$2,$3,$4,$5,$6,'CNY',40,40,'[]'::jsonb,$7,$8)`,
      [
        oldId,
        actor.companyId,
        pin.model_version_id,
        pin.solution_revision_id,
        'a'.repeat(64),
        {
          context: {
            sourceType: 'SPECIFICATION_MATRIX',
            costMatrixCalculationId: identifier(legacy),
          },
        },
        actor.employeeId,
        oldRequest.idempotencyKey,
      ],
    );
    await db.query(
      `UPDATE cost_matrix_calculations SET technical_solution_revision_id=$3,cost_model_version_id=$4,
       cost_decision_id=$5 WHERE id=$1 AND tenant_id=$2`,
      [identifier(legacy), actor.companyId, pin.solution_revision_id, pin.model_version_id, oldId],
    );
    const oldReceipt = { id: oldId, costDecisionId: oldId, total: '40' };
    await retainCommercialCommand(
      db,
      actor.companyId,
      oldRequest.idempotencyKey,
      {
        type: 'MATRIX_QUOTE_COST_DECISION',
        subjectId: identifier(legacy),
        actorId: actor.employeeId,
        requestHash: createHash('sha256').update(canonicalize(oldRequest)).digest('hex'),
      },
      oldReceipt,
    );
    expect(
      await repository.createQuoteCostDecisionFromMatrix(
        identifier(legacy),
        oldRequest,
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).toEqual(oldReceipt);
    await expect(
      repository.evaluateQuotePolicy(
        { ...policyInput, costDecisionId: oldId, idempotencyKey: randomUUID() },
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toThrow('冻结整单范围不一致');
    await expect(
      repository.createQuote(
        {
          ...draft,
          quoteId: identifier(quote, 'quoteId'),
          costDecisionId: oldId,
          validUntil: '2099-12-31T23:59:59Z',
        },
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toThrow('冻结整单范围不一致');
    const versions = await db.query(
      'SELECT revision FROM quote_revisions WHERE tenant_id=$1 AND quote_id=$2',
      [actor.companyId, quote.quoteId],
    );
    expect(versions.rows).toEqual([{ revision: 1 }]);
    expect(
      await repository.findIssuedQuoteCustomerPrint(identifier(quote), actor, ['COMPANY'], []),
    ).toEqual(print);
  });
});
