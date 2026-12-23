import { describe, expect, it } from 'vitest';
import { projectIssuedQuoteForCustomer } from '../src/quote-print-read.ts';

const snapshot = {
  id: '33333333-3333-4333-8333-333333333333',
  quote_id: '44444444-4444-4444-8444-444444444444',
  revision: 2,
  status: 'ISSUED',
  issued_at: '2026-12-21T07:00:00.000Z',
  valid_until: '2026-12-31T15:59:59.000Z',
  currency: 'CNY',
  subtotal: '1000.500000',
  discount: '50.250000',
  total: '950.250000',
  cost_total: '800.000000',
  margin: '150.250000',
  margin_basis_points: 1581,
  ctr_version_id: 'internal-ctr',
  technical_solution_revision_id: 'internal-solution',
  cost_decision_id: 'internal-cost',
  sales_policy_version_id: 'internal-policy',
  lines: [
    {
      description: '草坪系统',
      quantity: '10.5',
      unit_code: 'M2',
      unit_price: '95.285714',
      total: '1000.500000',
    },
  ],
  approvals: [{ approver_id: 'internal-approver', reason: 'internal decision' }],
};

describe('issued quote customer print projection', () => {
  it('projects only fields from the selected immutable issued snapshot', () => {
    const expected = {
      revisionId: snapshot.id,
      quoteId: snapshot.quote_id,
      revision: snapshot.revision,
    };
    const projected = projectIssuedQuoteForCustomer(snapshot, 'Q-2026-001', expected);
    expect(projected).toEqual({
      quoteNumber: 'Q-2026-001',
      revision: 2,
      status: 'ISSUED',
      issuedAt: '2026-12-21T07:00:00.000Z',
      validUntil: '2026-12-31T15:59:59.000Z',
      currency: 'CNY',
      subtotal: '1000.500000',
      discount: '50.250000',
      total: '950.250000',
      lines: [
        {
          description: '草坪系统',
          quantity: '10.5',
          unitCode: 'M2',
          unitPrice: '95.285714',
          total: '1000.500000',
        },
      ],
      fieldProject: false,
    });
    expect(JSON.stringify(projected)).not.toMatch(
      /cost_total|margin|margin_basis_points|ctr_version_id|technical_solution_revision_id|cost_decision_id|sales_policy_version_id|approvals/u,
    );
  });

  it('fails closed for draft, missing snapshot, missing expiry, or incomplete rows', () => {
    const expected = {
      revisionId: snapshot.id,
      quoteId: snapshot.quote_id,
      revision: snapshot.revision,
    };
    expect(
      projectIssuedQuoteForCustomer({ ...snapshot, status: 'DRAFT' }, 'Q-1', expected),
    ).toBeNull();
    expect(projectIssuedQuoteForCustomer(null, 'Q-1', expected)).toBeNull();
    expect(
      projectIssuedQuoteForCustomer(
        Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== 'valid_until')),
        'Q-1',
        expected,
      ),
    ).toBeNull();
    expect(
      projectIssuedQuoteForCustomer(
        { ...snapshot, lines: [{ ...snapshot.lines[0], unit_price: null }] },
        'Q-1',
        expected,
      ),
    ).toBeNull();
    expect(projectIssuedQuoteForCustomer(snapshot, '', expected)).toBeNull();
  });

  it('preserves field quote type and exact decimal strings', () => {
    const projected = projectIssuedQuoteForCustomer(
      {
        ...snapshot,
        fieldProject: { scope: { basis: 'PROJECT_TOTAL' } },
        subtotal: '19150.000000',
        discount: '957.500000',
        total: '18192.500000',
      },
      'FQ-001',
      { revisionId: snapshot.id, quoteId: snapshot.quote_id, revision: snapshot.revision },
    );
    expect(projected?.fieldProject).toBe(true);
    expect(projected?.total).toBe('18192.500000');
  });

  it('rejects a snapshot linked to a different quote or revision', () => {
    expect(
      projectIssuedQuoteForCustomer(snapshot, 'Q-1', {
        revisionId: '55555555-5555-4555-8555-555555555555',
        quoteId: snapshot.quote_id,
        revision: snapshot.revision,
      }),
    ).toBeNull();
    expect(
      projectIssuedQuoteForCustomer(snapshot, 'Q-1', {
        revisionId: snapshot.id,
        quoteId: '66666666-6666-4666-8666-666666666666',
        revision: snapshot.revision,
      }),
    ).toBeNull();
    expect(
      projectIssuedQuoteForCustomer(snapshot, 'Q-1', {
        revisionId: snapshot.id,
        quoteId: snapshot.quote_id,
        revision: snapshot.revision + 1,
      }),
    ).toBeNull();
    expect(
      projectIssuedQuoteForCustomer(
        Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== 'id')),
        'Q-1',
        { revisionId: snapshot.id, quoteId: snapshot.quote_id, revision: snapshot.revision },
      ),
    ).toBeNull();
    expect(
      projectIssuedQuoteForCustomer(
        Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== 'quote_id')),
        'Q-1',
        { revisionId: snapshot.id, quoteId: snapshot.quote_id, revision: snapshot.revision },
      ),
    ).toBeNull();
  });
});
