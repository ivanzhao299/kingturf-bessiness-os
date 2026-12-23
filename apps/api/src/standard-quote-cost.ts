import { DomainError, multiplyDecimal, normalizeDecimal } from '@kingturf/domain';
import type { CostEngineInput, JsonObject } from '@kingturf/types';

export type StandardQuoteLine = Readonly<{
  description: string;
  quantity: string;
  unitCode: string;
}>;

export type StandardQuotePin = Readonly<{
  basis: 'ORDER_TOTAL';
  lines: readonly StandardQuoteLine[];
}>;

export type MatrixQuoteCostInput = Readonly<{
  costBasis: 'PER_M2';
  turfArea: string;
  installationQuantity?: string;
  installationUnitCost?: string;
  serviceQuantity?: string;
  serviceUnitCost?: string;
}>;

const positive = (value: string, field: string): string => {
  const normalized = normalizeDecimal(value);
  if (normalized.startsWith('-') || normalized === '0')
    throw new DomainError('invalid_request', `${field} must be greater than zero`);
  return normalized;
};

const requiredUnitCost = (value: string | undefined, label: string): string => {
  if (value === undefined)
    throw new DomainError('invalid_request', `${label}数量和单位成本必须同时填写`);
  return value;
};

export function matrixQuoteCostLines(input: MatrixQuoteCostInput): StandardQuoteLine[] {
  const turfArea = positive(input.turfArea, 'turfArea');
  const hasInstallationQuantity = input.installationQuantity !== undefined;
  const hasInstallationCost = input.installationUnitCost !== undefined;
  if (hasInstallationQuantity !== hasInstallationCost)
    throw new DomainError('invalid_request', '安装施工数量和单位成本必须同时填写');
  if (input.installationUnitCost !== undefined)
    positive(input.installationUnitCost, 'installationUnitCost');
  const hasServiceQuantity = input.serviceQuantity !== undefined;
  const hasServiceCost = input.serviceUnitCost !== undefined;
  if (hasServiceQuantity !== hasServiceCost)
    throw new DomainError('invalid_request', '项目技术服务数量和单位成本必须同时填写');
  if (input.serviceUnitCost !== undefined) positive(input.serviceUnitCost, 'serviceUnitCost');
  const lines: StandardQuoteLine[] = [
    { description: '人造草坪系统', quantity: turfArea, unitCode: 'M2' },
  ];
  if (input.installationQuantity !== undefined)
    lines.push({
      description: '铺装施工服务',
      quantity: positive(input.installationQuantity, 'installationQuantity'),
      unitCode: 'M2',
    });
  if (input.serviceQuantity !== undefined)
    lines.push({
      description: '项目技术服务',
      quantity: positive(input.serviceQuantity, 'serviceQuantity'),
      unitCode: 'EA',
    });
  return lines;
}

export function readStandardQuotePin(value: unknown): StandardQuotePin | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  if (source.basis !== 'ORDER_TOTAL' || !Array.isArray(source.lines) || source.lines.length < 1)
    return null;
  const lines: StandardQuoteLine[] = [];
  for (const candidate of source.lines) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate))
      return null;
    const line = candidate as Record<string, unknown>;
    if (
      typeof line.description !== 'string' ||
      typeof line.quantity !== 'string' ||
      typeof line.unitCode !== 'string'
    )
      return null;
    try {
      const quantity = positive(line.quantity, 'quote quantity');
      lines.push({ description: line.description, quantity, unitCode: line.unitCode });
    } catch {
      return null;
    }
  }
  return { basis: 'ORDER_TOTAL', lines };
}

