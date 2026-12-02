const STABLE_CODE = /^[A-Z][A-Z0-9_-]{0,63}$/u;
const FNV128_OFFSET = 0x6c62272e07bb014262b821756295c58dn;
const FNV128_PRIME = 0x0000000001000000000000000000013bn;
const FNV128_MASK = (1n << 128n) - 1n;

// Keep valid existing keys so an already-submitted command can still be retried.
// Fingerprint the full identity when evidence is long or contains free text.
// FNV-1a also works at the HTTP origin used by M4. The service verifies the request.
export function boundedCommandKey(
  existingKey: string,
  prefix: string,
  identity: readonly string[],
): string {
  if (STABLE_CODE.test(existingKey)) return existingKey;
  let hash = FNV128_OFFSET;
  for (const byte of new TextEncoder().encode(JSON.stringify(identity))) {
    hash ^= BigInt(byte);
    hash = (hash * FNV128_PRIME) & FNV128_MASK;
  }
  return `${prefix}-${hash.toString(16).padStart(32, '0').toUpperCase()}`;
}
