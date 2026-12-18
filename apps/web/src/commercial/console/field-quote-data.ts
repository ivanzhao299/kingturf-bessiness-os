import { formValue, recordValue } from '../../shared/business-format';
import type { QuoteRow } from './quote-ports';

export function scopeOf(cost: QuoteRow | undefined) {
  const context = recordValue(recordValue(cost?.canonicalInput).context);
  return recordValue(cost?.projectScope ?? recordValue(context.fieldProject).scope);
}

export function fieldQuoteRows(cost: Readonly<Record<string, unknown>> | undefined) {
  const scope = scopeOf(cost);
  if (scope.basis !== 'PROJECT_TOTAL' || !Array.isArray(scope.lines)) return [];
  return scope.lines.map(recordValue).map((row) => ({
    key: formValue(row.key),
    description: formValue(row.description),
    quantity: formValue(row.quantity),
    unitCode: formValue(row.unitCode),
  }));
}
