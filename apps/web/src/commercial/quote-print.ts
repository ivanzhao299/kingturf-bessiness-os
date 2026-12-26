import { textValue, recordValue } from '../shared/business-format';
import { businessStateLabel } from '../shared/business-labels';

const requiredText = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

function assertCustomerPrint(quote: Record<string, unknown>): void {
  if (
    requiredText(quote.quoteNumber) === null ||
    quote.status !== 'ISSUED' ||
    typeof quote.revision !== 'number' ||
    !Number.isSafeInteger(quote.revision) ||
    requiredText(quote.issuedAt) === null ||
    requiredText(quote.validUntil) === null ||
    requiredText(quote.currency) === null ||
    requiredText(quote.subtotal) === null ||
    requiredText(quote.discount) === null ||
    requiredText(quote.total) === null ||
    typeof quote.fieldProject !== 'boolean' ||
    !Array.isArray(quote.lines) ||
    quote.lines.length === 0
  )
    throw new Error('签发报价缺少完整客户打印字段，已停止生成正式报价单');
  for (const value of quote.lines) {
    const line = recordValue(value);
    if (
      requiredText(line.description) === null ||
      requiredText(line.quantity) === null ||
      requiredText(line.unitCode) === null ||
      requiredText(line.unitPrice) === null ||
      requiredText(line.total) === null
    )
      throw new Error('签发报价行项目不完整，已停止生成正式报价单');
  }
}

export const customerQuoteDateText = (value: unknown, kind: 'issued' | 'valid-until'): string => {
  const parsed = new Date(textValue(value, ''));
  if (!Number.isFinite(parsed.getTime())) return '';
  return kind === 'valid-until'
    ? parsed.toISOString().slice(0, 10)
    : parsed.toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });
};

