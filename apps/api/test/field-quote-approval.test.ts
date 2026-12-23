import { describe, expect, it } from 'vitest';
import { DomainError } from '@kingturf/domain';
import {
  fieldQuoteApprovalRequired,
  quoteApprovalRequiredSql,
  requireFieldQuoteActorSeparation,
} from '../src/field-quote-approval.ts';

describe('field quote approval requirements', () => {
  it('always requires approval for a field quote and preserves standard policy results', () => {
    expect(fieldQuoteApprovalRequired(true, false)).toBe(true);
    expect(fieldQuoteApprovalRequired(true, true)).toBe(true);
    expect(fieldQuoteApprovalRequired(false, false)).toBe(false);
    expect(fieldQuoteApprovalRequired(false, true)).toBe(true);
    expect(quoteApprovalRequiredSql()).toContain('field_decision.tenant_id=r.tenant_id');
  });

  it('keeps the field quote author from approving their revision', () => {
    expect(() => {
      requireFieldQuoteActorSeparation(true, { createdBy: 'employee-a' }, 'employee-a', 'approve');
    }).toThrow(DomainError);
    expect(() => {
      requireFieldQuoteActorSeparation(true, { createdBy: 'employee-a' }, 'employee-b', 'approve');
    }).not.toThrow();
  });

  it('requires a distinct approved actor before issuing a field quote', () => {
    expect(() => {
      requireFieldQuoteActorSeparation(true, { createdBy: 'employee-a' }, 'employee-c', 'issue');
    }).toThrow(DomainError);
    expect(() => {
      requireFieldQuoteActorSeparation(
        true,
        { createdBy: 'employee-a', approverId: 'employee-a' },
        'employee-c',
        'issue',
      );
    }).toThrow(DomainError);
    expect(() => {
      requireFieldQuoteActorSeparation(
        true,
        { createdBy: 'employee-a', approverId: 'employee-b' },
        'employee-a',
        'issue',
      );
    }).toThrow(DomainError);
    expect(() => {
      requireFieldQuoteActorSeparation(
        true,
        { createdBy: 'employee-a', approverId: 'employee-b' },
        'employee-b',
        'issue',
      );
    }).toThrow(DomainError);
    expect(() => {
      requireFieldQuoteActorSeparation(
        true,
        { createdBy: 'employee-a', approverId: 'employee-b' },
        'employee-c',
        'issue',
      );
    }).not.toThrow();
  });

  it('preserves the standard quote role rules', () => {
    expect(() => {
      requireFieldQuoteActorSeparation(false, { createdBy: 'employee-a' }, 'employee-a', 'approve');
    }).not.toThrow();
    expect(() => {
      requireFieldQuoteActorSeparation(false, { createdBy: 'employee-a' }, 'employee-a', 'issue');
    }).not.toThrow();
  });
});
