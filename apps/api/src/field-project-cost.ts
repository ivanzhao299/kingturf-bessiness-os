import {
  addDecimal,
  calculateBasisPoints,
  multiplyDecimal,
  normalizeDecimal,
} from '@kingturf/domain';
import type { CostEngineInput, JsonObject } from '@kingturf/types';
import {
  FIELD_COST_CONTEXT,
  cnyNetPrice,
  costDecimal,
  costError,
  costObject,
  costText,
  coveragePackages,
  massByArea,
  turfTrial,
  turfUsage,
} from './turf-field-measurement.ts';

const kinds = {
  RUBBER: ['橡胶颗粒', 'KG'],
  SAND: ['石英砂', 'KG'],
  GLUE: ['安装胶水（桶）', 'EA'],
  PAD: ['减震垫', 'M2'],
  TAPE: ['接缝布', 'M'],
  WHITE: ['白草划线独立供货', 'M2'],
  INSTALL: ['安装施工', 'M2'],
  FREIGHT: ['国内运费（项）', 'EA'],
  SERVICE: ['其他服务（项）', 'EA'],
  PACKAGE: ['场地配套包', 'M2'],
} as const;
type FieldKind = keyof typeof kinds;
const isKind = (kind: unknown): kind is FieldKind =>
  typeof kind === 'string' && Object.hasOwn(kinds, kind);

function coveredArea(item: JsonObject, netArea: string): string {
  const area = item.area === undefined ? netArea : costDecimal(item.area, '覆盖面积');
  if (Number(area) > Number(netArea)) return costError('配套覆盖面积超过场地净面积');
  return area;
}

function quantities(kind: FieldKind, item: JsonObject, netArea: string) {
  switch (kind) {
    case 'RUBBER':
    case 'SAND': {
      const area = coveredArea(item, netArea);
      const rate = costDecimal(item.kgPerM2, '每平方米填充量（kg）');
      const packageKg =
        item.packageKg === undefined ? undefined : costDecimal(item.packageKg, '每袋重量（kg）');
      return massByArea(area, rate, packageKg);
    }
    case 'GLUE': {
      const area = coveredArea(item, netArea);
      const coverage = costDecimal(item.coverageM2, '每桶覆盖面积');
      const quantity = coveragePackages(area, coverage);
      return { required: area, quantity, coverageM2: coverage };
    }
    case 'PAD':
    case 'INSTALL':
    case 'PACKAGE': {
      const quantity = coveredArea(item, netArea);
      return { required: quantity, quantity };
    }
    default: {
      const quantity = costDecimal(item.quantity, '实测或约定数量');
      if ((kind === 'SERVICE' || kind === 'FREIGHT') && quantity.includes('.'))
        return costError('按项计价须填写正整数');
      return { required: quantity, quantity };
    }
  }
}

function accessories(project: JsonObject, netArea: string) {
  if (!Array.isArray(project.items) || project.items.length > Object.keys(kinds).length)
    return costError('场地配套行格式无效');
  const seen = new Set<string>();
  const included = new Set<string>();
  const lines = project.items.map((raw: unknown) => {
    const item = costObject(raw, '配套行');
    const kind = item.kind;
    if (!isKind(kind) || seen.has(kind)) return costError('配套类型无效或重复');
    seen.add(kind);
    if (kind === 'PACKAGE') {
      const parts = item.includes;
      if (!Array.isArray(parts) || parts.length === 0) return costError('配套包需要列明包含的行项');
      for (const part of parts) {
        if (!isKind(part) || part === 'PACKAGE' || included.has(part))
          return costError('配套包包含项无效或重复');
        included.add(part);
      }
    }
    const [title, unitCode] = kinds[kind];
    const description =
      item.spec === undefined ? title : `${title} · ${costText(item.spec, '配套规格')}`;
    const amounts = quantities(kind, item, netArea);
    if (amounts.quantity === '0') return costError('配套用量低于可计价精度');
    return { key: kind, description, unitCode, ...amounts };
  });
  if ([...included].some((part) => seen.has(part))) return costError('配套包和单列行项重复计费');
  return lines;
}

export function fieldProjectScope(raw: unknown) {
  const project = costObject(raw, '最终方案中的场地范围');
  const netArea = costDecimal(project.netArea, '场地净面积');
  const turfArea = costDecimal(project.turfArea, '草坪计价面积');
  const layout = costText(project.layout, '测量或排版依据');
  const turf = costObject(project.turf, '场地草坪规格');
  const label = costText(project.turfSpec, '草坪型号或规格');
  return {
    basis: 'PROJECT_TOTAL',
    netArea,
    turfArea,
    layout,
    currency: 'CNY',
    taxBasis: 'NET',
    usage: turfUsage(turf),
    lines: [
      {
        key: 'TURF',
        description: `草坪 · ${label}`,
        unitCode: 'M2',
        quantity: turfArea,
        required: netArea,
      },
      ...accessories(project, netArea),
    ],
  };
}

export function readFieldSpecification(specification: JsonObject) {
  const value = specification.fieldProject;
  if (value === undefined) return specification;
  let decoded: unknown = value;
  if (typeof value === 'string') {
    try {
      decoded = JSON.parse(value);
    } catch {
      return costError('场地范围 JSON 格式无效');
    }
  }
  const project = costObject(decoded, '场地范围');
  const scope = fieldProjectScope(project);
  const turf = costObject(project.turf, '草丝规格');
  for (const [source, expected] of [
    [specification.pileHeightMm, scope.usage.heightMm],
    [specification.dtex, turf.dtex],
    [specification.stitchRate, scope.usage.tuftsPerM2],
  ] as const) {
    if (source !== undefined && Number(source) !== Number(expected))
      return costError('场地草丝参数与技术方案的草高、纤度或簇密度不一致');
  }
  return { ...specification, fieldProject: project };
}

