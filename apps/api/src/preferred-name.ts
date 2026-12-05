import { DomainError } from '@kingturf/domain';

const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const CONTROL_CHARACTERS = /\p{Cc}/u;
const UNPAIRED_SURROGATE = /\p{Cs}/u;

export function normalizePreferredName(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string')
    throw new DomainError('invalid_request', 'preferredName must be a string or null');

  if (UNPAIRED_SURROGATE.test(value))
    throw new DomainError('invalid_request', 'preferredName contains invalid Unicode');
  if (CONTROL_CHARACTERS.test(value) || BIDI_CONTROLS.test(value))
    throw new DomainError(
      'invalid_request',
      'preferredName contains unsupported control characters',
    );

  const normalized = value.normalize('NFC').trim();
  if (normalized.length === 0) return null;
  if (Array.from(normalized).length > 40)
    throw new DomainError('invalid_request', 'preferredName must be at most 40 characters');
  if (CONTROL_CHARACTERS.test(normalized) || BIDI_CONTROLS.test(normalized))
    throw new DomainError(
      'invalid_request',
      'preferredName contains unsupported control characters',
    );
  return normalized;
}
