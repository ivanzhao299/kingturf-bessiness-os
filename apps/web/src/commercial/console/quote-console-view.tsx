import {
  ConfirmDialog,
  DataTable,
  DetailDrawer,
  PageHeader,
  StatusBadge,
  type DataTableColumn,
} from '@kingturf/ui';
import type { QuoteConsolePorts, QuoteRow } from './quote-ports';
import { CreateForm, ApproveForm, ReviseForm } from './quote-forms';
import {
  MarginMeter,
  QuoteTimeline,
  STATUS_LABELS,
  percent,
  quoteMarginRate,
  quoteThresholds,
  statusTone,
} from './quote-console-timeline';
import { FocusAnchor } from './focus-anchor';
import { ConsoleNotice } from './console-notice';
import { QuoteApprovalQueue } from './quote-approval-queue';
import type { QuotePageState } from './quote-console';

function openCustomerPrint(ports: QuoteConsolePorts, quote: QuoteRow): void {
  const popup = globalThis.open('', '_blank');
  if (!popup) {
    window.alert('浏览器阻止了报价打印窗口，请允许本站弹出窗口');
    return;
  }
  popup.opener = null;
  popup.document.body.textContent = '正在加载签发版本…';
  void ports.printIssuedQuote(quote, popup).catch(() => {
    if (!popup.closed)
      popup.document.body.textContent = '无法获取完整的签发报价，请检查读取权限或联系管理员。';
  });
}

// 毛利金额 + 毛利率文案（列表与详情同一口径）；毛利率不可见时显示「—」。
const marginText = (ports: QuoteConsolePorts, row: QuoteRow): string => {
  const rate = quoteMarginRate(row);
  return `${ports.textValue(row.margin, '—')}（${rate === null ? '—' : percent(rate)}）`;
};

const filteredQuotes = (state: QuotePageState): readonly QuoteRow[] =>
  state.snapshot.quotes.filter((row) => {
    if (state.statusFilter !== 'ALL' && row.status !== state.statusFilter) return false;
    if (state.search === '') return true;
    const code = state.ports.textValue(row.quoteNumber, '');
    return code.toLowerCase().includes(state.search.toLowerCase());
  });

const columns = (state: QuotePageState): readonly DataTableColumn<QuoteRow>[] => [
  {
    key: 'quoteNumber',
    header: '报价',
    sortable: true,
    field: (row) => state.ports.textValue(row.quoteNumber, '报价'),
    render: (row) => (
      <span>
        {state.ports.textValue(row.quoteNumber, '报价')} · 第{' '}
        {state.ports.textValue(row.revision, '1')} 版
      </span>
    ),
  },
  {
    key: 'status',
    header: '状态',
    sortable: true,
    field: (row) => state.ports.textValue(row.status, 'DRAFT'),
    render: (row) => (
      <StatusBadge tone={statusTone(row.status)}>
        {STATUS_LABELS[state.ports.textValue(row.status, 'DRAFT')] ?? '—'}
      </StatusBadge>
    ),
  },
  {
    key: 'total',
    header: '报价总额',
    sortable: true,
    field: (row) => Number(row.total ?? 0),
    render: (row) =>
      `${state.ports.textValue(row.currency, '')} ${state.ports.textValue(row.total, '—')}`,
  },
  {
    key: 'margin',
    header: '毛利',
    sortable: true,
    field: (row) => quoteMarginRate(row) ?? 0,
    render: (row) => (
      // 金额文案保持；下方迷你仪表条按政策红线分带，字段受限时显示「—」而非误判 0%。
      <span class="com-quote-margin-cell">
        <span>{marginText(state.ports, row)}</span>
        <MarginMeter
          compact
          rate={quoteMarginRate(row)}
          thresholds={quoteThresholds(row, state.snapshot.policies)}
        />
      </span>
    ),
  },
  {
    key: 'validUntil',
    header: '有效期至',
    sortable: true,
    field: (row) => state.ports.textValue(row.validUntil, ''),
    render: (row) => state.ports.textValue(row.validUntil, '—').slice(0, 10),
  },
  {
    key: 'actions',
    header: '操作',
    field: () => '查看',
    render: (row) => (
      <button
        type="button"
        class="secondary compact"
        data-testid="kt-quote-open"
        onClick={() => {
          state.open(row);
        }}
      >
        查看
      </button>
    ),
  },
];

