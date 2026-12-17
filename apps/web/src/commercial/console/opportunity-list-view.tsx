import { OpportunityQuoteAction } from './quick-quote-actions';
import {
  DataTable,
  DetailDrawer,
  EmptyState,
  FormSection,
  PageHeader,
  StatusBadge,
  type DataTableColumn,
  type FormSectionField,
} from '@kingturf/ui';
import type { StatusTone } from '@kingturf/ui';
import type { OpportunityPipelineSummary } from '../readiness';
import type { Opportunity } from '../types';
import {
  PipelineBoard,
  isOpportunityOverdue,
  stageLabel,
  stageTargets,
  stageTone,
} from './opportunity-list-pipeline';
import { ConsoleNotice } from './console-notice';
import type { OpportunityCreator, OpportunityPageState } from './opportunity-list';

const summaryMetrics = (
  summary: OpportunityPipelineSummary,
): readonly (readonly [string, number, StatusTone])[] => [
  ['在途商机', summary.active, 'neutral'],
  ['已逾期', summary.overdue, summary.overdue > 0 ? 'danger' : 'success'],
  ['30 天内预计成交', summary.closingSoon, 'info'],
  ['未关联客户', summary.customerMissing, summary.customerMissing > 0 ? 'warning' : 'success'],
];

const columns = (state: OpportunityPageState): readonly DataTableColumn<Opportunity>[] => [
  {
    key: 'name',
    header: '商机名称',
    sortable: true,
    field: (row) => row.name ?? row.id,
  },
  {
    key: 'status',
    header: '阶段',
    sortable: true,
    field: (row) => stageLabel(row.status),
    render: (row) => (
      <StatusBadge tone={stageTone(row.status)}>{stageLabel(row.status)}</StatusBadge>
    ),
  },
  {
    key: 'value',
    header: '预计金额',
    sortable: true,
    field: (row) => row.value?.amount ?? '',
    render: (row) =>
      row.value ? state.displayMoney(row.value.currency, row.value.amount) : '金额受限',
  },
  {
    key: 'probability',
    header: '赢率',
    sortable: true,
    field: (row) => (row.probabilityBasisPoints ?? 0) / 100,
    render: (row) => `${String((row.probabilityBasisPoints ?? 0) / 100)}%`,
  },
  {
    key: 'expectedCloseDate',
    header: '预计成交日期',
    sortable: true,
    field: (row) => row.expectedCloseDate ?? '',
    render: (row) => (
      <span data-overdue={isOpportunityOverdue(row, state.today) ? 'true' : 'false'}>
        {row.expectedCloseDate?.slice(0, 10) ?? '日期未定'}
        {isOpportunityOverdue(row, state.today) ? (
          <em class="commercial-console-overdue">成交日期已逾期</em>
        ) : null}
      </span>
    ),
  },
  {
    key: 'actions',
    header: '操作',
    field: () => '查看',
    render: (row) => (
      <button
        type="button"
        class="secondary compact"
        data-testid="kt-opportunity-open"
        onClick={() => {
          state.open(row);
        }}
      >
        查看
      </button>
    ),
  },
];

const OpportunitySummary = ({ state }: Readonly<{ state: OpportunityPageState }>) => (
  <div class="commercial-console-metrics" data-testid="kt-opportunity-summary">
    {summaryMetrics(state.summary).map(([label, value, tone]) => (
      <article class={`pipeline-metric ${tone}`} key={label}>
        <span>{label}</span>
        <strong>{String(value)}</strong>
      </article>
    ))}
  </div>
);

