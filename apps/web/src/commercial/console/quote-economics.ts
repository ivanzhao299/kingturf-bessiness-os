import type { QuoteEconomics } from '../decimal';
import type { QuoteConsolePorts } from './quote-ports';

type QuoteLine = Readonly<{
  description: string;
  quantity: string;
  unitCode: string;
  unitPrice: string;
  total: string;
}>;
type FieldEconomics = QuoteEconomics & { lines: QuoteLine[]; costTotal: string };

export async function fieldEconomics(
  ports: QuoteConsolePorts,
  lines: readonly Readonly<Record<string, string>>[],
  discountPercent: string,
  costTotal: string,
  revision = false,
): Promise<FieldEconomics> {
  const result = await ports.submit('/api/v1/field-quote-totals', {
    lines,
    discountPercent: discountPercent === '' ? '0' : discountPercent,
    costTotal,
    revision,
  });
  if (typeof result?.marginBasisPoints !== 'number' || !Array.isArray(result.lines))
    throw new Error('场地报价金额试算失败');
  return result as FieldEconomics;
}