const QuoteDetail = ({ state }: Readonly<{ state: QuotePageState }>) => {
  const quote = state.selected;
  if (!quote) return null;
  const { textValue, recordValue } = state.ports;
  const lines = Array.isArray(quote.lines) ? quote.lines : [];
  return (
    <div class="console-summary" data-testid="kt-quote-detail">
      <p>
        <span class="console-label">状态</span>
        <StatusBadge tone={statusTone(quote.status)}>
          {STATUS_LABELS[textValue(quote.status, 'DRAFT')] ?? '—'}
        </StatusBadge>
        <span class="console-label">报价总额</span>
        {`${textValue(quote.currency, '')} ${textValue(quote.total, '—')}`}
      </p>
      <p>
        <span class="console-label">折扣</span>
        {textValue(quote.discount, '0')}
        <span class="console-label">成本</span>
        {textValue(quote.costTotal, '—')}
        <span class="console-label">毛利</span>
        {marginText(state.ports, quote)}
        <span class="console-label">有效期至</span>
        {textValue(quote.validUntil, '—').slice(0, 10)}
      </p>
      <div class="com-quote-margin" data-testid="kt-quote-margin-detail">
        <span class="console-label">毛利率</span>
        <MarginMeter
          rate={quoteMarginRate(quote)}
          thresholds={quoteThresholds(quote, state.snapshot.policies)}
        />
      </div>
      <div class="console-chips" data-testid="kt-quote-pins">
        <span class="console-chip">{`技术需求 ${textValue(quote.ctrVersionId, '').slice(0, 8)}`}</span>
        <span class="console-chip">{`方案 ${textValue(quote.technicalSolutionRevisionId, '').slice(0, 8)}`}</span>
        <span class="console-chip">{`成本 ${textValue(quote.costDecisionId, '').slice(0, 8)}`}</span>
        <span class="console-chip">{`政策 ${textValue(quote.policyVersionId, '').slice(0, 8)}`}</span>
      </div>
      <dl data-testid="kt-quote-lines">
        {lines.map((line) => {
          const item = recordValue(line);
          return (
            <p key={textValue(item.description, '行')}>
              {textValue(item.description, '报价行')} · {textValue(item.quantity, '—')}{' '}
              {textValue(item.unit_code, '')} · {textValue(item.unit_price, '—')} /{' '}
              {textValue(item.total, '—')}
            </p>
          );
        })}
      </dl>
      <QuoteTimeline state={state} />
    </div>
  );
};

const QuoteDrawer = ({ state }: Readonly<{ state: QuotePageState }>) => {
  const quote = state.selected;
  if (!quote) return null;
  const { ports, permissions } = state;
  const status = ports.textValue(quote.status, 'DRAFT');
  const needsRecalculation = quote.costBasis === 'UNKNOWN' || quote.costBasis === 'PER_M2';
  const mayWrite =
    !needsRecalculation && (quote.fieldProject !== true || ports.fieldQuotePilot === true);
  const mayRevise =
    mayWrite && permissions.has('quote:update') && ['ISSUED', 'REJECTED'].includes(status);
  const approvalRequired = quote.fieldProject === true || quote.approvalRequired === true;
  const mayApprove =
    mayWrite &&
    ['DRAFT', 'PENDING_APPROVAL'].includes(status) &&
    approvalRequired &&
    permissions.has('quote:approve');
  const mayIssue =
    mayWrite &&
    permissions.has('quote:issue') &&
    (status === 'APPROVED' || (status === 'DRAFT' && !approvalRequired));
  return (
    <DetailDrawer
      title={`报价详情 · ${ports.textValue(quote.quoteNumber, '报价')} · 第 ${ports.textValue(quote.revision, '1')} 版`}
      onClose={() => {
        state.open(null);
      }}
      // TD-WF-014①：写成功的提示放在抽屉底部，不随抽屉体滚走。
      footer={state.notice === '' ? undefined : <ConsoleNotice message={state.notice} />}
    >
      <QuoteDetail state={state} />
      {needsRecalculation ? (
        <p class="console-hint">该版本缺少可核实的整单成本范围，请重新核算后新建报价。</p>
      ) : null}
      {state.activeForm === null || state.activeForm === 'issue' ? (
        <div class="console-actions" data-testid="kt-quote-actions">
          {state.submitError !== '' ? (
            <p
              class="console-error"
              role="alert"
              tabIndex={-1}
              data-testid="kt-quote-submit-error"
              ref={(node) => node?.focus()}
            >
              {state.submitError}
            </p>
          ) : null}
          {mayRevise ? (
            <button
              type="button"
              class="secondary"
              data-testid="kt-quote-revise"
              onClick={() => {
                state.openForm('revise');
              }}
            >
              创建报价修订
            </button>
          ) : null}
          {mayApprove ? (
            <button
              type="button"
              class="primary"
              data-testid="kt-quote-approve"
              onClick={() => {
                state.openForm('approve');
              }}
            >
              批准报价
            </button>
          ) : null}
          {mayIssue ? (
            <button
              type="button"
              class="primary"
              data-testid="kt-quote-issue"
              disabled={state.loading}
              onClick={() => {
                state.openForm('issue');
              }}
            >
              签发报价
            </button>
          ) : null}
          {status === 'ISSUED' ? (
            <button
              type="button"
              class="secondary"
              data-testid="kt-quote-print"
              onClick={() => {
                openCustomerPrint(ports, quote);
              }}
            >
              打印 / 保存 PDF
            </button>
          ) : null}
          {!mayRevise && !mayApprove && !mayIssue && status !== 'ISSUED' ? (
            <span class="console-hint">当前状态无可用行级操作</span>
          ) : null}
        </div>
      ) : null}
      {state.activeForm === 'revise' ? <ReviseForm state={state} /> : null}
      {state.activeForm === 'approve' ? <ApproveForm state={state} /> : null}
      {state.activeForm === 'issue' ? (
        <ConfirmDialog
          title={`签发报价 · ${ports.textValue(quote.quoteNumber, '')}`}
          message="签发后将生成只读快照，后续合同只能引用该快照。"
          confirmLabel="确认签发"
          onCancel={state.closeCreate}
          onConfirm={() => {
            state.closeCreate();
            void state.runCommand(quote, 'issue', {});
          }}
        />
      ) : null}
      {/* TD-WF-014④：行内表单开合、状态变化让原来的按钮消失后，把键盘焦点带回抽屉。 */}
      <FocusAnchor token={`${String(state.activeForm)}|${status}`} />
    </DetailDrawer>
  );
};

