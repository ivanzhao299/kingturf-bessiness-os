import { createHash } from 'node:crypto';
import { COMMON_PASSWORDS } from '@kingturf/config';
import { DomainError } from '@kingturf/domain';
import { MINIMUM_PASSWORD_LENGTH } from '@kingturf/types';
import { NCSC_2019_PASSWORD_SHA256 } from './password-policy-data/ncsc-2019-digests.ts';

const COMMON_PASSWORD_SHA256: ReadonlySet<string> = new Set(
  [...COMMON_PASSWORDS].map((password) => sha256(password)),
);

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizeForComparison(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('en-US');
}

function isPredictableOrganizationPassword(password: string, login?: string): boolean {
  const normalized = normalizeForComparison(password);
  const compact = normalized.replace(/[\s._-]+/gu, '');
  const loginName = login ? normalizeForComparison(login).replace(/[^\p{L}\p{N}]/gu, '') : '';
  const brandTerms = ['kingturf', 'king turf', '金特夫'];
  const accountTerms = loginName.length >= 3 ? [loginName] : [];
  const knownTerms = [...brandTerms, ...accountTerms];

  for (const term of knownTerms) {
    const needle = term.replace(/[^\p{L}\p{N}]/gu, '');
    if (needle.length < 3 || !compact.includes(needle)) continue;

    const remainder = compact.replace(needle, '');
    if (!remainder || /^[0-9!@#$%^&*()_+=.-]+$/u.test(remainder)) return true;
    if (
      /^(?:password|welcome|admin|login|user|kingturf|202[0-9]|19[89][0-9])(?:[0-9!@#$%^&*()_+=.-]*)$/u.test(
        remainder,
      )
    )
      return true;
  }
  return false;
}

/** True when the exact candidate is in the local common or fixed NCSC-derived deny lists. */
export function isCommonPassword(password: string): boolean {
  const digest = sha256(password);
  return COMMON_PASSWORD_SHA256.has(digest) || NCSC_2019_PASSWORD_SHA256.has(digest);
}

/** Validate only newly selected credentials. Existing stored-password verification is unchanged. */
export function validateNewPassword(password: string, login?: string): void {
  const codePoints = Array.from(password).length;
  if (codePoints < MINIMUM_PASSWORD_LENGTH) {
    throw new DomainError(
      'invalid_request',
      `Password must contain at least ${String(MINIMUM_PASSWORD_LENGTH)} characters`,
    );
  }
  // Keep the pre-existing 512 UTF-16 code-unit upper bound used by PasswordHasher.
  if (password.length > 512 || codePoints > 512) {
    throw new DomainError('invalid_request', 'Password must contain at most 512 characters');
  }
  if (isCommonPassword(password)) {
    throw new DomainError(
      'invalid_request',
      'Password must not be a common or known compromised password',
    );
  }
  if (isPredictableOrganizationPassword(password, login)) {
    throw new DomainError(
      'invalid_request',
      'Password must not be based on your account or organization name',
    );
  }
}
