/** Allocate a signed quote discount in original-currency micro units. */
export type GrossLine = Readonly<{ quoteLineId: string; lineNumber: number; grossTotal: string }>;

const SCALE = 1_000_000n;
const DECIMAL = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?$/u;

function micro(value: string): bigint {
  const match = DECIMAL.exec(value);
  if (!match) throw new Error('Amount must be a nonnegative Q6 decimal');
  const whole = match[1];
  if (whole === undefined) throw new Error('Amount must be a nonnegative Q6 decimal');
  return BigInt(whole) * SCALE + BigInt((match[2] ?? '').padEnd(6, '0'));
}

function at<T>(values: readonly T[], index: number): T {
  const value = values[index];
  if (value === undefined) throw new Error('Discount allocation index is invalid');
  return value;
}

function decimal(value: bigint): string {
  return `${String(value / SCALE)}.${String(value % SCALE).padStart(6, '0')}`;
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
    .filter(({ index }) => at(gross, index) > 0n)
    .sort((left, right) => {
      const leftRemainder = at(remainder, left.index);
      const rightRemainder = at(remainder, right.index);
      const order = leftRemainder === rightRemainder ? 0 : leftRemainder > rightRemainder ? -1 : 1;
      return order || left.lineNumber - right.lineNumber;
    });
  if (residual > BigInt(eligible.length)) throw new Error('Discount allocation residual invalid');
  for (let i = 0; i < Number(residual); i += 1) {
    const entry = at(eligible, i);
    assigned[entry.index] = at(assigned, entry.index) + 1n;
  }
  return lines.map((line, index) => ({
    quoteLineId: line.quoteLineId,
    allocatedDiscount: decimal(at(assigned, index)),
    netTotal: decimal(at(gross, index) - at(assigned, index)),
  }));
}
