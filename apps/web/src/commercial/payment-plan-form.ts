import { el } from '../dom';

export type ContractQuoteChoice = Readonly<{
  quoteRevisionId: string;
  quoteSnapshotId: string;
  quoteNumber: string;
  customerId: string;
  opportunityId: string;
  currency: string;
  total: string;
}>;
export type PaymentStageInput = Readonly<{
  stageCode: string;
  dueEvent: 'ORDER_RELEASE' | 'SHIPMENT' | 'CALENDAR_DATE';
  dueAt: string | null;
  cumulativeKind: 'RATIO' | 'FIXED';
  cumulativeRatio: string | null;
  cumulativeFixedAmount: string | null;
}>;
type StageControls = Readonly<{
  row: HTMLFieldSetElement;
  code: HTMLInputElement;
  event: HTMLSelectElement;
  date: HTMLInputElement;
  kind: HTMLSelectElement;
  amount: HTMLInputElement;
}>;

const field = (labelText: string, control: HTMLElement): HTMLLabelElement => {
  const label = el('label', 'form-field');
  label.append(el('span', '', labelText), control);
  return label;
};
const select = (choices: readonly Readonly<{ value: string; label: string }>[]) => {
  const node = el('select');
  for (const choice of choices) {
    const option = el('option', '', choice.label);
    option.value = choice.value;
    node.append(option);
  }
  return node;
};
const input = (value = '') => {
  const node = el('input');
  node.required = true;
  node.value = value;
  return node;
};

/** An arbitrary-length stage editor; the last row is always the 100% final milestone. */
export function openContractPaymentPlanForm(
  host: HTMLElement,
  choices: readonly ContractQuoteChoice[],
  onSubmit: (
    value: Readonly<{
      quote: ContractQuoteChoice;
      contractNumber: string;
      content: Record<string, string>;
      stages: readonly PaymentStageInput[];
    }>,
  ) => Promise<void>,
  mode: 'create' | 'supplement' = 'create',
): void {
  if (!choices.length) throw new Error('没有可用于建合同的已签发报价');
  const dialog = el('dialog', 'form-dialog payment-plan-dialog');
  const form = el('form', 'entity-form');
  const heading = el('div', 'dialog-heading');
  heading.append(
    el('p', 'eyebrow', '合同与签署'),
    el('h2', '', '新建合同与付款计划'),
    el('p', 'muted', '阶段金额是累计门槛。比例以签约总额计算，签署后不能修改。'),
  );
  const quote = select(
    choices.map((choice) => ({
      value: choice.quoteRevisionId,
      label: `${choice.quoteNumber} · ${choice.currency} ${choice.total}`,
    })),
  );
  quote.required = true;
  const number = input();
  const paymentTerms = input();
  const delivery = input();
  const warranty = input();
  const acceptance = input();
  for (const control of [number, paymentTerms, delivery, warranty, acceptance])
    control.required = mode === 'create';
  const stages = el('div', 'payment-plan-stages');
  const rows: StageControls[] = [];

  function makeStage(
    codeValue: string,
    eventValue: PaymentStageInput['dueEvent'],
    kindValue: PaymentStageInput['cumulativeKind'],
    amountValue: string,
    final: boolean,
  ): StageControls {
    const row = el('fieldset', 'payment-plan-stage');
    const code = input(codeValue);
    code.pattern = '[A-Z][A-Z0-9_]{0,63}';
    const event = select([
      { value: 'ORDER_RELEASE', label: '订单释放时' },
      { value: 'SHIPMENT', label: '发运前' },
      { value: 'CALENDAR_DATE', label: '指定日期' },
    ]);
    event.value = eventValue;
    const date = input();
    date.type = 'date';
    date.required = eventValue === 'CALENDAR_DATE';
    date.hidden = !date.required;
    event.addEventListener('change', () => {
      date.required = event.value === 'CALENDAR_DATE';
      date.hidden = !date.required;
      if (!date.required) date.value = '';
    });
    const kind = select([
      { value: 'RATIO', label: '累计比例（0～1）' },
      { value: 'FIXED', label: '累计固定金额' },
    ]);
    kind.value = kindValue;
    const amount = input(amountValue);
    amount.inputMode = 'decimal';
    if (final) {
      code.readOnly = true;
      kind.disabled = true;
      amount.readOnly = true;
    }
    row.append(
      field('阶段代码', code),
      field('应达节点', event),
      field('应达日期', date),
      field('累计目标类型', kind),
      field('累计目标', amount),
    );
    if (!final) {
      const remove = el('button', 'secondary', '移除阶段');
      remove.type = 'button';
      remove.addEventListener('click', () => {
        const index = rows.findIndex((entry) => entry.row === row);
        if (index >= 0) rows.splice(index, 1);
        row.remove();
      });
      row.append(remove);
    }
    return { row, code, event, date, kind, amount };
  }

  const prepayment = makeStage('PREPAYMENT', 'ORDER_RELEASE', 'RATIO', '0', false);
  const final = makeStage('FINAL', 'SHIPMENT', 'RATIO', '1', true);
  rows.push(prepayment, final);
  stages.append(prepayment.row, final.row);
  const add = el('button', 'secondary', '＋ 添加中间阶段');
  add.type = 'button';
  add.addEventListener('click', () => {
    const next = makeStage(`STAGE_${String(rows.length)}`, 'SHIPMENT', 'RATIO', '0', false);
    rows.splice(rows.length - 1, 0, next);
    stages.insertBefore(next.row, final.row);
    next.code.focus();
  });
  const error = el('p', 'form-error');
  error.setAttribute('role', 'alert');
  const cancel = el('button', 'secondary', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', () => {
    dialog.close();
  });
  const submit = el('button', 'primary', mode === 'create' ? '创建合同修订' : '保存付款计划');
  submit.type = 'submit';
  const actions = el('div', 'dialog-actions');
  actions.append(cancel, submit);
  form.append(heading);
  if (mode === 'create') {
    form.append(
      field('已签发报价', quote),
      field('合同编号', number),
      field('付款说明', paymentTerms),
      field('交付条款', delivery),
      field('质保条款', warranty),
      field('验收标准', acceptance),
    );
  } else {
    quote.disabled = true;
    form.append(field('对应报价', quote));
  }
  form.append(el('h3', '', '累计付款阶段'), stages, add, error, actions);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const selected = choices.find((choice) => choice.quoteRevisionId === quote.value);
    if (!selected) return;
    const payload = rows.map((stage): PaymentStageInput => {
      const dueEvent = stage.event.value as PaymentStageInput['dueEvent'];
      const cumulativeKind = stage.kind.value as PaymentStageInput['cumulativeKind'];
      return {
        stageCode: stage.code.value,
        dueEvent,
        dueAt: dueEvent === 'CALENDAR_DATE' ? stage.date.value : null,
        cumulativeKind,
        cumulativeRatio: cumulativeKind === 'RATIO' ? stage.amount.value : null,
        cumulativeFixedAmount: cumulativeKind === 'FIXED' ? stage.amount.value : null,
      };
    });
    submit.disabled = true;
    error.textContent = '';
    void onSubmit({
      quote: selected,
      contractNumber: number.value,
      content: {
        paymentTerms: paymentTerms.value,
        deliveryTerms: delivery.value,
        warranty: warranty.value,
        acceptance: acceptance.value,
      },
      stages: payload,
    })
      .then(() => {
        dialog.close();
      })
      .catch((failure: unknown) => {
        error.textContent = failure instanceof Error ? failure.message : '付款计划保存失败';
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
  quote.focus();
}
