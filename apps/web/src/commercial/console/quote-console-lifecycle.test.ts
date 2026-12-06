import { describe, expect, it } from 'vitest';
import { quoteApprovalFocusId } from './quote-console-lifecycle';

describe('quote approval task deep-link', () => {
  it('extracts the exact encoded revision from the hash route', () => {
    expect(quoteApprovalFocusId('#/quotes?approval=revision%2Fone')).toBe('revision/one');
    expect(quoteApprovalFocusId('#/quotes')).toBeUndefined();
  });
});