export function standardQuotePinForDecision(
  canonicalInput: JsonObject,
  linkedCalculationId: string | null,
): StandardQuotePin | null {
  const context =
    typeof canonicalInput.context === 'object' &&
    canonicalInput.context !== null &&
    !Array.isArray(canonicalInput.context)
      ? (canonicalInput.context as Record<string, unknown>)
      : {};
  const standardQuote = readStandardQuotePin(context.standardQuote);
  const sourceType = context.sourceType;
  const calculationId = context.costMatrixCalculationId;
  const hasMatrixMarker = sourceType === 'SPECIFICATION_MATRIX' || calculationId !== undefined;
  const hasStandardQuoteMarker = Object.hasOwn(context, 'standardQuote');
  if (linkedCalculationId) {
    if (
      sourceType !== 'SPECIFICATION_MATRIX' ||
      calculationId !== linkedCalculationId ||
      !standardQuote
    )
      throw new DomainError('conflict', '成本矩阵关联与冻结整单范围不一致');
    return standardQuote;
  }
  if (hasMatrixMarker || hasStandardQuoteMarker)
    throw new DomainError('conflict', '成本矩阵范围缺少真实矩阵关联');
  return null;
}

export function assertStandardQuoteLines(
  pin: StandardQuotePin,
  proposed: readonly Readonly<{ description?: string; quantity: string; unitCode?: string }>[],
): void {
  if (proposed.length !== pin.lines.length)
    throw new DomainError('conflict', '报价行与冻结成本范围不一致，请重新核算成本');
  for (const [index, expected] of pin.lines.entries()) {
    const line = proposed[index];
    if (!line) throw new DomainError('conflict', '报价数量、单位或规格变化，请重新核算成本');
    if (
      line.description !== expected.description ||
      normalizeDecimal(line.quantity) !== expected.quantity ||
      line.unitCode !== expected.unitCode
    )
      throw new DomainError('conflict', '报价数量、单位或规格变化，请重新核算成本');
  }
}

export function standardQuoteContext(pin: StandardQuotePin): JsonObject {
  return {
    basis: pin.basis,
    lines: pin.lines.map((line) => ({ ...line })),
  };
}

function fixedCostLine(
  key: string,
  description: string,
  quantity: string,
  unit: string,
  unitCost: string | undefined,
  currency: string,
) {
  return {
    key,
    description,
    quantity: { value: quantity, unit },
    unitCost: { amount: requiredUnitCost(unitCost, description), currency },
  };
}

export function matrixCostEngineLines(
  factorTrace: readonly JsonObject[],
  currency: string,
  input: MatrixQuoteCostInput,
  quoteLines: readonly StandardQuoteLine[],
): CostEngineInput['lines'] {
  const area = quoteLines[0]?.quantity;
  if (!area) throw new DomainError('invalid_request', '缺少草坪计价面积');
  const lines = factorTrace.map((factor) => {
    if (
      typeof factor.factorId !== 'string' ||
      typeof factor.factorName !== 'string' ||
      typeof factor.unitCode !== 'string' ||
      (typeof factor.quantity !== 'string' && typeof factor.quantity !== 'number') ||
      (typeof factor.unitPrice !== 'string' && typeof factor.unitPrice !== 'number')
    )
      throw new DomainError('conflict', '矩阵因子缺少数量、单位或价格，请重新核算');
    const quantity = normalizeDecimal(String(factor.quantity));
    const price = normalizeDecimal(String(factor.unitPrice));
    if (quantity.startsWith('-') || price.startsWith('-') || (quantity !== '0' && price === '0'))
      throw new DomainError('conflict', '矩阵因子数量或价格无效，请重新核算');
    return {
      key: factor.factorId,
      description: factor.factorName,
      quantity: { value: multiplyDecimal(quantity, area), unit: factor.unitCode },
      unitCost: { amount: price, currency },
    };
  });
  if (input.installationQuantity !== undefined)
    lines.push(
      fixedCostLine(
        'installation',
        '铺装施工服务',
        normalizeDecimal(input.installationQuantity),
        'M2',
        input.installationUnitCost,
        currency,
      ),
    );
  if (input.serviceQuantity !== undefined)
    lines.push(
      fixedCostLine(
        'service',
        '项目技术服务',
        normalizeDecimal(input.serviceQuantity),
        'EA',
        input.serviceUnitCost,
        currency,
      ),
    );
  return lines;
}
