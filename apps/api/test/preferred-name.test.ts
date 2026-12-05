import { describe, expect, it } from 'vitest';
import { DomainError } from '@kingturf/domain';
import { normalizePreferredName } from '../src/preferred-name.ts';

describe('preferred name validation', () => {
  it('normalizes NFC and outer whitespace, and treats blank input as clear', () => {
    expect(normalizePreferredName('  Jose\u0301  ')).toBe('José');
    expect(() => normalizePreferredName(' \t ')).toThrow(DomainError);
    expect(normalizePreferredName('   ')).toBeNull();
    expect(normalizePreferredName(null)).toBeNull();
  });

  it('counts Unicode code points and permits a full 40-code-point name', () => {
    expect(normalizePreferredName('😀'.repeat(40))).toBe('😀'.repeat(40));
    expect(() => normalizePreferredName('😀'.repeat(41))).toThrow(/40 characters/u);
  });

  it.each(['\nSam', 'Sam\n', '\tSam', 'Sam\t', '\n\t', 'Sam\u202eName', '\u2066Sam'])(
    'rejects control and bidi characters before trimming (%j)',
    (value) => {
      expect(() => normalizePreferredName(value)).toThrow(DomainError);
    },
  );

  it.each(['\ud800', '\udc00', 'Sam\ud800Name'])('rejects lone surrogate input (%j)', (value) => {
    expect(() => normalizePreferredName(value)).toThrow(/invalid Unicode/u);
  });
});
