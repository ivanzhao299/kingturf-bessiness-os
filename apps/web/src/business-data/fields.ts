import type { FormSectionField } from '@kingturf/ui';

export const kinds = {
  supplier: '供应商',
  offering: '供货品项',
  customer: '客户',
  sale: '销售流水',
  'sales-amount': '销售金额组',
  dispatch: '发货核对',
  receipt: '回款待确认',
  opening: '期初待确认',
} as const;
export type Kind = keyof typeof kinds;
export type Source = { fileHash: string; sheet: string; rowKey: string };
export type LedgerRow = {
  id: string;
  payload: Record<string, unknown>;
  version: number;
  file_hash: string;
  source_sheet: string;
  source_row_key: string;
};

const text = (name: string, label: string, required = false): FormSectionField => ({
  name,
  label,
  required,
  maxLength: 500,
});
const number = (name: string, label: string, required = true): FormSectionField => ({
  name,
  label,
  required,
  type: 'number',
  step: 0.000001,
  min: 0,
});
const date: FormSectionField = { name: 'date', label: '日期', type: 'date', required: true };
const customer = text('customer', '客户名称', true);
const document = text('document', '单据号', true);
const amount = number('amount', '金额（人民币）');
const evidence = text('evidence', '凭证或来源说明');
const quantity = number('quantity', '数量');
const unit = text('unit', '单位');

export const fields: Record<Kind, readonly FormSectionField[]> = {
  supplier: [
    text('name', '供应商名称', true),
    text('address', '地址'),
    text('contact', '联系人'),
    text('phone', '电话'),
  ],
  offering: [
    text('supplierName', '供应商名称', true),
    text('name', '品项名称', true),
    text('specification', '规格'),
    { ...unit, required: true },
    number('taxInclusivePrice', '含税单价（人民币）', false),
  ],
  customer: [text('name', '客户名称', true)],
  sale: [
    date,
    document,
    { ...customer, required: false },
    text('product', '产品'),
    text('specification', '规格'),
    quantity,
    unit,
    text('amountGroup', '关联金额组编号'),
  ],
  'sales-amount': [
    text('groupKey', '金额组编号', true),
    customer,
    amount,
    {
      name: 'sourceRowKeys',
      label: '销售来源行（每行一个）',
      required: true,
      type: 'textarea',
      fullWidth: true,
    },
  ],
  dispatch: [
    date,
    { ...document, required: false },
    quantity,
    { ...unit, required: true },
    { name: 'paymentNote', label: '原表付款备注', type: 'textarea', maxLength: 2000 },
  ],
  receipt: [date, customer, amount, evidence],
  opening: [
    date,
    customer,
    amount,
    {
      name: 'direction',
      label: '方向',
      type: 'select',
      required: true,
      options: [
        { value: 'RECEIVABLE', label: '应收' },
        { value: 'ADVANCE', label: '预收' },
      ],
    },
    evidence,
  ],
};
export const commonFields: readonly FormSectionField[] = [
  text('businessLabel', '原业务主体标记'),
  { name: 'note', label: '备注', type: 'textarea', maxLength: 2000, fullWidth: true },
];
export const isFinance = (kind: Kind) => kind === 'receipt' || kind === 'opening';
export const display = (value: unknown): string => {
  if (Array.isArray(value)) return value.map(String).join('、');
  if (value === 'RECEIVABLE') return '应收';
  if (value === 'ADVANCE') return '预收';
  return typeof value === 'string' && value !== '' ? value : '待确认';
};

export function displayCny(value: unknown): string {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/u.test(value)) return '待确认';
  const [whole = '0', fraction = ''] = value.split('.');
  const grouped = whole.replace(/\B(?=(?:\d{3})+(?!\d))/gu, ',');
  return `¥${grouped}.${fraction.padEnd(2, '0')}`;
}

export function toRecord(
  kind: Kind,
  values: Readonly<Record<string, string>>,
  source: Source,
  previous?: LedgerRow,
) {
  const valueFor = (name: string) => {
    const value = values[name]?.trim();
    return value === '' ? null : (value ?? null);
  };
  const payload = Object.fromEntries(
    [...fields[kind], ...commonFields].map(({ name }) => [name, valueFor(name)]),
  ) as Record<string, unknown>;
  payload.note ??= '';
  if (kind === 'dispatch') {
    payload.paymentNote ??= '';
    payload.matchedSaleId = previous?.payload.matchedSaleId ?? null;
  }
  if (kind === 'sales-amount')
    payload.sourceRowKeys = (values.sourceRowKeys ?? '')
      .split(/\r?\n/u)
      .map((row) => row.trim())
      .filter(Boolean);
  if (isFinance(kind)) payload.status = 'PENDING';
  return { kind, currency: 'CNY', source, payload };
}
