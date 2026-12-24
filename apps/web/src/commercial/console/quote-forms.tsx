import { FormSection, type FormSectionField } from '@kingturf/ui';
import { useState } from 'preact/hooks';
import type { QuotePageState } from './quote-console';
import type { QuoteDraft } from '../quote-draft';
import { quoteCostOptions, standardQuoteLinesOf } from './quote-cost';
import { FieldQuoteForm } from './field-quote-form';
import { restoreDiscountPercent } from '../decimal';

// U3-COM-3（G1 拆分）：报价表单子组件（新建/修订/批准/签发），与主列表页共享状态面。
export { ReviseForm, ApproveForm, CreateForm };

const ReviseForm = ({ state }: Readonly<{ state: QuotePageState }>) => {
  const quote = state.selected;
  if (!quote) return null;
  const discountPercent = restoreDiscountPercent(
    quote.subtotal,
    quote.discount,
    quote.fieldProject === true ? 4 : 6,
  );
  return (
    <FormSection
      title="创建报价修订"
      description="基于当前签发版本调整整单折扣与有效期；原签发快照保持只读。"
      fields={[
        {
          name: 'discountPercent',
          label: '新整单折扣（%）',
          type: 'number',
          required: true,
          value: discountPercent ?? '',
          hint:
            discountPercent === null
              ? '无法按原金额还原折扣率，请明确填写折扣。'
              : '按原折扣额反算，可能与最初输入的折扣率不同。',
        },
        { name: 'validUntil', label: '新有效期至', type: 'date', required: true },
      ]}
      submitLabel="校验并创建修订"
      error={state.submitError}
      onSubmit={(values) => state.runRevise(quote, values)}
    />
  );
};

const ApproveForm = ({ state }: Readonly<{ state: QuotePageState }>) => (
  <FormSection
    title="批准报价"
    description="审批决定和理由将进入不可变证据链。"
    fields={[{ name: 'reason', label: '审批意见', type: 'textarea', required: true }]}
    submitLabel="确认批准"
    error={state.submitError}
    // 把 Promise 交还给 FormSection：提交期间它据此置灰按钮并拦下重复提交（TD-WF-004）；
    // 批准与签发都是不可逆动作。
    onSubmit={(values) =>
      state.selected ? state.runCommand(state.selected, 'approve', values) : undefined
    }
  />
);

function draftFields(draft: QuoteDraft): readonly FormSectionField[] {
  const contacts = draft.contacts.map((contact, index) => ({
    ...contact,
    value: String(index),
  }));
  const primary = contacts.filter((contact) => contact.primary);
  const selected =
    contacts.length === 1 ? contacts[0] : primary.length === 1 ? primary[0] : undefined;
  return [
    {
      name: 'customerId',
      label: '客户',
      type: 'select',
      value: draft.customerId,
      options: [{ value: draft.customerId, label: draft.customerName }],
    },
    {
      name: 'draftContact',
      label: '联系人',
      type: 'select',
      value: selected?.value ?? '',
      options: [
        { value: '', label: draft.contacts.length ? '请选择联系人' : '暂无可见联系人' },
        ...contacts.map((contact) => ({ value: contact.value, label: contact.name })),
      ],
      hint: '联系人仅供本次起草核对。',
    },
    {
      name: 'opportunityId',
      label: '商机',
      type: 'select',
      value: draft.opportunityId,
      options: [{ value: draft.opportunityId, label: draft.opportunityName }],
      fullWidth: true,
    },
  ];
}

