const SCALE = 1_000_000n;
const DECIMAL = /^-?(?:0|[1-9][0-9]{0,17})(?:\.[0-9]{1,6})?$/u;

function scaledDecimal(value: string): bigint {
  const trimmed = value.trim();
  if (trimmed === '') return 0n;
  if (!DECIMAL.test(trimmed)) throw new Error('请输入最多六位小数的有效数字');
  const negative = trimmed.startsWith('-');
  const [whole = '0', fraction = ''] = (negative ? trimmed.slice(1) : trimmed).split('.');
  const scaled = BigInt(whole) * SCALE + BigInt(fraction.padEnd(6, '0'));
  return negative ? -scaled : scaled;
}

function decimalString(value: bigint): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const fraction = String(absolute % SCALE)
    .padStart(6, '0')
    .replace(/0+$/u, '');
  return `${negative ? '-' : ''}${String(absolute / SCALE)}${fraction ? `.${fraction}` : ''}`;
}

export function normalizePricingDecimal(value: string): string {
  return decimalString(scaledDecimal(value));
}

export function multiplyPricingDecimals(left: string, right: string): string {
  return decimalString((scaledDecimal(left) * scaledDecimal(right)) / SCALE);
}

// The stored discount is truncated to six places. Use the smallest percentage
// that reproduces it at the supported precision (four places for field quotes).
export function restoreDiscountPercent(
  subtotal: unknown,
  discount: unknown,
  places: 4 | 6 = 6,
): string | null {
  if (
    (typeof subtotal !== 'string' && typeof subtotal !== 'number') ||
    (typeof discount !== 'string' && typeof discount !== 'number') ||
    String(subtotal).trim() === '' ||
    String(discount).trim() === ''
  )
    return null;
  try {
    const base = scaledDecimal(String(subtotal));
    const amount = scaledDecimal(String(discount));
    if (base <= 0n || amount < 0n || amount >= base) return null;
    const percentScale = 10n ** BigInt(places);
    const divisor = 100n * percentScale;
    const percent = (amount * divisor + base - 1n) / base;
    if (percent >= divisor || (base * percent) / divisor !== amount) return null;
    return decimalString(percent * (SCALE / percentScale));
  } catch {
    return null;
  }
}

export type QuoteLineInput = Readonly<{ quantity: string; unitPrice: string }>;
export type QuoteEconomics = Readonly<{
  subtotal: string;
  discount: string;
  total: string;
  margin: string;
  marginBasisPoints: number;
  discountBasisPoints: number;
}>;

function basisPoints(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n) throw new Error('报价金额必须大于零');
  const exact = (numerator * 10_000n) / denominator;
  if (exact > BigInt(Number.MAX_SAFE_INTEGER) || exact < BigInt(Number.MIN_SAFE_INTEGER))
    throw new Error('报价基点超出安全整数范围');
  if (exact < -100_000n || exact > 10_000n) throw new Error('报价基点超出支持范围');
  return Number(exact);
}

export function quoteEconomics(
  lines: readonly QuoteLineInput[],
  discountPercent: string,
  costTotal: string,
): QuoteEconomics {
  const subtotalMinor = lines.reduce(
    (sum, line) => sum + scaledDecimal(multiplyPricingDecimals(line.quantity, line.unitPrice)),
    0n,
  );
  const discountPercentMinor = scaledDecimal(discountPercent || '0');
  const discountMinor = (subtotalMinor * discountPercentMinor) / (100n * SCALE);
  const totalMinor = subtotalMinor - discountMinor;
  if (totalMinor <= 0n) throw new Error('折扣后报价金额必须大于零');
  const marginMinor = totalMinor - scaledDecimal(costTotal);
  return {
    subtotal: decimalString(subtotalMinor),
    discount: decimalString(discountMinor),
    total: decimalString(totalMinor),
    margin: decimalString(marginMinor),
    marginBasisPoints: basisPoints(marginMinor, totalMinor),
    discountBasisPoints: basisPoints(discountMinor, subtotalMinor),
  };
}