export function fieldProjectEngineInput(
  modelVersionId: string,
  specification: JsonObject,
  prices: unknown,
): CostEngineInput {
  const raw = readFieldSpecification(specification).fieldProject;
  const project = costObject(raw, '最终方案中的场地范围');
  const scope = fieldProjectScope(project);
  const pricing = costObject(prices, '场地取价');
  const turf = turfTrial(project.turf, pricing.turf);
  const additional = costObject(pricing.items, '配套取价');
  const expected = scope.lines.slice(1).map((line) => line.key);
  if (
    Object.keys(additional).length !== expected.length ||
    expected.some((key) => !Object.hasOwn(additional, key))
  )
    return costError('配套价格须与最终方案行项一一对应');
  const accessoryPrices = scope.lines.slice(1).map((line) => ({
    ...line,
    price: cnyNetPrice(additional[line.key], line.unitCode),
  }));
  const toCostLine = (
    key: string,
    description: string,
    quantity: string,
    unit: string,
    amount: string,
  ) => ({
    key,
    description,
    quantity: { value: quantity, unit },
    unitCost: { amount, currency: 'CNY' },
  });
  const [turfLine] = scope.lines;
  if (!turfLine) return costError('场地缺少草坪行');
  return {
    modelVersionId,
    currency: 'CNY',
    lines: [
      toCostLine('TURF', turfLine.description, scope.turfArea, 'M2', turf.costPerM2),
      ...accessoryPrices.map((line) =>
        toCostLine(line.key, line.description, line.quantity, line.unitCode, line.price.unitCost),
      ),
    ],
    context: {
      [FIELD_COST_CONTEXT]: { scope, specification: project, turf, accessoryPrices },
    },
  };
}

export function frozenProjectScope(input: JsonObject | undefined) {
  const context = input?.context;
  if (
    context === undefined ||
    context === null ||
    typeof context !== 'object' ||
    Array.isArray(context)
  )
    return undefined;
  const project = (context as JsonObject)[FIELD_COST_CONTEXT];
  return project === undefined
    ? undefined
    : costObject(costObject(project, '项目成本').scope, '冻结场地范围');
}

export function checkFieldQuoteScope(
  scope: JsonObject | undefined,
  fieldProject: true | undefined,
  {
    lines,
    subtotal,
    discount,
  }: {
    lines: readonly { description: string; quantity: string; unitCode: string }[];
    subtotal: string;
    discount: string;
  },
) {
  if (!scope && !fieldProject) return;
  if (scope?.basis !== 'PROJECT_TOTAL' || !Array.isArray(scope.lines))
    return costError('场地报价须引用项目整单成本');
  if (!fieldProject) return costError('项目整单成本须通过场地报价提交');
  if (scope.lines.length !== lines.length) return costError('报价行与冻结场地范围不一致');
  for (const [i, line] of lines.entries()) {
    const pin = costObject(scope.lines[i], '冻结场地行');
    if (
      pin.description !== line.description ||
      pin.quantity !== normalizeDecimal(line.quantity) ||
      pin.unitCode !== line.unitCode
    )
      return costError('报价数量、单位或规格变化，请重新核算项目成本');
  }
  if (Number(addDecimal(subtotal, `-${discount}`)) <= 0)
    return costError('折扣后报价金额必须大于零');
}

export function fieldQuoteTotals(raw: JsonObject) {
  if (!Array.isArray(raw.lines) || raw.lines.length < 1 || raw.lines.length > 11)
    return costError('场地报价行数无效');
  const lines = raw.lines.map((value: unknown) => {
    const item = costObject(value, '报价行');
    const quantity = costDecimal(item.quantity, '报价数量');
    const unitPrice = costDecimal(item.unitPrice, '销售单价', true);
    return {
      description: costText(item.description, '报价规格'),
      unitCode: costText(item.unitCode, '报价单位'),
      quantity,
      unitPrice,
      total: multiplyDecimal(quantity, unitPrice),
    };
  });
  const subtotal = lines.reduce((sum, line) => addDecimal(sum, line.total), '0');
  const percent = costDecimal(raw.discountPercent, '折扣百分比', true);
  if (Number(percent) >= 100) return costError('折扣率须低于 100%');
  // 折扣率最多四位小数，以便百分数转为六位定点比率，避免静默丢位。
  if ((percent.split('.')[1]?.length ?? 0) > 4) return costError('折扣百分比最多四位小数');
  const discount = multiplyDecimal(subtotal, normalizeDecimal((Number(percent) / 100).toFixed(6)));
  const total = addDecimal(subtotal, `-${discount}`);
  const costTotal = costDecimal(raw.costTotal, '整单成本', true);
  const margin = addDecimal(total, `-${costTotal}`);
  return {
    lines,
    subtotal,
    discount,
    total,
    margin,
    costTotal,
    marginBasisPoints: calculateBasisPoints(margin, total),
    discountBasisPoints: calculateBasisPoints(discount, subtotal),
  };
}
