import { el } from '../dom';

type QuoteLine = Readonly<{
  id: string;
  line_number: number;
  description: string;
  quantity: string;
  unit_code: string;
  unit_price: string;
  netTotal: string;
}>;
type Item = Readonly<{ id: string; sku: string; name: string; base_unit_code: string }>;
type Conversion = Readonly<{
  sales_unit_code: string;
  base_unit_code: string;
  conversion_factor: string;
}>;
export type ReleaseOptions = Readonly<{
  quoteRevisionId: string;
  quoteSnapshotId: string;
  customerId: string;
  opportunityId: string;
  quoteNumber: string;
  currency: string;
  total: string;
  lines: readonly QuoteLine[];
  creditDecisions: readonly Readonly<{ id: string; valid_until: string }>[];
  contracts: readonly Readonly<{
    id: string;
    contract_number: string;
    signature_evidence_id: string;
    payment_plan_version_id: string;
  }>[];
  itemVersions: readonly Item[];
  unitConversions: readonly Conversion[];
}>;
type LineControl = Readonly<{
  source: QuoteLine;
  kind: HTMLSelectElement;
  item: HTMLSelectElement;
  due: HTMLInputElement;
}>;

function buildOrderLines(
  lineControls: readonly LineControl[],
  options: ReleaseOptions,
): Record<string, unknown>[] {
  return lineControls.map(({ source, kind, item, due }) => {
    const product = kind.value === 'PRODUCT';
    const material = product
      ? options.itemVersions.find((version) => version.id === item.value)
      : undefined;
    const conversion = material
      ? options.unitConversions.find(
          (candidate) =>
            candidate.sales_unit_code === source.unit_code &&
            candidate.base_unit_code === material.base_unit_code,
        )
      : undefined;
    if (product && (!material || !conversion || !due.value)) {
      throw new Error(`报价第 ${String(source.line_number)} 行缺少受控物料、换算或日期`);
    }
    const line: Record<string, unknown> = {
      quoteLineId: source.id,
      lineKind: product ? 'PRODUCT' : 'SERVICE',
      description: source.description,
      quantity: source.quantity,
      unitPrice: source.unit_price,
      total: source.netTotal,
      salesUnitCode: source.unit_code,
    };
    if (product && material && conversion) {
      line.itemVersionId = material.id;
      line.baseUnitCode = material.base_unit_code;
      line.conversionFactor = conversion.conversion_factor;
      line.requiredAt = due.value;
    }
    return line;
  });
}

const labeled = (title: string, control: HTMLElement): HTMLLabelElement => {
  const label = el('label', 'form-field');
  label.append(el('span', '', title), control);
  return label;
};
const picker = (items: readonly Readonly<{ value: string; label: string }>[]) => {
  const control = el('select');
  for (const item of items) {
    const option = el('option', '', item.label);
    option.value = item.value;
    control.append(option);
  }
  control.required = true;
  return control;
};

