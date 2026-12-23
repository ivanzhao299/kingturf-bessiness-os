import { describe, expect, it } from 'vitest';
import { calculateBasisPoints, calculateCost } from '@kingturf/domain';
import type { JsonObject } from '@kingturf/types';
import {
  assertStandardQuoteLines,
  matrixCostEngineLines,
  matrixQuoteCostLines,
  standardQuoteContext,
  standardQuotePinForDecision,
} from '../src/standard-quote-cost.ts';

describe('matrix cost pinned to a standard quote total', () => {
  it.each(['1', '100', '1000'])('multiplies per-square-metre factors at %s m²', (area) => {
    const request = { costBasis: 'PER_M2', turfArea: area } as const;
    const quoteLines = matrixQuoteCostLines(request);
    const engineLines = matrixCostEngineLines(
      [{ factorId: 'grass', factorName: 'Grass', quantity: '1', unitCode: 'KG', unitPrice: '40' }],
      'CNY',
      request,
      quoteLines,
    );
    const cost = calculateCost(
      { modelVersionId: 'model', currency: 'CNY', lines: engineLines, context: {} },
      [],
    );
    const salesTotal = String(Number(area) * 70);
    const grossMargin = String(Number(salesTotal) - Number(cost.total));
    expect(cost.total).toBe(String(Number(area) * 40));
    expect(calculateBasisPoints(grossMargin, salesTotal)).toBe(4285);
  });

  it('adds per-line installation and service once before the published model rules', () => {
    const request = {
      costBasis: 'PER_M2',
      turfArea: '100',
      installationQuantity: '100',
      installationUnitCost: '3',
      serviceQuantity: '1',
      serviceUnitCost: '100',
    } as const;
    const quoteLines = matrixQuoteCostLines(request);
    const engineLines = matrixCostEngineLines(
      [{ factorId: 'grass', factorName: 'Grass', quantity: '1', unitCode: 'KG', unitPrice: '40' }],
      'CNY',
      request,
      quoteLines,
    );
    const result = calculateCost(
      { modelVersionId: 'model', currency: 'CNY', lines: engineLines, context: {} },
      [
        {
          when: { op: 'literal', value: true },
          adjustment: { kind: 'ADD', value: '100' },
          reason: 'fixed overhead',
        },
      ],
    );
    expect(result.subtotal).toBe('4400');
    expect(result.total).toBe('4500');
  });

  it('requires paired positive add-on quantities and prices', () => {
    expect(() =>
      matrixQuoteCostLines({
        costBasis: 'PER_M2',
        turfArea: '100',
        installationQuantity: '100',
      }),
    ).toThrow('安装施工数量和单位成本必须同时填写');
    expect(() =>
      matrixQuoteCostLines({
        costBasis: 'PER_M2',
        turfArea: '100',
        serviceQuantity: '1',
        serviceUnitCost: '0',
      }),
    ).toThrow('serviceUnitCost must be greater than zero');
  });

  it('requires the actual matrix calculation id and exact frozen quote rows', () => {
    const pin = standardQuoteContext({
      basis: 'ORDER_TOTAL',
      lines: [{ description: '人造草坪系统', quantity: '100', unitCode: 'M2' }],
    });
    const canonicalInput = {
      context: {
        sourceType: 'SPECIFICATION_MATRIX',
        costMatrixCalculationId: 'calc-1',
        standardQuote: pin,
      },
    } as unknown as JsonObject;
    const verified = standardQuotePinForDecision(canonicalInput, 'calc-1');
    if (!verified) throw new Error('Expected a verified standard quote pin');
    expect(() => standardQuotePinForDecision(canonicalInput, null)).toThrow(
      '成本矩阵范围缺少真实矩阵关联',
    );
    expect(() => standardQuotePinForDecision(canonicalInput, 'calc-2')).toThrow(
      '成本矩阵关联与冻结整单范围不一致',
    );
    expect(() => {
      assertStandardQuoteLines(verified, [
        { description: '人造草坪系统', quantity: '8050', unitCode: 'M2' },
      ]);
    }).toThrow('报价数量、单位或规格变化，请重新核算成本');
  });
  it('applies the fixed fee only once, then applies a multiplier to the order amount', () => {
    const input = { costBasis: 'PER_M2', turfArea: '100' } as const;
    const lines = matrixCostEngineLines(
      [
        {
          factorId: 'A',
          factorName: 'Turf',
          quantity: '0.5',
          unitPrice: '80.000000',
          unitCode: 'KG',
        },
      ],
      'CNY',
      input,
      matrixQuoteCostLines(input),
    );
    const engine = { modelVersionId: 'model', currency: 'CNY', lines, context: {} };
    const fixed = {
      when: { op: 'literal', value: true },
      adjustment: { kind: 'ADD', value: '100' },
      reason: 'per order',
    } as const;
    expect(calculateCost(engine, [fixed]).total).toBe('4100');
    expect(
      calculateCost(engine, [fixed, { ...fixed, adjustment: { kind: 'MULTIPLY', value: '1.025' } }])
        .total,
    ).toBe('4202.5');
    expect(() =>
      matrixCostEngineLines(
        [{ factorId: 'A', factorName: 'Turf', quantity: '1', unitCode: 'KG' }],
        'CNY',
        input,
        matrixQuoteCostLines(input),
      ),
    ).toThrow('请重新核算');
  });
  it('blocks legacy matrix evidence and malformed links without affecting unrelated order costs', () => {
    expect(() =>
      standardQuotePinForDecision(
        { context: { sourceType: 'SPECIFICATION_MATRIX', costMatrixCalculationId: 'old' } },
        'old',
      ),
    ).toThrow('冻结整单范围不一致');
    expect(() => standardQuotePinForDecision({ context: {} }, 'old')).toThrow('冻结整单范围不一致');
    expect(() => standardQuotePinForDecision({ context: { standardQuote: null } }, null)).toThrow(
      '缺少真实矩阵关联',
    );
    expect(standardQuotePinForDecision({ context: {} }, null)).toBeNull();
  });
});
