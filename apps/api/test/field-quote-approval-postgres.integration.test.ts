import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDecimal, calculateBasisPoints, multiplyDecimal } from '@kingturf/domain';
import { FIELD_QUOTE_PILOT_EMPLOYEES } from '@kingturf/types';
import { PostgresCommercialRepository } from '../src/commercial-repositories.js';
import { PostgresQuoteApprovalTaskRepository } from '../src/quote-approval-task-repositories.js';
import { PostgresTenantSettingsRepository } from '../src/tenant-settings-repositories.js';
import { fieldProjectScope } from '../src/field-project-cost.js';
import { q01Prices, q01Project } from './fixtures/field-samples.js';
import { ownedCommercialGraph } from './fixtures/owned-commercial-graph.js';

function identifier(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Synthetic PostgreSQL identifier missing');
  return value;
}

describe('field quote approval separation on PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof ownedCommercialGraph>>;
  let repository: PostgresCommercialRepository;
  beforeAll(async () => {
    fixture = await ownedCommercialGraph({ stopAfterSignature: true });
    repository = new PostgresCommercialRepository(fixture.db);
  }, 60_000);
  afterAll(async () => {
    await (fixture as typeof fixture | undefined)?.close();
  });

  it('requires independent approval for new and legacy field quote revisions', async () => {
    const { db, context, graph, reviewerEmployee, teamId } = fixture;
    const creator = context.actor;
    const issuer = randomUUID();
    await db.query(
      'INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,$4,$5,$6)',
      [
        issuer,
        creator.companyId,
        teamId,
        `P1-${issuer.slice(0, 8)}`,
        'Synthetic issuer',
        `${issuer}@owned.test`,
      ],
    );
    const settings = new PostgresTenantSettingsRepository(db);
    const pilot = [creator.employeeId, reviewerEmployee, issuer].join(',');
    const setting = await settings.put({
      tenantId: creator.companyId,
      key: FIELD_QUOTE_PILOT_EMPLOYEES,
      value: pilot,
      idempotencyKey: randomUUID(),
      actor: creator,
      correlationId: randomUUID(),
    });
    await settings.publish({
      tenantId: creator.companyId,
      key: FIELD_QUOTE_PILOT_EMPLOYEES,
      expectedVersion: setting.version,
      idempotencyKey: randomUUID(),
      actor: creator,
      correlationId: randomUUID(),
    });
    const pins = (
      await db.query<{
        ctr_version_id: string;
        policy_version_id: string;
        technical_solution_id: string;
        cost_model_version_id: string;
      }>(
        `SELECT r.ctr_version_id,r.sales_policy_version_id policy_version_id,
          r.cost_decision_id,d.cost_model_version_id
         FROM quote_revisions r
         JOIN cost_sheet_decisions d ON d.id=r.cost_decision_id AND d.tenant_id=r.tenant_id
         WHERE r.id=$1 AND r.tenant_id=$2`,
        [graph.quoteRevisionId, creator.companyId],
      )
    ).rows[0];
    if (!pins) throw new Error('Synthetic commercial pins missing');
    const solution = await repository.createTechnicalSolution(
      {
        opportunityId: graph.opportunityId,
        code: `FIELD-P1-${randomUUID()}`,
        ctrVersionId: pins.ctr_version_id,
        specification: { fieldProject: q01Project },
        assumptions: [],
        final: true,
      },
      creator,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    const cost = await repository.evaluateCost(
      {
        modelVersionId: pins.cost_model_version_id,
        technicalSolutionRevisionId: identifier(solution.id),
        currency: 'CNY',
        lines: [],
        context: {},
        projectPrices: q01Prices,
        idempotencyKey: randomUUID(),
      },
      creator,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    const scope = fieldProjectScope(q01Project);
    const lines = scope.lines.map((line) => ({
      description: line.description,
      quantity: line.quantity,
      unitCode: line.unitCode,
      unitPrice: '100',
      total: multiplyDecimal(line.quantity, '100'),
    }));
    const subtotal = lines.reduce((sum, line) => addDecimal(sum, line.total), '0');
    const total = subtotal;
    const costTotal = identifier(cost.total);
    const margin = addDecimal(total, `-${costTotal}`);
    const marginBasisPoints = calculateBasisPoints(margin, total);
    const modernEvaluation = await repository.evaluateQuotePolicy(
      {
        policyVersionId: pins.policy_version_id,
        costDecisionId: identifier(cost.id),
        discount: '0',
        lines: lines.map(({ description, quantity, unitCode, unitPrice }) => ({
          description,
          quantity,
          unitCode,
          unitPrice,
        })),
        idempotencyKey: randomUUID(),
      },
      creator,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(modernEvaluation).toMatchObject({ passed: true, approvalRequired: true });

    const veto = await repository.createDefinition(
      'policy',
      {
        code: 'FIELD-VETO',
        name: 'Synthetic policy refusal',
        publish: true,
        rules: [
          {
            when: { op: 'literal', value: true },
            effect: { passed: false, approvalRequired: false },
            reason: 'Refused by policy',
          },
        ],
      },
      creator,
      ['COMPANY'],
      randomUUID(),
    );
    const denied = await repository.evaluateQuotePolicy(
      {
        policyVersionId: identifier(veto.id),
        costDecisionId: identifier(cost.id),
        discount: '0',
        lines,
        idempotencyKey: randomUUID(),
      },
      creator,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(denied).toMatchObject({ passed: false, approvalRequired: true });
    expect(denied.reasons).toContain('Refused by policy');

    // Represent a persisted pre-fix policy result so old drafts remain actionable.
    const legacyEvaluationId = randomUUID();
    await db.query(
      `INSERT INTO sales_policy_evaluations(
        id,tenant_id,sales_policy_version_id,cost_decision_id,input_hash,canonical_input,
        passed,approval_required,reasons,trace,evaluated_by,idempotency_key)
       VALUES($1,$2,$3,$4,$5,$6,true,false,'[]'::jsonb,'[]'::jsonb,$7,$8)`,
      [
        legacyEvaluationId,
        creator.companyId,
        pins.policy_version_id,
        cost.id,
        '0'.repeat(64),
        { marginBasisPoints, discountBasisPoints: 0 },
        creator.employeeId,
        randomUUID(),
      ],
    );
    const draft = {
      fieldProject: true as const,
      quoteNumber: `FIELD-P1-${randomUUID()}`,
      opportunityId: graph.opportunityId,
      ctrVersionId: pins.ctr_version_id,
      technicalSolutionRevisionId: identifier(solution.id),
      costDecisionId: identifier(cost.id),
      policyVersionId: pins.policy_version_id,
      policyEvaluationId: legacyEvaluationId,
      currency: 'CNY',
      subtotal,
      discount: '0',
      total,
      costTotal,
      margin,
      marginBasisPoints,
      validUntil: '2099-06-30T23:59:59Z',
      lines,
    };
    await expect(
      repository.createQuote(
        {
          ...draft,
          policyVersionId: identifier(veto.id),
          policyEvaluationId: identifier(denied.id),
        },
        creator,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const quote = await repository.createQuote(draft, creator, ['COMPANY'], [], randomUUID());
    const revisionId = identifier(quote.id);
    expect(quote.status).toBe('DRAFT');
    expect(await repository.findQuoteRevision(revisionId, creator, ['COMPANY'], [])).toMatchObject({
      approvalRequired: true,
    });
    const tasks = await new PostgresQuoteApprovalTaskRepository(db).list(creator, ['COMPANY'], [], {
      limit: 50,
      view: 'detail',
      searchFields: ['id', 'quoteNumber'],
    });
    const summary = tasks.items.find((item) => item.id === revisionId);
    expect(summary).toBeDefined();
    expect(Object.keys(summary ?? {}).sort()).toEqual(['id', 'quoteNumber', 'revision', 'status']);
    const details = await new PostgresQuoteApprovalTaskRepository(db).list(
      creator,
      ['COMPANY'],
      [],
      {
        limit: 50,
        view: 'detail',
        readScopes: ['COMPANY'],
        searchFields: ['id', 'quoteNumber'],
      },
    );
    expect(details.items.find((item) => item.id === revisionId)).toMatchObject({
      approvalRequired: true,
      status: 'DRAFT',
    });
    await expect(
      repository.issueQuote(revisionId, randomUUID(), creator, ['COMPANY'], [], randomUUID()),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      repository.approveQuote(
        revisionId,
        'APPROVED',
        'self approval attempt',
        randomUUID(),
        creator,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    const approvalKey = randomUUID();
    const approved = await repository.approveQuote(
      revisionId,
      'APPROVED',
      'Independent approval',
      approvalKey,
      { companyId: creator.companyId, employeeId: reviewerEmployee },
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(approved.status).toBe('APPROVED');
    expect(
      await repository.approveQuote(
        revisionId,
        'APPROVED',
        'Independent approval',
        approvalKey,
        { companyId: creator.companyId, employeeId: reviewerEmployee },
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).toEqual(approved);
    await expect(
      repository.issueQuote(
        revisionId,
        randomUUID(),
        { companyId: creator.companyId, employeeId: reviewerEmployee },
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      repository.issueQuote(revisionId, randomUUID(), creator, ['COMPANY'], [], randomUUID()),
    ).rejects.toMatchObject({ code: 'forbidden' });
    const issueKey = randomUUID();
    const issueCorrelation = randomUUID();
    const issue = () =>
      repository.issueQuote(
        revisionId,
        issueKey,
        { companyId: creator.companyId, employeeId: issuer },
        ['COMPANY'],
        [],
        issueCorrelation,
      );
    const [issued, concurrent] = await Promise.all([issue(), issue()]);
    expect(issued.status).toBe('ISSUED');
    expect(concurrent).toEqual(issued);
    expect(await issue()).toEqual(issued);
    const events = await db.query(
      'SELECT (SELECT count(*)::int FROM audit_events WHERE correlation_id=$1) AS audits, (SELECT count(*)::int FROM domain_event_outbox WHERE correlation_id=$1) AS events',
      [issueCorrelation],
    );
    expect(events.rows).toEqual([{ audits: 1, events: 1 }]);
    const stored = (
      await db.query<{
        created_by: string;
        approver_id: string;
        issued_by: string;
        approval_required: boolean;
      }>(
        `SELECT r.created_by,a.approver_id,s.issued_by,p.approval_required
         FROM quote_revisions r
         JOIN quote_approvals a ON a.quote_revision_id=r.id AND a.tenant_id=r.tenant_id
         JOIN quote_issued_snapshots s ON s.quote_revision_id=r.id AND s.tenant_id=r.tenant_id
         JOIN sales_policy_evaluations p ON p.id=r.sales_policy_evaluation_id AND p.tenant_id=r.tenant_id
         WHERE r.id=$1 AND r.tenant_id=$2`,
        [revisionId, creator.companyId],
      )
    ).rows[0];
    expect(stored).toEqual({
      created_by: creator.employeeId,
      approver_id: reviewerEmployee,
      issued_by: issuer,
      approval_required: false,
    });
    const print = await repository.findIssuedQuoteCustomerPrint(
      revisionId,
      creator,
      ['COMPANY'],
      [],
    );
    expect(print).toMatchObject({ revision: 1, fieldProject: true, status: 'ISSUED' });
    const revised = await repository.createQuote(
      {
        ...draft,
        quoteId: identifier(quote.quoteId),
        policyEvaluationId: identifier(modernEvaluation.id),
      },
      creator,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(revised).toMatchObject({ status: 'DRAFT', revision: 2 });
    const nextId = identifier(revised.id);
    const signRevision = () =>
      repository.issueQuote(
        nextId,
        randomUUID(),
        { companyId: creator.companyId, employeeId: issuer },
        ['COMPANY'],
        [],
        randomUUID(),
      );
    await expect(signRevision()).rejects.toMatchObject({ code: 'conflict' });
    const rejected = await repository.approveQuote(
      nextId,
      'REJECTED',
      'Revision refused',
      randomUUID(),
      { companyId: creator.companyId, employeeId: reviewerEmployee },
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(rejected.status).toBe('REJECTED');
    await expect(signRevision()).rejects.toMatchObject({ code: 'conflict' });
    expect(
      await repository.findIssuedQuoteCustomerPrint(nextId, creator, ['COMPANY'], []),
    ).toBeNull();
    expect(
      await repository.findIssuedQuoteCustomerPrint(revisionId, creator, ['COMPANY'], []),
    ).toEqual(print);
    const snapshots = await db.query(
      'SELECT quote_revision_id FROM quote_issued_snapshots WHERE tenant_id=$1 AND quote_revision_id IN ($2,$3)',
      [creator.companyId, revisionId, nextId],
    );
    expect(snapshots.rows).toEqual([{ quote_revision_id: revisionId }]);
  });
});