const StandardQuoteForm = ({ state }: Readonly<{ state: QuotePageState }>) => {
  const { ports, draft, snapshot } = state;
  const costs = quoteCostOptions(snapshot, draft);
  const preferred = costs.find((item) => item.value === snapshot.preferredCostDecisionId);
  const [selectedCostId, setSelectedCostId] = useState(preferred?.value ?? '');
  const selectedCost = snapshot.costs.find((item) => item.id === selectedCostId);
  const pinnedLines = standardQuoteLinesOf(selectedCost);
  const pinnedLine = (description: string) =>
    pinnedLines.find((line) => line.description === description);
  const costDecisionHint =
    snapshot.preferredCostDecisionId && !preferred && !selectedCostId
      ? '原先选中的成本决策已不在当前列表，请重新选择。'
      : '';
  const missing = !costs.length
    ? '暂无可见的匹配成本决策，请先核算成本或核对可见范围。'
    : !snapshot.policies.length
      ? '暂无可见的已发布销售政策，请先核对政策。'
      : '';
  const fields: readonly FormSectionField[] = [
    ...(draft ? draftFields(draft) : []),
    { name: 'quoteNumber', label: '报价编号', required: true, placeholder: 'Q-2026-001' },
    {
      name: 'costDecisionId',
      label: '成本决策',
      type: 'select',
      required: true,
      fullWidth: true,
      showSelectedLabel: true,
      value: selectedCostId,
      ...(costDecisionHint ? { hint: costDecisionHint } : {}),
      options: [{ value: '', label: '请选择成本决策' }, ...costs],
    },
    {
      name: 'policyVersionId',
      label: '销售政策版本',
      type: 'select',
      required: true,
      options: [
        { value: '', label: '请选择销售政策版本' },
        ...state.snapshot.policies.map((item) => ({
          value: ports.textValue(item.id, ''),
          label: `${ports.textValue(item.code, '政策')} · 第 ${ports.textValue(item.version, '1')} 版`,
        })),
      ],
    },
    ...(!pinnedLines.length || pinnedLine('人造草坪系统')
      ? ([
          {
            name: 'turfQuantity',
            label: '草坪数量（㎡）',
            type: 'number',
            required: true,
            value: pinnedLine('人造草坪系统')?.quantity ?? (draft ? '' : '8050'),
          },
        ] satisfies FormSectionField[])
      : []),
    ...(!pinnedLines.length || pinnedLine('人造草坪系统')
      ? ([
          {
            name: 'turfPrice',
            label: '草坪销售单价（元/㎡）',
            type: 'number',
            required: true,
            value: pinnedLines.length || draft ? '' : '108',
          },
        ] satisfies FormSectionField[])
      : []),
    ...(!pinnedLines.length || pinnedLine('铺装施工服务')
      ? ([
          {
            name: 'installationQuantity',
            label: '铺装数量（㎡）',
            type: 'number',
            required: pinnedLines.length > 0 || !draft,
            value: pinnedLine('铺装施工服务')?.quantity ?? (draft ? '' : '8050'),
          },
        ] satisfies FormSectionField[])
      : []),
    ...(!pinnedLines.length || pinnedLine('铺装施工服务')
      ? ([
          {
            name: 'installationPrice',
            label: '铺装销售单价（元/㎡）',
            type: 'number',
            required: pinnedLines.length > 0 || !draft,
            value: pinnedLines.length || draft ? '' : '28',
          },
        ] satisfies FormSectionField[])
      : []),
    ...(!pinnedLines.length || pinnedLine('项目技术服务')
      ? ([
          {
            name: 'serviceQuantity',
            label: '项目服务项数量',
            type: 'number',
            required: pinnedLines.length > 0 || !draft,
            value: pinnedLine('项目技术服务')?.quantity ?? (draft ? '' : '1'),
          },
        ] satisfies FormSectionField[])
      : []),
    ...(!pinnedLines.length || pinnedLine('项目技术服务')
      ? ([
          {
            name: 'servicePrice',
            label: '项目服务费（元）',
            type: 'number',
            required: pinnedLines.length > 0 || !draft,
            value: pinnedLines.length || draft ? '' : '60000',
          },
        ] satisfies FormSectionField[])
      : []),
    { name: 'discountPercent', label: '整单折扣（%）', type: 'number', required: true, value: '0' },
    { name: 'validUntil', label: '报价有效期至', type: 'date', required: true },
  ];
  return (
    <>
      {missing || state.submitError ? (
        <div class="console-actions">
          {missing ? <p class="console-hint">{missing}</p> : null}
          <button
            type="button"
            class="secondary"
            disabled={state.loading}
            onClick={() => {
              void state.runRefresh();
            }}
          >
            刷新报价资料
          </button>
        </div>
      ) : null}
      <FormSection
        title={draft ? '标准报价' : '新建销售报价'}
        description={
          draft
            ? '铺装和项目服务可留空。如需报价，请同时填写数量和单价。提交后按现有销售政策校验。'
            : '系统先校验销售政策，再由服务器重算每一行、折扣与毛利。'
        }
        fields={fields}
        submitLabel="校验并创建报价"
        error={state.submitError}
        onFieldChange={(name, value) => {
          if (name !== 'costDecisionId' || value === selectedCostId) return undefined;
          state.clearSubmitError();
          setSelectedCostId(value);
          const next = snapshot.costs.find((item) => item.id === value);
          if (!pinnedLines.length && !standardQuoteLinesOf(next).length) return undefined;
          return [
            'turfQuantity',
            'turfPrice',
            'installationQuantity',
            'installationPrice',
            'serviceQuantity',
            'servicePrice',
          ];
        }}
        onSubmit={(values) => state.runCreate(values)}
      />
    </>
  );
};

function CreateForm({ state }: Readonly<{ state: QuotePageState }>) {
  const preferredProject = quoteCostOptions(state.snapshot, state.draft, true).some(
    (cost) => cost.value === state.snapshot.preferredCostDecisionId,
  );
  const [mode, setMode] = useState(preferredProject ? 'field' : 'standard');
  if (!state.ports.fieldQuotePilot) return <StandardQuoteForm state={state} />;
  return (
    <>
      <div class="com-view-toggle" role="group" aria-label="报价类型">
        <button
          type="button"
          class="secondary compact"
          aria-pressed={mode === 'standard'}
          disabled={state.loading}
          onClick={() => {
            setMode('standard');
          }}
        >
          标准报价
        </button>
        <button
          type="button"
          class="secondary compact"
          aria-pressed={mode === 'field'}
          disabled={state.loading}
          onClick={() => {
            setMode('field');
          }}
        >
          场地报价
        </button>
      </div>
      {mode === 'field' ? <FieldQuoteForm state={state} /> : <StandardQuoteForm state={state} />}
    </>
  );
}