export function openOrderReleaseForm(
  host: HTMLElement,
  options: ReleaseOptions,
  onSubmit: (payload: Record<string, unknown>) => Promise<void>,
): void {
  if (!options.lines.length || !options.creditDecisions.length || !options.contracts.length)
    throw new Error('所选报价缺少行、有效信用决定或已签付款计划');
  const dialog = el('dialog', 'form-dialog order-release-dialog');
  const form = el('form', 'entity-form');
  const heading = el('div', 'dialog-heading');
  heading.append(
    el('p', 'eyebrow', '销售订单'),
    el('h2', '', `释放 ${options.quoteNumber}`),
    el(
      'p',
      'muted',
      `${options.currency} ${options.total} · 报价行和已签付款计划均在提交时由服务器复核。`,
    ),
  );
  const credit = picker(
    options.creditDecisions.map((decision) => ({
      value: decision.id,
      label: `信用 ${decision.id.slice(0, 8)} · 有效至 ${decision.valid_until.slice(0, 10)}`,
    })),
  );
  const contract = picker(
    options.contracts.map((item) => ({
      value: item.id,
      label: `${item.contract_number} · 计划 ${item.payment_plan_version_id.slice(0, 8)}`,
    })),
  );
  const number = el('input');
  number.required = true;
  number.minLength = 3;
  number.maxLength = 64;
  const lineControls: LineControl[] = [];
  const list = el('div', 'order-release-lines');
  for (const source of options.lines) {
    const row = el('fieldset', 'order-release-line');
    row.append(
      el(
        'legend',
        '',
        `${String(source.line_number)}. ${source.description} · ${source.quantity} ${source.unit_code} · 净额 ${source.netTotal}`,
      ),
    );
    const kind = picker([
      { value: 'SERVICE', label: '服务或运费（不产生物料需求）' },
      { value: 'PRODUCT', label: '实物产品（产生物料需求）' },
    ]);
    const compatible = options.itemVersions.filter((item) =>
      options.unitConversions.some(
        (conversion) =>
          conversion.sales_unit_code === source.unit_code &&
          conversion.base_unit_code === item.base_unit_code,
      ),
    );
    const item = picker([
      { value: '', label: '选择已发布成品物料版' },
      ...compatible.map((version) => ({
        value: version.id,
        label: `${version.sku} · ${version.name} · 基本单位 ${version.base_unit_code}`,
      })),
    ]);
    item.required = false;
    const due = el('input');
    due.type = 'date';
    const productFields = el('div', 'order-release-product-fields');
    productFields.append(labeled('成品物料版本', item), labeled('需求日期', due));
    productFields.hidden = true;
    kind.addEventListener('change', () => {
      productFields.hidden = kind.value !== 'PRODUCT';
      item.required = kind.value === 'PRODUCT';
      due.required = kind.value === 'PRODUCT';
      if (kind.value === 'SERVICE') {
        item.value = '';
        due.value = '';
      }
    });
    row.append(labeled('订单行类型', kind), productFields);
    list.append(row);
    lineControls.push({ source, kind, item, due });
  }
  const error = el('p', 'form-error');
  error.setAttribute('role', 'alert');
  error.tabIndex = -1;
  const cancel = el('button', 'secondary', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', () => {
    dialog.close();
  });
  const submit = el('button', 'primary', '验证并释放订单');
  submit.type = 'submit';
  const actions = el('div', 'dialog-actions');
  actions.append(cancel, submit);
  form.append(
    heading,
    labeled('信用决定', credit),
    labeled('已签合同与计划', contract),
    labeled('订单编号', number),
    el('h3', '', '签发报价行'),
    list,
    error,
    actions,
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const selected = options.contracts.find((item) => item.id === contract.value);
    if (!selected) return;
    let lines: Record<string, unknown>[];
    try {
      lines = buildOrderLines(lineControls, options);
    } catch (failure) {
      error.textContent = failure instanceof Error ? failure.message : '订单行无效';
      error.focus();
      return;
    }
    submit.disabled = true;
    error.textContent = '';
    void onSubmit({
      customerId: options.customerId,
      opportunityId: options.opportunityId,
      orderNumber: number.value,
      quoteRevisionId: options.quoteRevisionId,
      quoteSnapshotId: options.quoteSnapshotId,
      creditDecisionId: credit.value,
      contractRevisionId: selected.id,
      signatureEvidenceId: selected.signature_evidence_id,
      currency: options.currency,
      total: options.total,
      lines,
    })
      .then(() => {
        dialog.close();
      })
      .catch((failure: unknown) => {
        error.textContent = failure instanceof Error ? failure.message : '订单释放失败';
        error.focus();
      })
      .finally(() => {
        submit.disabled = false;
      });
  });
  dialog.append(form);
  dialog.addEventListener('close', () => {
    dialog.remove();
  });
  host.append(dialog);
  dialog.showModal();
  credit.focus();
}
