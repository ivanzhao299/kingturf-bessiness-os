/* eslint-disable @typescript-eslint/no-non-null-assertion -- parallel arrays retain the validated quote-line index. */
/** Allocate a signed quote discount in original-currency micro units. */
export type GrossLine = Readonly<{ quoteLineId: string; lineNumber: number; grossTotal: string }>;

const SCALE = 1_000_000n;
const DECIMAL = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?$/u;

function micro(value: string): bigint {
  const match = DECIMAL.exec(value);
  if (!match) throw new Error('Amount must be a nonnegative Q6 decimal');
  return BigInt(match[1]!) * SCALE + BigInt((match[2] ?? '').padEnd(6, '0'));
}

function decimal(value: bigint): string {
  return `${String(value / SCALE)}.${String(value % SCALE).padStart(6, '0')}`;
}

function compareRemainder(
  left: Readonly<{ lineNumber: number; index: number }>,
  right: Readonly<{ lineNumber: number; index: number }>,
  remainder: readonly bigint[],
): number {
  if (remainder[left.index] !== remainder[right.index]) {
    return remainder[left.index]! > remainder[right.index]! ? -1 : 1;
  }
  return left.lineNumber - right.lineNumber;
}

/**
 * Largest-remainder allocation: floor each positive gross share to Q6, then
 * distribute remaining micro units by fractional remainder, tie by the frozen
 * quote line number. Zero-gross lines receive zero. Input order is preserved.
 */
export function allocateSignedDiscount(
  lines: readonly GrossLine[],
  signedDiscount: string,
): readonly Readonly<{ quoteLineId: string; allocatedDiscount: string; netTotal: string }>[] {
  if (lines.length === 0) throw new Error('At least one quote line is required');
  const discount = micro(signedDiscount);
  const gross = lines.map((line) => micro(line.grossTotal));
  const totalGross = gross.reduce((sum, amount) => sum + amount, 0n);
  if (discount > totalGross) throw new Error('Discount exceeds gross quote total');
  if (new Set(lines.map((line) => line.quoteLineId)).size !== lines.length)
    throw new Error('Quote lines must be unique');
  if (
    new Set(lines.map((line) => line.lineNumber)).size !== lines.length ||
    lines.some((line) => !Number.isSafeInteger(line.lineNumber) || line.lineNumber < 1)
  )
    throw new Error('Frozen quote line numbers must be positive and unique');
  const assigned = gross.map((amount) =>
    totalGross === 0n ? 0n : (amount * discount) / totalGross,
  );
  const remainder = gross.map((amount) =>
    totalGross === 0n ? 0n : (amount * discount) % totalGross,
  );
  const residual = discount - assigned.reduce((sum, amount) => sum + amount, 0n);
  const eligible = lines
    .map((line, index) => ({ lineNumber: line.lineNumber, index }))
    .filter(({ index }) => gross[index]! > 0n)
    .sort((left, right) => compareRemainder(left, right, remainder));
  if (residual > BigInt(eligible.length)) throw new Error('Discount allocation residual invalid');
  for (let i = 0; i < Number(residual); i += 1) assigned[eligible[i]!.index]! += 1n;
  return lines.map((line, index) => ({
    quoteLineId: line.quoteLineId,
    allocatedDiscount: decimal(assigned[index]!),
    netTotal: decimal(gross[index]! - assigned[index]!),
  }));
}