const CreateDrawer = ({ state }: Readonly<{ state: QuotePageState }>) => (
  <DetailDrawer title={state.draft ? '起草销售报价' : '新建销售报价'} onClose={state.closeCreate}>
    {/* 提交失败的原因显示在表单自己的提示区（CreateForm 的 error）：此前它渲染在抽屉顶部，
        长表单下滚到提交按钮时已经在视口上方（TD-WF-012）。 */}
    <CreateForm state={state} />
  </DetailDrawer>
);

export const QuoteView = (state: QuotePageState) => {
  const visible = filteredQuotes(state);
  const shown = visible.slice(0, state.shownCount);
  const mayCreate =
    state.permissions.has('quote:create') &&
    state.snapshot.costs.length > 0 &&
    state.snapshot.policies.length > 0;
  return (
    <div class="commercial-console-page" data-testid="kt-quote-page">
      <PageHeader
        title="销售报价"
        description="报价明细、毛利与政策校验"
        actions={
          <>
            <button
              type="button"
              class="secondary"
              data-testid="kt-quote-refresh"
              onClick={() => {
                void state.runRefresh();
              }}
            >
              刷新
            </button>
            {mayCreate ? (
              <button
                type="button"
                class="primary"
                data-testid="kt-quote-create"
                onClick={() => {
                  state.openForm('create');
                }}
              >
                ＋ 新建报价
              </button>
            ) : null}
          </>
        }
      />
      {/* TD-WF-014①：详情抽屉没开着时，写成功的提示显示在页头下方。 */}
      {state.selected ? null : <ConsoleNotice message={state.notice} />}
      <QuoteApprovalQueue
        canApprove={state.permissions.has('quote:approve')}
        tasks={state.approvalTasks}
        total={state.approvalTaskTotal}
        nextCursor={state.approvalTaskNextCursor}
        query={state.approvalTaskQuery}
        error={state.approvalTaskError}
        loading={state.approvalTaskLoading}
        textValue={state.ports.textValue}
        onQuery={state.setApprovalTaskQuery}
        onSearch={() => {
          void state.loadApprovalTasks(false);
        }}
        onMore={() => {
          void state.loadApprovalTasks(true);
        }}
        onOpen={state.openApprovalTask}
      />
      <div class="commercial-console-filters">
        {(['ALL', 'DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'ISSUED'] as const).map((option) => (
          <button
            key={option}
            type="button"
            class={state.statusFilter === option ? 'secondary compact active' : 'secondary compact'}
            data-testid={`kt-quote-filter-${option.toLowerCase()}`}
            onClick={() => {
              state.setStatusFilter(option);
            }}
          >
            {option === 'ALL' ? '全部' : (STATUS_LABELS[option] ?? option)}
          </button>
        ))}
        <input
          type="search"
          aria-label="按报价编号检索"
          placeholder="按报价编号检索"
          data-testid="kt-quote-search"
          value={state.search}
          onInput={(event) => {
            state.setSearch((event.target as { value?: string }).value ?? '');
          }}
        />
      </div>
      {state.loadError !== '' ? (
        <p class="console-error" role="alert">
          {state.loadError}
        </p>
      ) : null}
      <DataTable
        columns={columns(state)}
        rows={shown}
        rowId={(row) => state.ports.textValue(row.id ?? row.quoteId, 'row')}
        caption="报价主列表（版本、状态、毛利与有效期）"
        loading={state.loading}
        pagination={{
          loadedCount: shown.length,
          hasMore: visible.length > shown.length,
          loading: false,
          onLoadMore: () => {
            state.showMore();
          },
        }}
        {...(state.loadError === '' ? {} : { error: state.loadError })}
        emptyTitle="暂无报价"
        emptyDescription="新建报价后会出现在这里"
      />
      {state.selected ? <QuoteDrawer state={state} /> : null}
      {state.activeForm === 'create' ? (
        <CreateDrawer key={state.draft ? state.draftSequence : 'new'} state={state} />
      ) : null}
    </div>
  );
};
