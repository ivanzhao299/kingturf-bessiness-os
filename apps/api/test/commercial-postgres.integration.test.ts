import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate } from '@kingturf/database';
import { canonicalize } from '@kingturf/domain';
import { PostgresCommercialRepository } from '../src/commercial-repositories.js';
import { PostgresQuoteApprovalTaskRepository } from '../src/quote-approval-task-repositories.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('DATABASE_URL is required; commercial PostgreSQL tests may not be skipped');

describe('JTF-P1-E05..E10 PostgreSQL acceptance', () => {
  const identifier = (value: unknown): string => {
    if (typeof value !== 'string') throw new Error('Expected identifier');
    return value;
  };
  const schema = `commercial_${randomUUID().replaceAll('-', '')}`,
    company = randomUUID(),
    otherCompany = randomUUID(),
    team = randomUUID(),
    scopedTeam = randomUUID(),
    otherTeam = randomUUID(),
    employee = randomUUID(),
    scopedEmployee = randomUUID(),
    outsider = randomUUID(),
    customer = randomUUID();
  const actor = { companyId: company, employeeId: employee } as const;
  let admin: Database, db: Database, commercial: PostgresCommercialRepository;
  beforeAll(async () => {
    admin = new Database(connectionString);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const scoped = new URL(connectionString);
    scoped.searchParams.set('options', `-csearch_path=${schema}`);
    db = new Database(scoped.toString());
    await migrate(db);
    await db.query(
      "INSERT INTO organizations(id,code,name,organization_type) VALUES($1,'A','A','COMPANY'),($2,'B','B','COMPANY')",
      [company, otherCompany],
    );
    await db.query(
      "INSERT INTO organizations(id,owner_organization_id,code,name,organization_type) VALUES($1,$2,'TA','TA','TEAM'),($3,$2,'SA','SA','TEAM'),($4,$5,'TB','TB','TEAM')",
      [team, company, scopedTeam, otherTeam, otherCompany],
    );
    await db.query(
      "INSERT INTO employees(id,company_id,organization_id,employee_number,display_name,normalized_email) VALUES($1,$2,$3,'E','Employee','e@a.test'),($4,$2,$5,'S','Scoped','s@a.test'),($6,$7,$8,'O','Outsider','o@b.test')",
      [employee, company, team, scopedEmployee, scopedTeam, outsider, otherCompany, otherTeam],
    );
    await db.query(
      "INSERT INTO customers(id,tenant_id,customer_number,name,normalized_name,status,owner_id,owner_organization_id,created_by,updated_by) VALUES($1,$2,'C1','Customer','customer','ACTIVE',$3,$4,$3,$3)",
      [customer, company, employee, team],
    );
    commercial = new PostgresCommercialRepository(db);
  });
  afterAll(async () => {
    await db.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.close();
  });

  it('executes the pinned commercial graph and freezes issued evidence', async () => {
    const opportunity = await commercial.createOpportunity(
      {
        customerId: customer,
        leadId: null,
        name: 'Arena',
        value: '1000',
        currency: 'CNY',
        probabilityBasisPoints: 6000,
        expectedCloseDate: '2027-01-01',
      },
      actor,
      randomUUID(),
    );
    expect(
      await commercial.listOpportunities(
        { companyId: otherCompany, employeeId: outsider },
        ['COMPANY'],
        [],
      ),
    ).toEqual([]);
    const opportunityUpdates = await Promise.allSettled([
      commercial.updateOpportunity(
        opportunity.id,
        { name: 'Arena A' },
        1,
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
      commercial.updateOpportunity(
        opportunity.id,
        { name: 'Arena B' },
        1,
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ]);
    expect(opportunityUpdates.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(opportunityUpdates.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    const ctr = await commercial.createCtr(
      {
        opportunityId: opportunity.id,
        code: 'CTR-1',
        title: 'Arena requirements',
        requirements: { area: '1000' },
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    await commercial.submitCtr(
      identifier(ctr.id),
      1,
      'ctr-submit',
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    const ctr2 = await commercial.createCtrVersion(
      identifier(ctr.ctrId),
      { title: 'Arena requirements v2', requirements: { area: '1100' } },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(ctr2).toMatchObject({ ctrId: ctr.ctrId, version: 2, status: 'DRAFT' });
    const ctrApprovals = await Promise.allSettled([
      commercial.approveCtr(
        identifier(ctr.id),
        'APPROVED',
        'first',
        'ctr-approve-a',
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
      commercial.approveCtr(
        identifier(ctr.id),
        'APPROVED',
        'second',
        'ctr-approve-b',
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ]);
    expect(ctrApprovals.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(ctrApprovals.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    const quotePreparationCtrs = await commercial.listQuotePreparationCtrs(
      opportunity.id,
      actor,
      ['COMPANY'],
      [],
    );
    expect(quotePreparationCtrs).toEqual([
      { id: ctr.id, opportunityId: opportunity.id, version: 1, status: 'APPROVED' },
    ]);
    expect(
      await commercial.listQuotePreparationCtrs(
        opportunity.id,
        { companyId: otherCompany, employeeId: outsider },
        ['COMPANY'],
        [],
      ),
    ).toEqual([]);
    await expect(
      db.query(
        'INSERT INTO ctr_attachment_links(tenant_id,ctr_version_id,attachment_id,linked_by) VALUES($1,$2,$3,$4)',
        [company, ctr.id, randomUUID(), employee],
      ),
    ).rejects.toThrow(/draft version/u);
    const solution = await commercial.createTechnicalSolution(
      {
        opportunityId: opportunity.id,
        code: 'TS-1',
        ctrVersionId: identifier(ctr.id),
        specification: { system: 'turf' },
        assumptions: ['level base'],
        final: true,
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    const solution2 = await commercial.createTechnicalSolutionRevision(
      identifier(solution.technicalSolutionId),
      {
        ctrVersionId: identifier(ctr.id),
        specification: { system: 'turf-v2' },
        assumptions: [],
        final: true,
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(solution2).toMatchObject({
      technicalSolutionId: solution.technicalSolutionId,
      revision: 2,
      status: 'FINAL',
    });
    const otherOpportunity = await commercial.createOpportunity(
      {
        customerId: customer,
        leadId: null,
        name: 'Other arena',
        value: '10',
        currency: 'CNY',
        probabilityBasisPoints: 1000,
        expectedCloseDate: '2027-02-01',
      },
      actor,
      randomUUID(),
    );
    await expect(
      commercial.createTechnicalSolution(
        {
          opportunityId: otherOpportunity.id,
          code: 'TS-PIN-MISMATCH',
          ctrVersionId: identifier(ctr.id),
          specification: {},
          assumptions: [],
          final: true,
        },
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toThrow(/same opportunity/u);
    const model = await commercial.createDefinition(
      'cost',
      { code: 'CM-1', name: 'Base cost', currency: 'CNY', rules: [], publish: true },
      actor,
      ['COMPANY'],
      randomUUID(),
    );
    const modelRoot = await db.query<{ cost_model_id: string }>(
      'SELECT cost_model_id FROM cost_model_versions WHERE id=$1',
      [model.id],
    );
    const model2 = await commercial.createDefinitionVersion(
      'cost',
      identifier(modelRoot.rows[0]?.cost_model_id),
      { currency: 'CNY', rules: [], publish: true },
      actor,
      ['COMPANY'],
      randomUUID(),
    );
    expect(model2).toMatchObject({ version: 2, status: 'PUBLISHED' });
    const matrix = await commercial.createCostMatrix(
      {
        code: 'MATRIX-QUOTE-1',
        name: 'Quote-linked specification matrix',
        productSpecification: { costBasis: 'M2' },
        currency: 'CNY',
        defaultTaxRate: '0.13',
      },
      actor,
      ['COMPANY'],
      randomUUID(),
    );
    await commercial.addCostMatrixFactor(
      identifier(matrix.id),
      {
        factorCode: 'YARN',
        factorName: 'PE yarn resin',
        category: 'DIRECT_MATERIAL',
        sourceType: 'MARKET_REFERENCE',
        quantity: '0.620000',
        unitCode: 'KG',
        manualUnitPriceTaxInclusive: '8.600000',
        taxRate: '0.130000',
        priceSourceName: 'Dated spot benchmark',
        priceSourceReference: 'MARKET-2026-08-28',
        priceEffectiveAt: '2026-08-28',
        priceNote: 'Editable planning baseline',
        adjustable: true,
        sortOrder: 10,
      },
      actor,
      ['COMPANY'],
      randomUUID(),
    );
    const matrixCalculation = await commercial.calculateCostMatrix(
      identifier(matrix.id),
      'TAX_INCLUSIVE',
      'matrix-calculate-1',
      actor,
      ['COMPANY'],
      randomUUID(),
    );
    expect(matrixCalculation).toMatchObject({ totalCost: '5.332000' });
    expect(matrixCalculation.factorTrace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resolvedSourceType: 'MARKET_REFERENCE',
          sourceReference: 'MARKET-2026-08-28',
          unitCode: 'KG',
        }),
      ]),
    );
    const matrixSummaries = await commercial.listCostMatrixSummaries(
      {
        page: 1,
        pageSize: 20,
        query: 'MATRIX-QUOTE',
        productFamily: '',
        attention: 'READY_FOR_QUOTE',
        sort: 'ATTENTION',
      },
      actor,
      ['COMPANY'],
    );
    expect(matrixSummaries.total).toBe(1);
    expect(matrixSummaries.items[0]).toMatchObject({
      id: matrix.id,
      factorCount: 1,
      missingPriceCount: 0,
      missingSourceCount: 0,
      needsRecalculation: false,
    });
    expect(matrixSummaries.items[0]).not.toHaveProperty('factors');
    const emptyPage = await commercial.listCostMatrixSummaries(
      {
        page: 9,
        pageSize: 20,
        query: 'MATRIX-QUOTE',
        productFamily: '',
        attention: 'READY_FOR_QUOTE',
        sort: 'ATTENTION',
      },
      actor,
      ['COMPANY'],
    );
    expect(emptyPage).toEqual({ total: 1, items: [] });
    const otherTenant = await commercial.listCostMatrixSummaries(
      {
        page: 1,
        pageSize: 20,
        query: 'MATRIX-QUOTE',
        productFamily: '',
        attention: 'ALL',
        sort: 'CODE',
      },
      { ...actor, companyId: otherCompany },
      ['COMPANY'],
    );
    expect(otherTenant).toEqual({ total: 0, items: [] });
    const restrictedDetail = await commercial.getCostMatrix(identifier(matrix.id), actor, [
      'COMPANY',
    ]);
    expect(restrictedDetail).toMatchObject({ auditTrail: [], auditTrailVisible: false });
    const matrixDetail = await commercial.getCostMatrix(
      identifier(matrix.id),
      actor,
      ['COMPANY'],
      true,
    );
    const detailFactors = matrixDetail.factors as unknown as { factorName?: unknown }[];
    const detailCalculations = matrixDetail.calculations as unknown as { id?: unknown }[];
    const detailAudit = matrixDetail.auditTrail as unknown as { action?: unknown }[];
    expect(detailFactors.some((factor) => factor.factorName === 'PE yarn resin')).toBe(true);
    expect(detailCalculations.some((calculation) => calculation.id === matrixCalculation.id)).toBe(
      true,
    );
    expect(detailAudit.some((audit) => audit.action === 'cost-matrix.factor-added')).toBe(true);
    const quoteCost = await commercial.createQuoteCostDecisionFromMatrix(
      identifier(matrixCalculation.id),
      {
        technicalSolutionRevisionId: identifier(solution.id),
        modelVersionId: identifier(model.id),
        costBasis: 'PER_M2',
        turfArea: '1',
        idempotencyKey: 'matrix-quote-cost-1',
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(quoteCost).toMatchObject({ matrixCost: '5.332000', total: '5.332' });
    const matrixCosts = await commercial.listCommercialView('costs', actor, ['COMPANY'], []);
    const linkedCost = matrixCosts.find((candidate) => candidate.id === quoteCost.costDecisionId);
    expect(linkedCost?.opportunityId).toBe(opportunity.id);
    expect(linkedCost?.technicalSolutionRevisionId).toBe(solution.id);
    await expect(
      commercial.createDefinition(
        'cost',
        { code: 'CM-DENIED', name: 'Denied', currency: 'CNY', rules: [], publish: true },
        actor,
        ['SELF'],
        randomUUID(),
      ),
    ).rejects.toThrow(/company scope/u);
    const cost = await commercial.evaluateCost(
      {
        modelVersionId: identifier(model.id),
        technicalSolutionRevisionId: identifier(solution.id),
        currency: 'CNY',
        lines: [
          {
            key: 'turf',
            description: 'Turf',
            quantity: { value: '10', unit: 'M2' },
            unitCost: { amount: '20', currency: 'CNY' },
          },
        ],
        context: { region: 'CN' },
        idempotencyKey: 'cost-1',
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    const concurrentInput = {
      modelVersionId: identifier(model.id),
      technicalSolutionRevisionId: identifier(solution.id),
      currency: 'CNY',
      lines: [
        {
          key: 'concurrent',
          description: 'Concurrent',
          quantity: { value: '1.000001', unit: 'EA' },
          unitCost: { amount: '2.000001', currency: 'CNY' },
        },
      ],
      context: { boundary: true },
      idempotencyKey: 'cost-concurrent',
    } as const;
    const concurrent = await Promise.all([
      commercial.evaluateCost(concurrentInput, actor, ['COMPANY'], [], randomUUID()),
      commercial.evaluateCost(concurrentInput, actor, ['COMPANY'], [], randomUUID()),
    ]);
    expect(concurrent[0]).toEqual(concurrent[1]);
    expect(
      await db.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM cost_sheet_decisions WHERE idempotency_key='cost-concurrent'",
      ),
    ).toMatchObject({ rows: [{ count: '1' }] });
    await expect(
      commercial.evaluateCost(
        {
          ...concurrentInput,
          lines: [
            {
              key: 'different',
              description: 'Different request',
              quantity: { value: '2', unit: 'EA' },
              unitCost: { amount: '2', currency: 'CNY' },
            },
          ],
        },
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toThrow(/another command/u);
    const policy = await commercial.createDefinition(
      'policy',
      {
        code: 'SP-1',
        name: 'Standard',
        rules: [
          {
            when: {
              op: 'eq',
              left: { op: 'input', path: 'region' },
              right: { op: 'literal', value: 'CN' },
            },
            effect: { passed: true, approvalRequired: false, minimumMarginBasisPoints: 1000 },
            reason: 'standard',
          },
          {
            when: {
              op: 'gt',
              left: { op: 'input', path: 'discountBasisPoints' },
              right: { op: 'literal', value: 800 },
            },
            effect: { approvalRequired: true, maximumDiscountBasisPoints: 1000 },
            reason: 'discount above 8% requires approval, maximum 10%',
          },
        ],
        publish: true,
      },
      actor,
      ['COMPANY'],
      randomUUID(),
    );
    const policyRoot = await db.query<{ sales_policy_id: string }>(
      'SELECT sales_policy_id FROM sales_policy_versions WHERE id=$1',
      [policy.id],
    );
    const policy2 = await commercial.createDefinitionVersion(
      'policy',
      identifier(policyRoot.rows[0]?.sales_policy_id),
      { rules: [], publish: true },
      actor,
      ['COMPANY'],
      randomUUID(),
    );
    expect(policy2).toMatchObject({ version: 2, status: 'PUBLISHED' });
    const evaluation = await commercial.evaluatePolicy(
      {
        policyVersionId: identifier(policy.id),
        costDecisionId: identifier(cost.id),
        context: { marginBasisPoints: 3333, discountBasisPoints: 0, region: 'SPOOFED' },
        idempotencyKey: 'policy-1',
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    const retainedPolicyContext = await db.query<{ canonical_input: Record<string, unknown> }>(
      'SELECT canonical_input FROM sales_policy_evaluations WHERE id=$1',
      [evaluation.id],
    );
    expect(retainedPolicyContext.rows[0]?.canonical_input.region).toBe('CN');
    const cappedEvaluation = await commercial.evaluatePolicy(
      {
        policyVersionId: identifier(policy.id),
        costDecisionId: identifier(cost.id),
        context: { marginBasisPoints: 9996, discountBasisPoints: 1000 },
        idempotencyKey: 'policy-cap-approved',
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(cappedEvaluation).toMatchObject({
      passed: true,
      approvalRequired: true,
      maximumDiscountBasisPoints: 1000,
    });
    const overCapEvaluation = await commercial.evaluatePolicy(
      {
        policyVersionId: identifier(policy.id),
        costDecisionId: identifier(cost.id),
        context: { marginBasisPoints: 9996, discountBasisPoints: 1001 },
        idempotencyKey: 'policy-cap-rejected',
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(overCapEvaluation).toMatchObject({
      passed: false,
      approvalRequired: true,
      maximumDiscountBasisPoints: 1000,
    });
    const alternateSolution = await commercial.createTechnicalSolution(
      {
        opportunityId: opportunity.id,
        code: 'TS-2',
        ctrVersionId: identifier(ctr.id),
        specification: { system: 'alternate' },
        assumptions: [],
        final: true,
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    await expect(
      commercial.createQuote(
        {
          quoteNumber: 'Q-PIN-MISMATCH',
          opportunityId: opportunity.id,
          ctrVersionId: identifier(ctr.id),
          technicalSolutionRevisionId: identifier(alternateSolution.id),
          costDecisionId: identifier(cost.id),
          policyVersionId: identifier(policy.id),
          policyEvaluationId: identifier(evaluation.id),
          currency: 'CNY',
          subtotal: '300',
          discount: '0',
          total: '300',
          costTotal: '200',
          margin: '100',
          marginBasisPoints: 3333,
          validUntil: '2027-01-01T00:00:00.000Z',
          lines: [
            { description: 'Turf', quantity: '10', unitCode: 'M2', unitPrice: '30', total: '300' },
          ],
        },
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toThrow(/cost decision/u);
    const quote = await commercial.createQuote(
      {
        quoteNumber: 'Q-1',
        opportunityId: opportunity.id,
        ctrVersionId: identifier(ctr.id),
        technicalSolutionRevisionId: identifier(solution.id),
        costDecisionId: identifier(cost.id),
        policyVersionId: identifier(policy.id),
        policyEvaluationId: identifier(evaluation.id),
        currency: 'CNY',
        subtotal: '300',
        discount: '0',
        total: '300',
        costTotal: '200',
        margin: '100',
        marginBasisPoints: 3333,
        validUntil: '2027-01-01T00:00:00.000Z',
        lines: [
          { description: 'Turf', quantity: '10', unitCode: 'M2', unitPrice: '30', total: '300' },
        ],
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    const quote2 = await commercial.createQuote(
      {
        quoteId: identifier(quote.quoteId),
        quoteNumber: 'Q-1',
        opportunityId: opportunity.id,
        ctrVersionId: identifier(ctr.id),
        technicalSolutionRevisionId: identifier(solution.id),
        costDecisionId: identifier(cost.id),
        policyVersionId: identifier(policy.id),
        policyEvaluationId: identifier(evaluation.id),
        currency: 'CNY',
        subtotal: '300',
        discount: '0',
        total: '300',
        costTotal: '200',
        margin: '100',
        marginBasisPoints: 3333,
        validUntil: '2027-01-01T00:00:00.000Z',
        lines: [
          {
            description: 'Turf revised',
            quantity: '10',
            unitCode: 'M2',
            unitPrice: '30',
            total: '300',
          },
        ],
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(quote2).toMatchObject({ quoteId: quote.quoteId, revision: 2, status: 'DRAFT' });
    const approvalEvaluationId = randomUUID();
    await db.query(
      `INSERT INTO sales_policy_evaluations(id,tenant_id,sales_policy_version_id,cost_decision_id,input_hash,canonical_input,passed,approval_required,minimum_margin_basis_points,maximum_discount_basis_points,reasons,trace,evaluated_by,idempotency_key)
       SELECT $1,tenant_id,sales_policy_version_id,cost_decision_id,input_hash,canonical_input,passed,true,minimum_margin_basis_points,maximum_discount_basis_points,reasons,trace,evaluated_by,$2 FROM sales_policy_evaluations WHERE id=$3`,
      [approvalEvaluationId, 'policy-approval-required', evaluation.id],
    );
    const approvalQuote = await commercial.createQuote(
      {
        quoteNumber: 'Q-APPROVAL',
        opportunityId: opportunity.id,
        ctrVersionId: identifier(ctr.id),
        technicalSolutionRevisionId: identifier(solution.id),
        costDecisionId: identifier(cost.id),
        policyVersionId: identifier(policy.id),
        policyEvaluationId: approvalEvaluationId,
        currency: 'CNY',
        subtotal: '300',
        discount: '0',
        total: '300',
        costTotal: '200',
        margin: '100',
        marginBasisPoints: 3333,
        validUntil: '2027-01-01T00:00:00.000Z',
        lines: [
          { description: 'Turf', quantity: '10', unitCode: 'M2', unitPrice: '30', total: '300' },
        ],
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    const approvalTasks = new PostgresQuoteApprovalTaskRepository(db);
    // D2 scope intersection: a broad approval grant may discover the actionable row,
    // but richer fields/search must still use the quote:read SELF owner predicate.
    await db.query('UPDATE opportunities SET owner_id=$2 WHERE id=$1', [
      opportunity.id,
      scopedEmployee,
    ]);
    const narrowReadPage = await approvalTasks.list(actor, ['COMPANY'], [], {
      limit: 20,
      view: 'detail',
      readScopes: ['SELF'],
      searchFields: ['id', 'quoteNumber', 'opportunityName', 'customerName'],
    });
    const narrowReadTask = narrowReadPage.items.find((item) => item.id === approvalQuote.id);
    expect(narrowReadTask).toMatchObject({
      id: approvalQuote.id,
      quoteNumber: 'Q-APPROVAL',
      revision: 1,
      status: 'DRAFT',
    });
    expect(narrowReadTask).not.toHaveProperty('customerName');
    expect(narrowReadTask).not.toHaveProperty('opportunityName');
    expect(narrowReadTask).not.toHaveProperty('total');
    expect(
      await approvalTasks.list(actor, ['COMPANY'], [], {
        limit: 20,
        view: 'detail',
        query: 'Arena',
        readScopes: ['SELF'],
        searchFields: ['opportunityName'],
      }),
    ).toMatchObject({ items: [], total: 0 });
    expect(
      await commercial.findQuoteRevision(identifier(approvalQuote.id), actor, ['SELF'], []),
    ).toBeNull();
    const scopedQuoteDetail = await commercial.findQuoteRevision(
      identifier(approvalQuote.id),
      { companyId: company, employeeId: scopedEmployee },
      ['SELF'],
      [],
    );
    expect(scopedQuoteDetail).toMatchObject({
      id: approvalQuote.id,
      quoteNumber: 'Q-APPROVAL',
      status: 'DRAFT',
    });
    const summaryPage = await approvalTasks.list(actor, ['COMPANY'], [], {
      limit: 20,
      view: 'summary',
      searchFields: ['id', 'quoteNumber', 'opportunityName', 'customerName'],
    });
    const summaryTask = summaryPage.items.find((item) => item.id === approvalQuote.id);
    expect(summaryTask).toEqual({
      id: approvalQuote.id,
      quoteNumber: 'Q-APPROVAL',
      revision: 1,
      status: 'DRAFT',
    });
    await db.query('UPDATE opportunities SET owner_id=$2 WHERE id=$1', [opportunity.id, employee]);
    const approvalPage = await approvalTasks.list(actor, ['SELF'], [], {
      limit: 20,
      view: 'detail',
      readScopes: ['SELF'],
      readAnchors: [],
      searchFields: ['id', 'quoteNumber', 'opportunityName', 'customerName'],
    });
    expect(
      approvalPage.items.some(
        (item) => item.id === approvalQuote.id && item.quoteNumber === 'Q-APPROVAL',
      ),
    ).toBe(true);
    expect(
      await approvalTasks.list({ companyId: otherCompany, employeeId: outsider }, ['COMPANY'], [], {
        limit: 20,
        searchFields: ['id'],
      }),
    ).toMatchObject({ items: [], total: 0 });
    await commercial.approveQuote(
      identifier(approvalQuote.id),
      'APPROVED',
      'Approved through real quote domain command',
      'quote-approval-journey',
      actor,
      ['SELF'],
      [],
      randomUUID(),
    );
    expect(
      await approvalTasks.list(actor, ['SELF'], [], {
        limit: 20,
        searchFields: ['id'],
      }),
    ).toMatchObject({ items: [], total: 0 });
    // TD-WF-001（写流程真浏览器冒烟发现）：报价视图此前不带客户字段，信用评估的创建要求
    // customerId，「执行信用评估」因此拿不到客户、请求发不出去。真库上钉住：每个报价版本行都带
    // customerId，等于报价所属商机上的客户，且不新增别的键以外的变化（与旧投影逐键相同，只多这一键）。
    const quoteView = await commercial.listCommercialView('quotes', actor, ['COMPANY'], []);
    const quoteRows = quoteView.filter((row) => row.quoteId === quote.quoteId);
    expect(quoteRows).toHaveLength(2);
    for (const row of quoteRows) {
      expect(row.customerId).toBe(customer);
      expect(row).not.toHaveProperty('customer_id');
    }
    expect(quoteRows.map((row) => row.id).sort()).toEqual([quote.id, quote2.id].sort());
    await expect(
      commercial.issueQuote(
        identifier(quote.id),
        'cross-scope-issue',
        { companyId: company, employeeId: scopedEmployee },
        ['SELF'],
        [],
        randomUUID(),
      ),
    ).rejects.toThrow(/not found/u);
    const issued = await commercial.issueQuote(
      identifier(quote.id),
      'issue-1',
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(issued.status).toBe('ISSUED');
    const issuedSnapshot = await db.query<{
      status: string;
      total_type: string;
      line_quantity_type: string;
    }>(
      "SELECT snapshot->>'status' AS status,jsonb_typeof(snapshot->'total') AS total_type,jsonb_typeof(snapshot #> '{lines,0,quantity}') AS line_quantity_type FROM quote_issued_snapshots WHERE quote_revision_id=$1",
      [quote.id],
    );
    expect(issuedSnapshot.rows[0]).toEqual({
      status: 'ISSUED',
      total_type: 'number',
      line_quantity_type: 'number',
    });
    const priorIntegerSnapshot = await db.query<{ snapshot: Record<string, unknown> }>(
      `SELECT to_jsonb(r) || jsonb_build_object(
         'lines',(SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.line_number),'[]'::jsonb)
                  FROM quote_lines l WHERE l.tenant_id=r.tenant_id AND l.quote_revision_id=r.id),
         'approvals',(SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.decided_at),'[]'::jsonb)
                      FROM quote_approvals a WHERE a.tenant_id=r.tenant_id AND a.quote_revision_id=r.id)
       ) AS snapshot FROM quote_revisions r WHERE r.id=$1 AND r.tenant_id=$2`,
      [quote.id, company],
    );
    expect(priorIntegerSnapshot.rows).toHaveLength(1);
    const legacyCompatibleHash = createHash('sha256')
      .update(canonicalize(priorIntegerSnapshot.rows[0]?.snapshot))
      .digest('hex');
    const persistedHash = await db.query<{ snapshot_hash: string }>(
      'SELECT snapshot_hash FROM quote_issued_snapshots WHERE quote_revision_id=$1 AND tenant_id=$2',
      [quote.id, company],
    );
    expect(persistedHash.rows[0]?.snapshot_hash).toBe(legacyCompatibleHash);
    const decimalPolicy = await commercial.evaluateQuotePolicy(
      {
        policyVersionId: identifier(policy.id),
        costDecisionId: identifier(cost.id),
        discount: '0',
        lines: [{ quantity: '10.000001', unitPrice: '30' }],
        idempotencyKey: 'quote-decimal-policy',
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(decimalPolicy.passed).toBe(true);
    const decimalQuote = await commercial.createQuote(
      {
        quoteNumber: 'Q-DECIMAL-SNAPSHOT',
        opportunityId: opportunity.id,
        ctrVersionId: identifier(ctr.id),
        technicalSolutionRevisionId: identifier(solution.id),
        costDecisionId: identifier(cost.id),
        policyVersionId: identifier(policy.id),
        policyEvaluationId: identifier(decimalPolicy.id),
        currency: 'CNY',
        subtotal: '300.00003',
        discount: '0',
        total: '300.00003',
        costTotal: '200',
        margin: '100.00003',
        marginBasisPoints: 3333,
        validUntil: '2027-01-01T00:00:00.000Z',
        lines: [
          {
            description: 'Fractional quantity regression',
            quantity: '10.000001',
            unitCode: 'M2',
            unitPrice: '30',
            total: '300.00003',
          },
        ],
      },
      actor,
      ['COMPANY'],
      [],
      randomUUID(),
    );
    expect(
      await commercial.issueQuote(
        identifier(decimalQuote.id),
        'quote-decimal-issue',
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).toMatchObject({ status: 'ISSUED' });
    const decimalSnapshot = await db.query<{
      total_type: string;
      line_quantity_type: string;
      line_total: string;
    }>(
      "SELECT jsonb_typeof(snapshot->'total') AS total_type,jsonb_typeof(snapshot #> '{lines,0,quantity}') AS line_quantity_type,snapshot #>> '{lines,0,total}' AS line_total FROM quote_issued_snapshots WHERE quote_revision_id=$1 AND tenant_id=$2",
      [decimalQuote.id, company],
    );
    expect(decimalSnapshot.rows).toEqual([
      { total_type: 'string', line_quantity_type: 'string', line_total: '300.000030' },
    ]);
    expect(
      await commercial.issueQuote(
        identifier(quote.id),
        'issue-1',
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).toEqual(issued);
    await expect(
      commercial.issueQuote(
        identifier(quote.id),
        'ctr-submit',
        actor,
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toThrow(/another command/u);
    await expect(
      commercial.issueQuote(
        identifier(quote.id),
        'issue-1',
        { companyId: company, employeeId: scopedEmployee },
        ['COMPANY'],
        [],
        randomUUID(),
      ),
    ).rejects.toThrow(/another command/u);
    await expect(
      commercial.evaluateCost(
        {
          modelVersionId: identifier(model.id),
          technicalSolutionRevisionId: identifier(solution.id),
          currency: 'CNY',
          lines: [
            {
              key: 'blocked',
              description: 'Blocked',
              quantity: { value: '1', unit: 'EA' },
              unitCost: { amount: '1', currency: 'CNY' },
            },
          ],
          context: {},
          idempotencyKey: 'cross-scope-cost',
        },
        { companyId: company, employeeId: scopedEmployee },
        ['SELF'],
        [],
        randomUUID(),
      ),
    ).rejects.toThrow(/not found/u);
    await expect(
      db.query("UPDATE quote_lines SET description='changed' WHERE quote_revision_id=$1", [
        quote.id,
      ]),
    ).rejects.toThrow(/immutable/u);
    await expect(
      db.query(
        "INSERT INTO quote_lines(tenant_id,quote_revision_id,line_number,description,quantity,unit_code,unit_price,total) VALUES($1,$2,99,'late',1,'EA',1,1)",
        [company, quote.id],
      ),
    ).rejects.toThrow(/immutable/u);
    await expect(db.query('DELETE FROM quote_revisions WHERE id=$1', [quote.id])).rejects.toThrow(
      /cannot be deleted/u,
    );
    await expect(
      db.query("UPDATE cost_model_versions SET rules='[]' WHERE id=$1", [model.id]),
    ).rejects.toThrow(/immutable/u);
    await expect(
      db.query("UPDATE sales_policy_versions SET rules='[]' WHERE id=$1", [policy.id]),
    ).rejects.toThrow(/immutable/u);
    const pins = await db.query<{ opportunity_snapshot_id: string }>(
      'SELECT opportunity_snapshot_id FROM quote_revisions WHERE id=$1',
      [quote.id],
    );
    expect(pins.rows[0]?.opportunity_snapshot_id).toBeTruthy();
    const lateCorrelation = randomUUID();
    await expect(
      commercial.createQuote(
        {
          quoteNumber: 'Q-LATE-ROLLBACK',
          opportunityId: opportunity.id,
          ctrVersionId: identifier(ctr.id),
          technicalSolutionRevisionId: identifier(solution.id),
          costDecisionId: identifier(cost.id),
          policyVersionId: identifier(policy.id),
          policyEvaluationId: identifier(evaluation.id),
          currency: 'CNY',
          subtotal: '300',
          discount: '0',
          total: '300',
          costTotal: '200',
          margin: '100',
          marginBasisPoints: 3333,
          validUntil: '2027-01-01T00:00:00.000Z',
          lines: [
            {
              description: 'Invalid unit',
              quantity: '10',
              unitCode: 'UNKNOWN',
              unitPrice: '30',
              total: '300',
            },
          ],
        },
        actor,
        ['COMPANY'],
        [],
        lateCorrelation,
      ),
    ).rejects.toThrow();
    const rolledBack = await db.query<{ quotes: string; audits: string; events: string }>(
      `SELECT (SELECT count(*)::text FROM quotes WHERE quote_number='Q-LATE-ROLLBACK') quotes,(SELECT count(*)::text FROM audit_events WHERE correlation_id=$1) audits,(SELECT count(*)::text FROM domain_event_outbox WHERE correlation_id=$1) events`,
      [lateCorrelation],
    );
    expect(rolledBack.rows[0]).toEqual({ quotes: '0', audits: '0', events: '0' });
  });

  it('rolls back data, audit, and outbox together on failure', async () => {
    const correlation = randomUUID();
    await expect(
      commercial.createCtr(
        { opportunityId: randomUUID(), code: 'BAD', title: 'Bad', requirements: {} },
        actor,
        ['COMPANY'],
        [],
        correlation,
      ),
    ).rejects.toThrow();
    const counts = await db.query<{ audits: string; events: string }>(
      `SELECT (SELECT count(*)::text FROM audit_events WHERE correlation_id=$1) audits,(SELECT count(*)::text FROM domain_event_outbox WHERE correlation_id=$1) events`,
      [correlation],
    );
    expect(counts.rows[0]).toEqual({ audits: '0', events: '0' });
  });

  it('pages and searches opportunities on PostgreSQL with deterministic ties, aggregate totals, and SELF scope', async () => {
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO opportunities(
        tenant_id,customer_id,name,status,owner_id,owner_organization_id,value,currency,
        probability_basis_points,expected_close_date,created_by,updated_by
      )
      SELECT $1,$4,'Page marker '||lpad(n::text,2,'0'),
        CASE WHEN n=55 THEN 'WON'::opportunity_status ELSE 'OPEN'::opportunity_status END,
        $2,$3,1000,'CNY',5000,
        CASE WHEN n=1 THEN CURRENT_DATE-1 WHEN n=2 THEN CURRENT_DATE+10 ELSE CURRENT_DATE+60 END,
        $2,$2
      FROM generate_series(1,55) n RETURNING id`,
      [company, employee, team, customer],
    );
    const opportunityIds = inserted.rows.map((row) => row.id);
    await db.query(
      'UPDATE opportunities SET updated_at=$2 WHERE tenant_id=$1 AND id=ANY($3::uuid[])',
      [company, '2026-11-15T12:00:00.000Z', opportunityIds],
    );
    await db.query(
      'UPDATE opportunities SET owner_id=$2,owner_organization_id=$3 WHERE tenant_id=$1 AND id=$4',
      [company, scopedEmployee, scopedTeam, opportunityIds[0]],
    );

    const first = await commercial.listOpportunityPage(actor, ['COMPANY'], [], {
      limit: 50,
      query: 'Page marker',
      searchName: true,
    });
    expect(first.items).toHaveLength(50);
    expect(first.total).toBe(55);
    expect(first.summary).toEqual({ active: 56, overdue: 1, closingSoon: 2, customerMissing: 0 });
    expect(first.nextCursor).toBe(first.items[49]?.id);
    const second = await commercial.listOpportunityPage(actor, ['COMPANY'], [], {
      limit: 50,
      query: 'Page marker',
      searchName: true,
      ...(first.nextCursor ? { cursor: first.nextCursor } : {}),
    });
    expect(second.items).toHaveLength(5);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.items, ...second.items].map((row) => row.id)).size).toBe(55);
    expect(first.items.map((row) => row.id)).toEqual(
      [...first.items].map((row) => row.id).sort((left, right) => left.localeCompare(right)),
    );

    const restricted = await commercial.listOpportunityPage(actor, ['SELF'], [], {
      limit: 100,
      query: 'Page marker',
      searchName: true,
    });
    expect(restricted.total).toBe(54);
    expect(restricted.items.some((row) => row.id === opportunityIds[0])).toBe(false);
    const hiddenNameSearch = await commercial.listOpportunityPage(actor, ['COMPANY'], [], {
      limit: 10,
      query: 'Page marker',
      searchName: false,
    });
    expect(hiddenNameSearch.items).toEqual([]);
    expect(hiddenNameSearch.total).toBe(0);
  });
});
