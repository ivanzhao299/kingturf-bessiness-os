const SCALE = 1_000_000n;

function toMinorUnits(value: string): bigint {
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d{1,6})?$/u.test(value))
    throw new RangeError('Manufacturing cost values must have at most six decimal places.');
  const negative = value.startsWith('-');
  const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const absolute = BigInt(whole ?? '0') * SCALE + BigInt(fraction.padEnd(6, '0'));
  return negative ? -absolute : absolute;
}

function fromMinorUnits(value: bigint): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const fraction = (absolute % SCALE).toString().padStart(6, '0');
  return `${negative ? '-' : ''}${(absolute / SCALE).toString()}.${fraction}`;
}

function roundHalfAwayFromZero(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError('Denominator must be positive.');
  const negative = numerator < 0n;
  const absolute = negative ? -numerator : numerator;
  const quotient = absolute / denominator;
  const remainder = absolute % denominator;
  const rounded = quotient + (remainder * 2n >= denominator ? 1n : 0n);
  return negative ? -rounded : rounded;
}

export function manufacturingCostProduct(left: string, right: string): string {
  return fromMinorUnits(roundHalfAwayFromZero(toMinorUnits(left) * toMinorUnits(right), SCALE));
}

export function manufacturingCostProductPerHour(minutes: string, ratePerHour: string): string {
  return fromMinorUnits(
    roundHalfAwayFromZero(toMinorUnits(minutes) * toMinorUnits(ratePerHour), SCALE * 60n),
  );
}

export function sumManufacturingCosts(values: readonly string[]): string {
  return fromMinorUnits(values.reduce((total, value) => total + toMinorUnits(value), 0n));
}
