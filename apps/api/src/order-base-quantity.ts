import { DomainError } from '@kingturf/domain';

const Q6 = /^(?:0|[1-9][0-9]{0,17})(?:\.([0-9]{1,6}))?$/u;
const Q12 = /^(?:0|[1-9][0-9]{0,11})(?:\.([0-9]{1,12}))?$/u;
const SCALE_6 = 1_000_000n;
const SCALE_12 = 1_000_000_000_000n;

/**
 * Multiply a Q6 sales quantity by the catalog's Q12 conversion factor and
 * truncate the result to Q6, matching PostgreSQL `trunc(quantity * factor, 6)`.
 */
export function orderBaseQuantity(quantity: string, conversionFactor: string): string {
  const quantityMatch = Q6.exec(quantity);
  const factorMatch = Q12.exec(conversionFactor);
  if (!quantityMatch || !factorMatch)
    throw new DomainError('invalid_request', 'Order quantity or unit conversion is invalid');

  const quantityWhole = quantity.split('.')[0] ?? '0';
  const quantityUnits =
    BigInt(quantityWhole) * SCALE_6 + BigInt((quantityMatch[1] ?? '').padEnd(6, '0') || '0');
  const factorWhole = conversionFactor.split('.')[0] ?? '0';
  const factorUnits =
    BigInt(factorWhole) * SCALE_12 + BigInt((factorMatch[1] ?? '').padEnd(12, '0') || '0');
  const result = (quantityUnits * factorUnits) / SCALE_12;
  if (result <= 0n)
    throw new DomainError('invalid_request', 'Converted base quantity must be positive');
  const whole = result / SCALE_6;
  const fraction = String(result % SCALE_6).padStart(6, '0');
  return `${String(whole)}.${fraction}`;
}