export function printIssuedQuote(
  quote: Record<string, unknown>,
  target: Window = globalThis.window,
): void {
  assertCustomerPrint(quote);
  const popup = target;
  const fieldProject = quote.fieldProject === true;
  popup.document.title = `${textValue(quote.quoteNumber, '')}-第${textValue(quote.revision, '')}版`;
  const style = popup.document.createElement('style');
  style.textContent = `
    @page { size: A4; margin: 16mm 18mm; }
    * { box-sizing: border-box; }
    body { margin: 0; color: #263a31; font: 13px/1.55 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; }
    header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; color: #176846; }
    h1 { margin: 0; font-size: 28px; letter-spacing: .04em; }
    h2 { margin: 0; font-size: 24px; font-weight: 500; }
    .meta, .lines { width: 100%; border-collapse: collapse; table-layout: fixed; margin-top: 22px; }
    th, td { padding: 8px; border: 1px solid #dce5e0; text-align: left; overflow-wrap: anywhere; vertical-align: top; }
    th { background: #176846; color: white; font-weight: 600; }
    .lines th:first-child { padding-inline: 3px; }
    .meta td:nth-child(odd) { background: #f2f6f4; font-weight: 600; }
    .totals { width: 60%; margin: 18px 0 0 auto; }
    .totals div { display: flex; justify-content: space-between; gap: 12px; padding: 5px 0; }
    .totals strong { text-align: right; overflow-wrap: anywhere; min-width: 0; }
    .grand { border-top: 2px solid #176846; color: #176846; font-size: 18px; }
    footer { margin-top: 24px; border-top: 1px solid #dce5e0; padding-top: 7px; color: #71847a; font-size: 9px; }
    @media screen {
      body { max-width: 1000px; margin: 0 auto; padding: 12px; }
    }
    @media screen and (max-width: 600px) {
      header { flex-wrap: wrap; }
      h2 { font-size: 20px; }
      .meta, .meta tbody { display: block; }
      .meta tr { display: grid; grid-template-columns: 7em minmax(0, 1fr); }
      .meta td, .lines td { padding: 6px; }
      .lines, .lines tbody, .lines tr, .lines td { display: block; }
      .lines { border: 0; table-layout: auto; }
      .lines thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
      .meta colgroup, .lines colgroup { display: none; }
      .lines tbody tr { border: 1px solid #dce5e0; margin-bottom: 12px; }
      .lines td { display: grid; grid-template-columns: 5.5em minmax(0, 1fr); gap: 8px; border: 0; }
      .lines td::before { content: attr(data-label); color: #176846; font-weight: 600; }
      .totals { width: 100%; }
    }
    @media print {
      body { font-size: 11pt; }
      .lines { table-layout: auto; }
      .lines colgroup { display: none; }
      .lines th, .lines td { padding-inline: 4px; }
      .lines th { color: #174b35; background: #f2f6f4; white-space: nowrap; }
      .lines td:nth-child(3), .lines td:nth-child(n+5), .totals strong { white-space: nowrap; }
      .lines.compact { font-size: 9pt; }
      thead { display: table-header-group; }
      tr, .totals, footer { break-inside: avoid; }
    }
  `;
  popup.document.head.append(style);
  const body = popup.document.body;
  body.replaceChildren();
  const header = popup.document.createElement('header');
  const brand = popup.document.createElement('div');
  const brandName = popup.document.createElement('h1');
  brandName.textContent = '金特夫';
  const brandSubtitle = popup.document.createElement('small');
  brandSubtitle.textContent = '企业经营管理系统';
  brand.append(brandName, brandSubtitle);
  const title = popup.document.createElement('h2');
  title.textContent = fieldProject ? '场地报价单（人民币未税）' : '正式报价单';
  header.append(brand, title);

  const metadata = popup.document.createElement('table');
  metadata.className = 'meta';
  const metadataValues = [
    '报价编号',
    textValue(quote.quoteNumber, ''),
    '版本 / 状态',
    `第 ${textValue(quote.revision, '')} 版 / ${businessStateLabel('ISSUED')}`,
    '签发日期',
    customerQuoteDateText(quote.issuedAt, 'issued'),
    '有效期至',
    customerQuoteDateText(quote.validUntil, 'valid-until'),
  ];
  const metadataColumns = popup.document.createElement('colgroup');
  for (const width of ['18%', '32%', '18%', '32%']) {
    const col = popup.document.createElement('col');
    col.style.width = width;
    metadataColumns.append(col);
  }
  metadata.append(metadataColumns);
  const metadataBody = popup.document.createElement('tbody');
  for (let index = 0; index < metadataValues.length; index += 4) {
    const row = popup.document.createElement('tr');
    for (const value of metadataValues.slice(index, index + 4)) {
      const cell = popup.document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    metadataBody.append(row);
  }
  metadata.append(metadataBody);

  const heading = popup.document.createElement('h3');
  heading.textContent = '报价明细';
  const table = popup.document.createElement('table');
  table.className = 'lines';
  const labels = ['序号', '产品 / 服务', '数量', '单位', '单价', '金额'];
  const columns = popup.document.createElement('colgroup');
  for (const width of ['7%', '27%', '12%', '9%', '21%', '24%']) {
    const col = popup.document.createElement('col');
    col.style.width = width;
    columns.append(col);
  }
  table.append(columns);
  const tableHead = popup.document.createElement('tr');
  for (const label of labels) {
    const cell = popup.document.createElement('th');
    cell.textContent = label;
    tableHead.append(cell);
  }
  const head = popup.document.createElement('thead');
  head.append(tableHead);
  table.append(head);
  const tableBody = popup.document.createElement('tbody');
  const lines = quote.lines as readonly unknown[];
  lines.forEach((line, index) => {
    const item = recordValue(line);
    const row = popup.document.createElement('tr');
    for (const [column, value] of [
      String(index + 1),
      textValue(item.description, ''),
      textValue(item.quantity, ''),
      textValue(item.unitCode, ''),
      textValue(item.unitPrice, ''),
      textValue(item.total, ''),
    ].entries()) {
      const cell = popup.document.createElement('td');
      // Leave space for full-precision quantities and prices on the same A4 sheet.
      if ((column === 2 || column >= 4) && value.length > 18) table.classList.add('compact');
      cell.dataset.label = labels[column] ?? '';
      cell.textContent = value;
      row.append(cell);
    }
    tableBody.append(row);
  });
  table.append(tableBody);

  const totals = popup.document.createElement('section');
  totals.className = 'totals';
  for (const [label, value, className] of [
    ['报价小计', textValue(quote.subtotal, ''), ''],
    ['整单折扣', `- ${textValue(quote.discount, '')}`, ''],
    ['报价总额', textValue(quote.total, ''), 'grand'],
  ] as const) {
    const row = popup.document.createElement('div');
    row.className = className;
    const labelNode = popup.document.createElement('span');
    labelNode.textContent = label;
    const valueNode = popup.document.createElement('strong');
    valueNode.textContent = `${textValue(quote.currency, '')} ${value}`;
    row.append(labelNode, valueNode);
    totals.append(row);
  }
  const footer = popup.document.createElement('footer');
  footer.textContent = '金特夫 KingTurf · 系统签发报价 · 签发版本只读';
  body.append(header, metadata, heading, table, totals, footer);
  popup.focus();
  popup.print();
}
