import { FormSection, type FormSectionField } from '@kingturf/ui';
import { useState } from 'preact/hooks';
import { formValue } from '../../shared/business-format';
import type { QuotePageState } from './quote-console';
import { quoteCostOptions } from './quote-cost';

import { fieldQuoteRows, scopeOf } from './field-quote-data';

export function FieldQuoteForm({ state }: { state: QuotePageState }) {
  const costs = quoteCostOptions(state.snapshot, state.draft, true);
  const valid = costs.some((cost) => cost.value === state.snapshot.preferredCostDecisionId);
  const [costId, setCost] = useState(valid ? state.snapshot.preferredCostDecisionId : '');
  const cost = state.snapshot.costs.find((item) => item.id === costId);
  const scope = scopeOf(cost);
  const rows = fieldQuoteRows(cost);
  const fields: readonly FormSectionField[] = [
    { name: 'quoteNumber', label: '报价编号', required: true },
    {
      name: 'policyVersionId',
      label: '销售政策版本',
      type: 'select',
      required: true,
      options: [
        { value: '', label: '请选择' },
        ...state.snapshot.policies.map((row) => ({
          value: formValue(row.id),
          label: `${formValue(row.code)} · 第 ${formValue(row.version)} 版`,
        })),
      ],
    },
    ...rows.map(({ key, description, quantity, unitCode }): FormSectionField => ({
      name: `price-${key}`,
      label: `${description} · ${quantity} ${unitCode} · 未税销售单价`,
      type: 'number',
      required: true,
      min: 0,
    })),
    {
      name: 'discountPercent',
      label: '整单折扣（%）',
      type: 'number',
      required: true,
      value: '0',
      min: 0,
    },
    { name: 'validUntil', label: '报价有效期至', type: 'date', required: true },
  ];
  return (
    <div data-testid="kt-field-quote-form">
      {state.draft ? (
        <p>
          {state.draft.customerName} · {state.draft.opportunityName}
        </p>
      ) : null}
      <label class="form-field">
        <span>项目整单成本</span>
        <select
          aria-label="项目整单成本"
          value={costId}
          onInput={(event) => {
            setCost(event.currentTarget.value);
          }}
        >
          <option value="">请选择项目整单成本</option>
          {costs.map((row) => (
            <option key={row.value} value={row.value}>
              {row.label}
            </option>
          ))}
        </select>
      </label>
      {rows.length ? (
        <>
          <p class="console-hint">
            净面积 {formValue(scope.netArea)}㎡，草坪计价面积 {formValue(scope.turfArea)}
            ㎡。工程范围变更须重新核算。
          </p>
          <FormSection
            key={costId}
            title="场地报价（人民币未税）"
            fields={fields}
            error={state.submitError}
            submitLabel="校验并创建场地报价"
            onSubmit={(values) =>
              state.runCreate({ ...values, costDecisionId: costId, fieldProject: 'true' })
            }
          />
        </>
      ) : (
        <p class="console-hint">请选择同商机的项目整单成本，或在成本工作台完成对应方案的核算。</p>
      )}
    </div>
  );
}
