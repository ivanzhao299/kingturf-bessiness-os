import { FormSection, type FormSectionField } from '@kingturf/ui';
import type { LeadRow } from './lead-ports';
import type { LeadPageState } from './lead-console-state';

type LeadActionProps = Readonly<{
  state: LeadPageState;
  lead: LeadRow;
  version: number;
  owner: unknown;
  mayClaim: boolean;
  mayConvert: boolean;
  mayTransition: boolean;
  mayAssign: boolean;
  mayRelease: boolean;
}>;

export const LeadActionButtons = ({
  state,
  lead,
  version,
  owner,
  mayClaim,
  mayConvert,
  mayTransition,
  mayAssign,
  mayRelease,
}: LeadActionProps) =>
  state.activeForm === null ? (
    <div class="console-actions" data-testid="kt-lead-actions">
      {mayClaim ? (
        <button
          type="button"
          class="primary"
          data-testid="kt-lead-claim"
          onClick={() => {
            void state.runState(lead, { action: 'claim', expectedVersion: version });
          }}
        >
          认领
        </button>
      ) : null}
      {mayConvert ? (
        <button
          type="button"
          class="primary"
          data-testid="kt-lead-convert"
          onClick={() => {
            state.openConversion(lead);
          }}
        >
          转为商机
        </button>
      ) : null}
      {mayTransition ? (
        <button
          type="button"
          class="secondary"
          data-testid="kt-lead-transition"
          onClick={() => {
            state.openForm('transition');
          }}
        >
          变更状态
        </button>
      ) : null}
      {mayAssign ? (
        <button
          type="button"
          class="secondary"
          data-testid="kt-lead-assign"
          onClick={() => {
            state.openForm('assign');
          }}
        >
          {owner === null ? '分配' : '改派'}
        </button>
      ) : null}
      {mayRelease ? (
        <button
          type="button"
          class="secondary"
          data-testid="kt-lead-release"
          onClick={() => {
            state.confirmRelease(lead, version);
          }}
        >
          释放公海
        </button>
      ) : null}
    </div>
  ) : null;

export const LeadTransitionForm = ({
  state,
  lead,
  version,
}: Readonly<{
  state: LeadPageState;
  lead: LeadRow;
  version: number;
}>) =>
  state.activeForm === 'transition' ? (
    <FormSection
      title="变更线索状态"
      description="线索状态变更将写入审计记录。"
      fields={[
        {
          name: 'status',
          label: '目标状态',
          type: 'select',
          required: true,
          options: [
            { value: 'QUALIFIED', label: '已确认' },
            { value: 'DISQUALIFIED', label: '无效线索' },
          ],
        },
        { name: 'reason', label: '变更原因', type: 'textarea', required: true },
      ]}
      submitLabel="确认变更"
      error={state.submitError}
      onSubmit={(values) =>
        state.runState(lead, {
          action: 'transition',
          status: values.status ?? '',
          expectedVersion: version,
          reason: values.reason ?? '',
        })
      }
    />
  ) : null;

export const LeadConversionForm = ({
  state,
  lead,
}: Readonly<{
  state: LeadPageState;
  lead: LeadRow;
}>) =>
  state.activeForm === 'convert' ? (
    <>
      <label class="form-field">
        <span>搜索可关联客户</span>
        <input
          type="search"
          value={state.conversionSearch}
          minLength={2}
          aria-label="搜索可关联客户"
          onInput={(event) => {
            void state.searchConversionCustomers(event.currentTarget.value);
          }}
        />
      </label>
      <FormSection
        title="转为商机"
        description="将已认领线索与明确选定的客户关联，并一次创建首个主商机。"
        fields={[
          {
            name: 'customerId',
            label: '客户',
            type: 'select',
            required: true,
            options: state.conversionCustomers.map((customer) => ({
              value: customer.id,
              label: customer.customerNumber + ' · ' + customer.name,
            })),
          },
          {
            name: 'opportunityName',
            label: '商机名称',
            required: true,
            minLength: 1,
            maxLength: 200,
            value: state.ports.textValue(lead.title, ''),
          },
          {
            name: 'value',
            label: '预估金额',
            type: 'number',
            required: true,
            min: 0,
            step: 0.000001,
            value: '0.000000',
          },
          {
            name: 'currency',
            label: '币种',
            type: 'select',
            required: true,
            value: 'CNY',
            options: [
              { value: 'CNY', label: 'CNY' },
              { value: 'USD', label: 'USD' },
              { value: 'EUR', label: 'EUR' },
              { value: 'JPY', label: 'JPY' },
            ],
          },
          {
            name: 'probabilityBasisPoints',
            label: '预计成交概率（基点）',
            type: 'number',
            required: true,
            min: 0,
            max: 10000,
            step: 1,
            value: '0',
          },
          { name: 'expectedCloseDate', label: '预计成交日期', type: 'date', required: true },
          { name: 'reason', label: '转化说明', type: 'textarea', required: true, maxLength: 500 },
        ]}
        submitLabel="创建商机"
        error={state.submitError}
        onSubmit={(values) => state.runConversion(lead, values)}
      />
    </>
  ) : null;

