import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { COMMON_PASSWORDS } from '@kingturf/config';
import { DomainError } from '@kingturf/domain';
import { describe, expect, it } from 'vitest';
import { NCSC_2019_PASSWORD_SHA256 } from '../src/password-policy-data/ncsc-2019-digests.ts';
import { isCommonPassword, validateNewPassword } from '../src/password-policy.ts';

const metadataUrl = new URL('../src/password-policy-data/metadata.json', import.meta.url);
const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

function expectInvalidPassword(password: string, login?: string): void {
  expect(() => {
    validateNewPassword(password, login);
  }).toThrow(DomainError);
  try {
    validateNewPassword(password, login);
  } catch (error) {
    expect(error).toMatchObject({ code: 'invalid_request' });
  }
}

describe('new password policy', () => {
  it('counts Unicode code points for the 15-character minimum', () => {
    expectInvalidPassword('🟦'.repeat(14));
    expect(() => {
      validateNewPassword('🟦'.repeat(15));
    }).not.toThrow();
  });

  it('retains the existing 512 code-unit upper bound', () => {
    expect(() => {
      validateNewPassword('A'.repeat(512));
    }).not.toThrow();
    expectInvalidPassword('A'.repeat(513));
  });

  it('rejects existing common passwords and accepts an unrelated passphrase', () => {
    const existingCommonPassword = [...COMMON_PASSWORDS].find(
      (password) => Array.from(password).length >= 15 && password.length <= 512,
    );
    expect(existingCommonPassword).toBeDefined();
    expect(isCommonPassword(existingCommonPassword ?? '')).toBe(true);
    if (existingCommonPassword) expectInvalidPassword(existingCommonPassword);
    expect(() => {
      validateNewPassword('violet-copper-orchard-window');
    }).not.toThrow();
  });

  it('rejects account and KingTurf predictable combinations only', () => {
    expectInvalidPassword('sarah2026!1234567890', 'sarah');
    expectInvalidPassword('KingTurfpassword2026!', 'unrelated-user');
    expect(() => {
      validateNewPassword('sarah-violet-copper-orchard', 'sarah');
    }).not.toThrow();
    expect(() => {
      validateNewPassword('KingTurf violet copper orchard', 'unrelated-user');
    }).not.toThrow();
  });

  it('keeps the committed deny-list digests and metadata self-consistent', async () => {
    const metadata = JSON.parse(await readFile(fileURLToPath(metadataUrl), 'utf8')) as {
      digestSetSha256: string;
      includedDigestCount: number;
      upstreamFileSha256: string;
      upstreamLineCount: number;
    };
    const ordered = [...NCSC_2019_PASSWORD_SHA256].sort();
    const digestSet = `${ordered.join('\n')}\n`;
    expect(ordered).toHaveLength(metadata.includedDigestCount);
    expect(ordered).toHaveLength(331);
    expect(ordered.every((digest) => /^[a-f0-9]{64}$/u.test(digest))).toBe(true);
    expect(sha256(digestSet)).toBe(metadata.digestSetSha256);
    expect(metadata.upstreamFileSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(metadata.upstreamLineCount).toBe(99840);
  });
});