const OpportunityDrawer = ({ state }: Readonly<{ state: OpportunityPageState }>) => {
  const opportunity = state.selected;
  if (!opportunity) return null;
  // 抽屉内只提供顺序推进（与原 NEXT_STAGE 语义一致）；关闭出口见看板卡片操作。
  const nextStage = stageTargets(opportunity.status)[0] ?? null;
  return (
    <DetailDrawer
      title={`商机详情 · ${opportunity.name ?? opportunity.id}`}
      onClose={() => {
        state.open(null);
      }}
    >
      <div class="console-summary" data-testid="kt-opportunity-detail">
        <p>
          <span class="console-label">阶段</span>
          <StatusBadge tone={stageTone(opportunity.status)}>
            {stageLabel(opportunity.status)}
          </StatusBadge>
          <span class="console-label">赢率</span>
          {String((opportunity.probabilityBasisPoints ?? 0) / 100)}%
          <span class="console-label">预计成交</span>
          {opportunity.expectedCloseDate?.slice(0, 10) ?? '日期未定'}
        </p>
        <p>
          <span class="console-label">预计金额</span>
          {opportunity.value
            ? state.displayMoney(opportunity.value.currency, opportunity.value.amount)
            : '金额受限'}
          <span class="console-label">版本</span>
          {String(opportunity.version ?? '—')}
        </p>
      </div>
      {state.quoteLauncher ? (
        <OpportunityQuoteAction
          key={opportunity.id}
          opportunity={opportunity}
          launcher={state.quoteLauncher}
          close={() => {
            state.open(null);
          }}
        />
      ) : null}
      {!opportunity.customerId &&
      Boolean(opportunity.leadId) &&
      state.permissions.has('opportunity:update') &&
      state.canLinkCustomer ? (
        <div data-testid="kt-opportunity-customer-link">
          <FormSection
            title="补关联客户"
            description="仅用于修复历史商机缺少客户关联；请核对客户并填写依据。"
            fields={[
              {
                name: 'customerId',
                label: '客户',
                type: 'select',
                required: true,
                options: state.customers.map((customer) => ({
                  value: customer.id,
                  label: customer.name ?? customer.id,
                })),
              },
              { name: 'reason', label: '修复依据', type: 'textarea', required: true },
            ]}
            submitLabel="补关联客户"
            error={state.customerLinkError}
            onSubmit={(values) =>
              state.runCustomerLink(opportunity, values.customerId ?? '', values.reason ?? '')
            }
          />
        </div>
      ) : null}
      {nextStage && state.permissions.has('opportunity:lifecycle') ? (
        <div data-testid="kt-opportunity-transition">
          <FormSection
            title="推进商机阶段"
            description={`从「${stageLabel(opportunity.status)}」推进至「${stageLabel(nextStage)}」。`}
            fields={[{ name: 'reason', label: '推进依据', type: 'textarea', required: true }]}
            submitLabel="确认推进"
            // WFD：失败原因显示在这张表单自己的提示区。此前它走 loadError——管道视图下整个看板被一条
            // 错误替换，而抽屉还开着挡在前面，用户在抽屉里什么也看不到。
            error={state.drawerError}
            onSubmit={(values) => state.runTransition(opportunity, nextStage, values.reason ?? '')}
          />
        </div>
      ) : state.quoteLauncher ? null : (
        <EmptyState title="暂无可用操作" description="推进商机需要 lifecycle 权限或已到终态" />
      )}
    </DetailDrawer>
  );
};

const createFields = (customers: readonly OpportunityCreator[]): readonly FormSectionField[] => [
  {
    name: 'customerId',
    label: '关联客户',
    type: 'select',
    required: true,
    options: [
      { value: '', label: '请选择客户' },
      ...customers.map((customer) => ({
        value: customer.id,
        label: customer.name ?? customer.id,
      })),
    ],
  },
  { name: 'name', label: '商机名称', required: true, placeholder: '例如：国际学校足球场项目' },
  { name: 'value', label: '预计金额', type: 'number', required: true, placeholder: '500000' },
  {
    name: 'currency',
    label: '币种',
    type: 'select',
    required: true,
    options: [
      { value: 'CNY', label: '人民币' },
      { value: 'USD', label: '美元 USD' },
      { value: 'EUR', label: '欧元 EUR' },
    ],
  },
  {
    name: 'probability',
    label: '成交概率（%）',
    type: 'number',
    required: true,
    placeholder: '30',
  },
  { name: 'expectedCloseDate', label: '预计成交日期', type: 'date', required: true },
];