export const LeadAssignmentForm = ({
  state,
  lead,
  owner,
  version,
}: Readonly<{
  state: LeadPageState;
  lead: LeadRow;
  owner: unknown;
  version: number;
}>) => {
  if (state.activeForm !== 'assign') return null;
  const directoryState = state.directoryState.value;
  const assignmentChoices = state.ports.assignmentChoices ?? state.ports.employeeChoices;
  const manual = assignmentChoices.length === 0 || state.assignmentManualMode;
  return (
    <div
      onInput={(event) => {
        if ((event.target as HTMLInputElement).name === 'manualAssigneeId')
          state.setAssignmentManualMode(true);
      }}
    >
      <FormSection
        title={owner === null ? '分配线索' : '改派线索'}
        description="指定负责人并保留分配原因。"
        fields={[
          !manual
            ? ({
                name: 'assigneeId',
                label: '负责人',
                type: 'select',
                required: true,
                options: [{ value: '', label: '请选择负责人' }, ...assignmentChoices],
              } satisfies FormSectionField)
            : ({
                name: 'manualAssigneeId',
                label: '负责人系统 ID（UUID）',
                required: true,
                hint:
                  directoryState === 'error'
                    ? '员工目录加载失败。可重试目录，或输入已知员工系统 ID。'
                    : directoryState === 'idle' || directoryState === 'loading'
                      ? '正在读取员工目录。也可输入已知员工系统 ID。'
                      : directoryState === 'ready'
                        ? assignmentChoices.length > 0
                          ? '员工目录已加载。此表单仍使用员工系统 ID（UUID），可继续输入已知 ID。'
                          : '当前可见范围内没有可选的启用负责人。可输入已知员工系统 ID，或联系管理员。'
                        : '当前账号无法读取员工目录。可输入已知员工系统 ID，或联系管理员取得该 ID。',
              } satisfies FormSectionField),
          { name: 'reason', label: '分配原因', type: 'textarea', required: true },
        ]}
        submitLabel="确认分配"
        error={state.submitError}
        onSubmit={(values) =>
          state.runState(lead, {
            action: owner === null ? 'assign' : 'reassign',
            assigneeId: (manual ? values.manualAssigneeId : values.assigneeId) ?? '',
            expectedVersion: version,
            reason: values.reason ?? '',
          })
        }
      />
      {assignmentChoices.length > 0 ? (
        <button
          type="button"
          class="secondary"
          onClick={() => state.setAssignmentManualMode(!manual)}
        >
          {manual ? '从员工目录选择' : '输入员工系统 ID'}
        </button>
      ) : null}
      {directoryState === 'error' && assignmentChoices.length > 0 ? (
        <p role="alert">加载更多负责人失败，请重试。</p>
      ) : null}
      {directoryState === 'error' ? (
        <button
          type="button"
          class="secondary"
          data-testid="kt-lead-employee-retry"
          onClick={() => void state.refreshDirectory(state.ports.employeeRetryCursor ?? undefined)}
        >
          重试员工目录
        </button>
      ) : null}
      {directoryState === 'ready' && state.ports.employeeNextCursor ? (
        <button
          type="button"
          class="secondary"
          onClick={() => void state.refreshDirectory(state.ports.employeeNextCursor ?? undefined)}
        >
          加载更多负责人
        </button>
      ) : null}
    </div>
  );
};
