import { DomainError, addDecimal, multiplyDecimal, normalizeDecimal } from '@kingturf/domain';
import type { JsonObject, JsonValue } from '@kingturf/types';

export const TURF_FORMULA = 'TUFT_PILE_V1';
export const FIELD_COST_CONTEXT = 'fieldProject';

type Ratio = readonly [bigint, bigint];
const plus = ([a, b]: Ratio, [c, d]: Ratio): Ratio => [a * d + c * b, b * d];
const times = ([a, b]: Ratio, [c, d]: Ratio): Ratio => [a * c, b * d];
const over = ([a, b]: Ratio, [c, d]: Ratio): Ratio => [a * d, b * c];
const integer = (value: bigint): Ratio => [value, 1n];
const ceiling = ([a, b]: Ratio): Ratio => integer((a + b - 1n) / b);

export function costError(message: string): never {
  throw new DomainError('invalid_request', message);
}

export function costObject(value: unknown, field: string): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return costError(`请提供${field}`);
  return value as JsonObject;
}

export function costDecimal(value: unknown, label: string, allowZero = false): string {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,7})(?:\.\d{1,6})?$/u.test(value))
    return costError(`${label}须为最多六位小数的有效数字`);
  if (!allowZero && Number(value) === 0) return costError(`${label}必须大于零`);
  return normalizeDecimal(value);
}

const ratio = (value: string): Ratio => {
  const [whole = '0', fraction = ''] = value.split('.');
  return [BigInt(whole + fraction), 10n ** BigInt(fraction.length)];
};

const scaled = ([num, den]: Ratio): string => {
  const scaledValue = (num * 1_000_000n) / den;
  return normalizeDecimal(
    `${String(scaledValue / 1_000_000n)}.${String(scaledValue % 1_000_000n).padStart(6, '0')}`,
  );
};

function rate(raw: unknown, label: string): Ratio {
  const value = costDecimal(raw, label, true);
  if (Number(value) > 100) return costError(`${label}须在 0% 至 100% 之间`);
  return over(ratio(value), integer(100n));
}

function stitches(input: JsonObject): Ratio {
  const count = ratio(costDecimal(input.stitches, '针数'));
  if (input.stitchUnit === 'PER_M') return count;
  if (input.stitchUnit === 'PER_10_CM') return times(count, integer(10n));
  return costError('请选择针数单位');
}

function rows(input: JsonObject): Ratio {
  if (input.rowUnit === 'INCH_FRACTION') {
    const numerator = ratio(costDecimal(input.rows, '英寸针距分子'));
    const denominator = ratio(costDecimal(input.gaugeDenominator, '英寸针距分母'));
    return over(integer(1000n), times(over(numerator, denominator), ratio('25.4')));
  }
  const count = ratio(costDecimal(input.rows, '针排或针距'));
  if (input.rowUnit === 'PER_M') return count;
  if (input.rowUnit === 'MM_PITCH') return over(integer(1000n), count);
  return costError('请选择针排或针距单位');
}

export function turfUsage(raw: unknown) {
  const input = costObject(raw, '草丝参数');
  const n = stitches(input);
  const r = rows(input);
  const height = ratio(costDecimal(input.height, '草高'));
  const h = input.heightUnit === 'CM' ? times(height, integer(10n)) : height;
  if (input.heightUnit !== 'MM' && input.heightUnit !== 'CM') return costError('请选择草高单位');
  const dtex = ratio(costDecimal(input.dtex, '草丝线密度 dtex'));
  const allowance = ratio(costDecimal(input.allowanceMm, '单簇余量（mm）', true));
  const wasteRate = rate(input.wastePercent, '原损耗率');
  const shrinkRate = rate(input.shrinkPercent, '收缩率');
  const density = times(n, r);
  const twoLegs = times(integer(2n), h);
  const tuft = plus(plus(over(integer(1000n), n), twoLegs), allowance);
  const massPerMm = over(times(density, dtex), integer(10_000_000n));
  const theoretical = times(tuft, massPerMm);
  const waste = times(theoretical, wasteRate);
  const shrink = times(times(twoLegs, shrinkRate), massPerMm);
  const yarnKgPerM2 = scaled(over(plus(plus(theoretical, waste), shrink), integer(1000n)));
  if (yarnKgPerM2 === '0') return costError('草丝耗用量低于可计价精度');
  return {
    formula: TURF_FORMULA,
    stitchesPerM: scaled(n),
    rowsPerM: scaled(r),
    heightMm: scaled(h),
    tuftsPerM2: scaled(density),
    tuftLengthMm: scaled(tuft),
    theoreticalGPerM2: scaled(theoretical),
    wasteGPerM2: scaled(waste),
    shrinkGPerM2: scaled(shrink),
    yarnKgPerM2,
  };
}

