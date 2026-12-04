import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DomainError } from '@kingturf/domain';

const text = z.string().trim().min(1).max(500);
const optionalText = text.nullable().default(null);
const decimal = z.string().regex(/^(?:0|[1-9]\d{0,15})(?:\.\d{1,6})?$/u);
const date = z.iso.date();
const common = { note: z.string().max(2000).default(''), businessLabel: optionalText };
const source = z.strictObject({
  fileHash: z.string().regex(/^[a-f0-9]{64}$/u),
  sheet: text,
  rowKey: text,
});
const payloads = {
  supplier: z.strictObject({
    name: text,
    address: optionalText,
    contact: optionalText,
    phone: optionalText,
    ...common,
  }),
  offering: z.strictObject({
    supplierName: text,
    name: text,
    specification: optionalText,
    unit: text,
    taxInclusivePrice: decimal.nullable(),
    ...common,
  }),
  customer: z.strictObject({ name: text, ...common }),
  sale: z.strictObject({
    date,
    document: text,
    customer: optionalText,
    product: optionalText,
    specification: optionalText,
    quantity: decimal,
    unit: optionalText,
    amountGroup: optionalText,
    ...common,
  }),
  'sales-amount': z.strictObject({
    groupKey: text,
    customer: text,
    amount: decimal,
    sourceRowKeys: z.array(text).min(1).max(500),
    ...common,
  }),
  dispatch: z.strictObject({
    date,
    document: optionalText,
    quantity: decimal,
    unit: text,
    paymentNote: z.string().max(2000).default(''),
    matchedSaleId: z.uuid().nullable().default(null),
    ...common,
  }),
  receipt: z.strictObject({
    date,
    customer: text,
    amount: decimal,
    evidence: optionalText,
    status: z.literal('PENDING'),
    ...common,
  }),
  opening: z.strictObject({
    date,
    customer: text,
    amount: decimal,
    direction: z.enum(['RECEIVABLE', 'ADVANCE']),
    evidence: optionalText,
    status: z.literal('PENDING'),
    ...common,
  }),
};
export const recordKinds = Object.keys(payloads) as (keyof typeof payloads)[];
export type RecordKind = keyof typeof payloads;
export type DataRecord = {
  kind: RecordKind;
  currency: 'CNY';
  source: z.infer<typeof source>;
  payload: Record<string, unknown>;
};
const envelope = z.strictObject({
  kind: z.enum([
    'supplier',
    'offering',
    'customer',
    'sale',
    'sales-amount',
    'dispatch',
    'receipt',
    'opening',
  ]),
  currency: z.literal('CNY'),
  source,
  payload: z.unknown(),
});

export function parseRecord(input: unknown): DataRecord {
  const item = envelope.safeParse(input);
  if (!item.success)
    throw new DomainError('invalid_request', '台账格式不正确，请检查来源、类型和人民币币种');
  const payload = payloads[item.data.kind].safeParse(item.data.payload);
  if (!payload.success)
    throw new DomainError('invalid_request', '台账字段不完整或格式不正确；缺失值应保留待确认');
  return { ...item.data, payload: payload.data };
}

export function parseBatch(input: unknown): DataRecord[] {
  const batch = z.strictObject({ records: z.array(z.unknown()).min(1).max(500) }).safeParse(input);
  if (!batch.success) throw new DomainError('invalid_request', '每批应包含 1 至 500 条记录');
  const records = batch.data.records.map(parseRecord);
  const keys = records.map((r) => JSON.stringify([r.source, r.kind]));
  if (new Set(keys).size !== keys.length) throw new DomainError('conflict', '批次内存在重复来源行');
  return records;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonical(item)]),
  );
}

export function canonicalHash(input: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(input)))
    .digest('hex');
}

export const capabilityFor = (kind: RecordKind) =>
  kind === 'receipt' || kind === 'opening'
    ? 'business-data:finance-draft'
    : 'business-data:maintain';

export function previewBatch(records: readonly DataRecord[]) {
  const counts = Object.fromEntries(recordKinds.map((kind) => [kind, 0])) as Record<
    RecordKind,
    number
  >;
  let salesTotal = 0n;
  let missingCustomer = 0;
  let missingSalesAmount = 0;
  for (const record of records) {
    counts[record.kind]++;
    if (record.kind === 'sale') {
      if (record.payload.customer === null) missingCustomer++;
      if (record.payload.amountGroup === null) missingSalesAmount++;
    }
    if (record.kind === 'sales-amount') {
      const [whole = '0', fraction = ''] = String(record.payload.amount).split('.');
      salesTotal += BigInt(whole + fraction.padEnd(6, '0'));
    }
  }
  const whole = salesTotal / 1000000n;
  const fraction = String(salesTotal % 1000000n)
    .padStart(6, '0')
    .replace(/0+$/u, '')
    .padEnd(2, '0');
  return {
    counts,
    missingCustomer,
    missingSalesAmount,
    salesTotal: counts['sales-amount'] ? `${String(whole)}.${fraction}` : null,
  };
}
