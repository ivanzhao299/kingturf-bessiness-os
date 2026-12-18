import { describe, expect, it } from 'vitest';
import { calculateCost } from '@kingturf/domain';
import {
  checkFieldQuoteScope,
  fieldProjectEngineInput,
  fieldProjectScope,
  fieldQuoteTotals,
  frozenProjectScope,
  readFieldSpecification,
} from '../src/field-project-cost.ts';
import { cnyNetPrice, turfTrial, turfUsage } from '../src/turf-field-measurement.ts';
import {
  c01Prices,
  c01Turf,
  q01Prices,
  q01Project,
  q01Sale,
  unitRate,
} from './fixtures/field-samples.ts';

describe('C01 草丝定额', () => {
  it('复现基准与收缩对照，并保持等价针数及草高单位', () => {
    const result = turfTrial(c01Turf, c01Prices);
    expect(result).toMatchObject({
      tuftsPerM2: '10500',
      tuftLengthMm: '58.25',
      theoreticalGPerM2: '489.3',
      wasteGPerM2: '14.679',
      shrinkGPerM2: '0',
      yarnKgPerM2: '0.503979',
      costPerM2: '10.467748',
    });
    expect(turfTrial({ ...c01Turf, shrinkPercent: '4' }, c01Prices)).toMatchObject({
      shrinkGPerM2: '16.8',
      yarnKgPerM2: '0.520779',
      costPerM2: '10.669348',
    });
    expect(
      turfUsage({
        ...c01Turf,
        stitchUnit: 'PER_10_CM',
        stitches: '16',
        height: '2.5',
        heightUnit: 'CM',
      }),
    ).toEqual(turfUsage(c01Turf));
    expect(
      turfUsage({ ...c01Turf, rowUnit: 'INCH_FRACTION', rows: '3', gaugeDenominator: '8' })
        .rowsPerM,
    ).toBe('104.986876');
  });
  it.each([
    { allowanceMm: '' },
    { shrinkPercent: undefined },
    { wastePercent: '-1' },
    { stitches: '0' },
    { rowUnit: 'INCH_FRACTION', gaugeDenominator: '0' },
    { heightUnit: '' },
  ])('参数缺失或超界时报错 %#', (patch) => {
    expect(() => turfUsage({ ...c01Turf, ...patch })).toThrow();
  });
  it('拒绝重复费用和未知价格单位', () => {
    expect(() =>
      turfTrial(c01Turf, { ...c01Prices, factors: [c01Prices.factors[0], c01Prices.factors[0]] }),
    ).toThrow('重复');
    expect(() => cnyNetPrice(unitRate('10', ''), 'KG')).toThrow('单位');
    expect(() => cnyNetPrice({ ...unitRate('10', 'KG'), taxBasis: 'GROSS' }, 'KG')).toThrow('未税');
    expect(cnyNetPrice(unitRate('2000', 'TON'), 'KG').unitCost).toBe('2');
  });
});

describe('Q01 场地项目', () => {
  it('冻结计价范围后按项目汇总，按现有六位小数及基点算毛利', () => {
    const input = fieldProjectEngineInput('model', { fieldProject: q01Project }, q01Prices);
    const result = calculateCost(input, []);
    expect(result.lines.map((line) => line.total.amount)).toEqual([
      '5166.3528',
      '450',
      '1089',
      '160',
      '1452',
      '36',
      '135',
      '968',
      '250',
    ]);
    expect(result.total).toBe('9706.3528');
    const scope = fieldProjectScope(q01Project);
    expect(scope.lines.find((line) => line.key === 'RUBBER')).toMatchObject({
      required: '363',
      quantity: '375',
      unitCode: 'KG',
    });
    expect(scope.lines.find((line) => line.key === 'GLUE')).toMatchObject({
      quantity: '2',
      unitCode: 'EA',
    });
    const quote = fieldQuoteTotals({
      lines: scope.lines.map((line) => ({
        ...line,
        unitPrice: q01Sale[line.key as keyof typeof q01Sale],
      })),
      discountPercent: '5',
      costTotal: result.total,
    });
    expect(quote).toMatchObject({
      subtotal: '16099',
      discount: '804.95',
      total: '15294.05',
      margin: '5587.6972',
      marginBasisPoints: 3653,
      discountBasisPoints: 500,
    });
    const pinned = frozenProjectScope({ context: input.context });
    expect(() => {
      checkFieldQuoteScope(pinned, true, quote);
    }).not.toThrow();
    expect(() => {
      checkFieldQuoteScope(pinned, undefined, quote);
    }).toThrow('场地报价提交');
    expect(() => {
      checkFieldQuoteScope(undefined, true, quote);
    }).toThrow('项目整单成本');
    const changed = quote.lines.map((line, i) => (i === 0 ? { ...line, quantity: '127' } : line));
    expect(() => {
      checkFieldQuoteScope(pinned, true, { ...quote, lines: changed });
    }).toThrow('重新核算');
  });
  it.each([
    ['25', '25', '1'],
    ['25.01', '50', '1'],
    ['120', '125', '1'],
    ['120.01', '125', '2'],
  ])('边界 %s㎡按包和覆盖规则结算', (area, kg, ea) => {
    const scope = fieldProjectScope({
      ...q01Project,
      netArea: area,
      items: [
        { kind: 'RUBBER', kgPerM2: '1', packageKg: '25' },
        { kind: 'GLUE', coverageM2: '120' },
        { kind: 'SAND', kgPerM2: '1' },
      ],
    });
    expect(scope.lines.map((line) => line.quantity)).toEqual(['126', kg, ea, area]);
  });
  it('拒绝包价重复、缺价、报价基础与技术方案不一致', () => {
    expect(() =>
      fieldProjectScope({
        ...q01Project,
        items: [...q01Project.items, { kind: 'PACKAGE', includes: ['GLUE'] }],
      }),
    ).toThrow('重复计费');
    expect(() =>
      fieldProjectEngineInput('model', { fieldProject: q01Project }, { ...q01Prices, items: {} }),
    ).toThrow('一一对应');
    expect(() => readFieldSpecification({ fieldProject: q01Project, dtex: 13000 })).toThrow(
      '不一致',
    );
    expect(fieldProjectScope({ ...q01Project, items: [] }).lines).toHaveLength(1);
  });
});