const factorUnits = {
  PRIMARY_BACKING: ['KG', 'M2'],
  SECONDARY_BACKING: ['KG', 'M2'],
  COATING: ['KG'],
  PACKAGING: ['M2'],
  LABOR: ['M2'],
  ENERGY: ['M2'],
  OTHER: ['M2'],
} as const;

export function costText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 160)
    return costError(`${label}须为 1 至 160 个字符`);
  return value.trim();
}

export function cnyNetPrice(raw: unknown, unitCode: string) {
  const price = costObject(raw, '价格来源');
  const source = costText(price.source, '取价依据');
  if (price.currency !== 'CNY' || price.taxBasis !== 'NET')
    return costError('本批仅支持人民币未税价格');
  const effectiveDate = costText(price.effectiveDate, '取价日期');
  const date = new Date(`${effectiveDate}T00:00:00.000Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/u.test(effectiveDate) ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== effectiveDate
  )
    return costError('取价日期格式无效');
  const amount = costDecimal(price.amount, '来源单价');
  let unitCost = amount;
  if (price.unit === 'TON' && unitCode === 'KG')
    unitCost = scaled(over(ratio(amount), integer(1000n)));
  else if (price.unit !== unitCode) return costError('来源计价单位与成本单位不匹配');
  if (unitCost === '0') return costError('换算后单价低于可计价精度');
  return {
    source,
    effectiveDate,
    currency: 'CNY',
    taxBasis: 'NET',
    inputAmount: amount,
    inputUnit: price.unit,
    unitCost,
  };
}

export function turfTrial(raw: unknown, prices: unknown) {
  const input = costObject(raw, '草丝参数');
  const pricing = costObject(prices, '草坪试算价格');
  const usage = turfUsage(input);
  const yarn = cnyNetPrice(pricing.yarn, 'KG');
  const extra = pricing.factors;
  if (!Array.isArray(extra) || extra.length > Object.keys(factorUnits).length)
    return costError('草坪因子格式无效');
  const seen = new Set<string>();
  const factors = extra.map((rawFactor: JsonValue) => {
    const factor = costObject(rawFactor, '草坪因子');
    const key = costText(factor.key, '因子类型');
    const units = Object.hasOwn(factorUnits, key)
      ? factorUnits[key as keyof typeof factorUnits]
      : [];
    const unit = units.find((unit) => unit === factor.unit);
    if (seen.has(key) || !unit) return costError('草坪因子重复或计价单位不符');
    seen.add(key);
    const isGrams = unit === 'KG' && factor.quantityUnit === 'G_PER_M2';
    if (!isGrams && factor.quantityUnit !== unit) return costError('草坪因子耗用单位不符');
    const supplied = costDecimal(factor.quantity, '因子单位耗用量');
    const quantity = isGrams ? scaled(over(ratio(supplied), integer(1000n))) : supplied;
    if (quantity === '0') return costError('因子耗用量低于可计价精度');
    return { key, quantity, unit, price: cnyNetPrice(factor.price, unit) };
  });
  const lines = [
    { key: 'YARN', quantity: usage.yarnKgPerM2, unit: 'KG', price: yarn },
    ...factors,
  ].map((line) => ({ ...line, amount: multiplyDecimal(line.quantity, line.price.unitCost) }));
  return {
    ...usage,
    lines,
    costPerM2: lines.reduce((sum, line) => addDecimal(sum, line.amount), '0'),
  };
}

export function massByArea(area: string, rate: string, packageKg?: string) {
  const raw = times(ratio(area), ratio(rate));
  const required = scaled(raw);
  if (packageKg === undefined) return { required, quantity: required };
  const size = ratio(packageKg);
  return { required, quantity: scaled(times(ceiling(over(raw, size)), size)), packageKg };
}

export function coveragePackages(area: string, coverage: string) {
  return scaled(ceiling(over(ratio(area), ratio(coverage))));
}