const CreateDrawer = ({ state }: Readonly<{ state: OpportunityPageState }>) => (
  <DetailDrawer title="新建商机" onClose={state.closeCreate}>
    {state.customers.length === 0 ? <p>请先在线索页面转化商机，或建立可关联的客户。</p> : null}
    <FormSection
      title="新建商机"
      description="建立销售机会并设置初始金额、赢率与预计成交日期。"
      fields={createFields(state.customers)}
      submitLabel="创建商机"
      error={state.createError}
      onSubmit={(values) =>
        state.runCreate({
          customerId: values.customerId ?? null,
          leadId: null,
          name: values.name ?? '',
          value: values.value ?? '',
          currency: values.currency ?? 'CNY',
          probabilityBasisPoints: Math.round(Number(values.probability ?? 0) * 100),
          expectedCloseDate: values.expectedCloseDate ?? '',
        })
      }
    />
  </DetailDrawer>
);

const ViewToggle = ({ state }: Readonly<{ state: OpportunityPageState }>) => (
  <div class="com-view-toggle" role="group" aria-label="商机视图切换">
    {(['pipeline', 'list'] as const).map((mode) => (
      <button
        key={mode}
        type="button"
        class="secondary compact"
        aria-pressed={state.view === mode}
        data-testid={`kt-opportunity-view-${mode}`}
        onClick={() => {
          state.setView(mode);
        }}
      >
        {mode === 'pipeline' ? '管道视图' : '列表视图'}
      </button>
    ))}
  </div>
);

const OpportunityBody = (state: OpportunityPageState) => {
  if (state.view === 'list')
    return (
      <DataTable
        columns={columns(state)}
        rows={state.items}
        rowId={(row) => row.id}
        caption="商机主列表（阶段、金额、赢率与预计成交）"
        loading={state.loading}
        {...(state.loadError === '' ? {} : { error: state.loadError })}
        emptyTitle="暂无商机"
        emptyDescription="新建商机后会出现在这里"
      />
    );
  if (state.loadError !== '')
    return (
      <p class="console-error" role="alert" data-testid="kt-opportunity-error">
        {state.loadError}
      </p>
    );
  if (state.items.length === 0 && !state.loading)
    return (
      <EmptyState
        title="暂无商机"
        description="新建商机后会按阶段出现在这里，拖动卡片或使用卡片按钮即可推进阶段。"
        {...(state.permissions.has('opportunity:create')
          ? {
              action: (
                <button
                  type="button"
                  class="primary"
                  data-testid="kt-opportunity-create-empty"
                  onClick={state.openCreate}
                >
                  ＋ 新建商机
                </button>
              ),
            }
          : {})}
      />
    );
  return <PipelineBoard state={state} />;
};

export const OpportunityView = (state: OpportunityPageState) => (
  <div class="commercial-console-page" data-testid="kt-opportunity-page">
    <PageHeader
      title="商机阶段看板"
      description="按阶段推进预计金额、赢率与成交日期"
      actions={
        <>
          <ViewToggle state={state} />
          <button
            type="button"
            class="secondary"
            data-testid="kt-opportunity-refresh"
            onClick={() => {
              void state.runRefresh();
            }}
          >
            刷新
          </button>
          {state.permissions.has('opportunity:create') ? (
            <button
              type="button"
              class="primary"
              data-testid="kt-opportunity-create"
              onClick={() => {
                state.openCreate();
              }}
            >
              ＋ 新建商机
            </button>
          ) : null}
        </>
      }
    />
    <ConsoleNotice message={state.notice} />
    <OpportunitySummary state={state} />
    <div class="commercial-console-filters">
      <input
        type="search"
        maxLength={200}
        aria-label="搜索商机"
        placeholder="按商机名称搜索"
        value={state.query}
        data-testid="kt-opportunity-search"
        onInput={(event) => {
          state.setQuery((event.target as HTMLInputElement).value);
        }}
      />
    </div>
    {OpportunityBody(state)}
    <div class="data-table-footer" data-testid="kt-opportunity-page-footer">
      <span class="table-footnote">
        已加载 {String(state.items.length)} / {String(state.total)} 条记录
      </span>
      {state.nextCursor === null ? null : (
        <button
          type="button"
          class="secondary compact"
          disabled={state.loading}
          onClick={() => void state.loadMore()}
        >
          {state.loading ? '加载中…' : '继续加载'}
        </button>
      )}
    </div>
    {state.selected ? <OpportunityDrawer state={state} /> : null}
    {state.creating ? <CreateDrawer state={state} /> : null}
  </div>
);
