import { signal } from '@preact/signals';
import { DetailDrawer, PageHeader, SummaryCards, type DataTableColumn } from '@kingturf/ui';
import { render } from 'preact';
import { RequestError } from '../../http';
import type { ProductionOrderHostContext } from './production-order-host';
import { ConsoleConfirmDialog } from './console-confirm';
import { ConsoleNotice } from './console-notice';
import type { Choice } from './console-choices';
import { FocusAnchor } from './focus-anchor';
import { finDetailUrl, finReadPage } from './fin-host-kit';
import { finRecord, finRows, finText, type FinRow } from './fin-kit';
import { createOpsList, OpsLedger, opsColumn } from './ops-ledger';
import { createOpsWriter, OpsInlineForm } from './ops-form';
import { reloadSelectedDetail, syncSelected } from './selected-sync';
import { ShipmentDetail } from './shipment-detail';
import { shipmentForms, shipmentPath, shipmentRequest } from './shipment-forms';

const states: Readonly<Partial<Record<string, string>>> = {
  EXCEPTION_PENDING: '例外待审',
  READY: '待放行',
  APPROVED: '例外已批准',
  RELEASED: '已放行',
  CONFIRMED: '待发车',
  DISPATCHED: '已发车',
  IN_TRANSIT: '运输中',
  DELIVERED: '已签收',
  CANCELLED: '已取消',
  REJECTED: '已驳回',
} as const;
const sourceKey = (row: FinRow) => {
  const lineId = finText(row, 'salesOrderLineId');
  const rollId = finText(row, 'productionRollId');
  return lineId && rollId ? `${lineId}:${rollId}` : '';
};

const idOf = (row: FinRow) => finText(row, 'id');
const numberOf = (row: FinRow) => finText(row, 'request_number', 'requestNumber');
const stateOf = (row: FinRow) => finText(row, 'state');
const labelOf = (row: FinRow) => states[stateOf(row)] ?? '—';

function createShipmentModel(context: ProductionOrderHostContext) {
  const { controller } = context;
  const canReadShipments = context.permissions.has('shipment:read');
  const read = controller.api.get;
  const list = createOpsList((query) => finReadPage(read, shipmentPath, query), {
    summary: 'true',
  });
  const selected = signal<FinRow | null>(null);
  const detailLoading = signal(false);
  const requestSource = signal({
    open: false,
    rows: [] as readonly FinRow[],
    cursor: null as string | null,
    query: '',
    selectedKey: '',
    loading: false,
    error: '',
  });
  const issueLocationChoices = signal<readonly Choice[]>([]);
  const returnLocationChoices = signal<readonly Choice[]>([]);
  const returnPutawayLocationChoices = signal<readonly Choice[]>([]);
  let sourceRequest = 0;
  let retrySources: () => Promise<void>;
  const selection = () => ({
    selected,
    rows: list.rows.peek(),
    idOf,
    loadDetail: async (id: string) => (read ? await read(finDetailUrl(shipmentPath, id)) : null),
  });
  const loadIssueLocations = async (releaseRequestId: string) => {
    if (!read || !context.permissions.has('warehouse:issue')) return;
    try {
      const response = finRecord(
        await read(
          `/api/v1/warehouse-issue-locations?releaseRequestId=${encodeURIComponent(releaseRequestId)}`,
        ),
      );
      issueLocationChoices.value = finRows(response.items).map((row) => ({
        value: idOf(row),
        label: `${finText(row, 'code')} · ${finText(row, 'name')} · 可用 ${finText(row, 'availableQuantity')}`,
      }));
    } catch {
      issueLocationChoices.value = [];
    }
  };
  const loadReturnLocations = async () => {
    if (!read || !context.permissions.has('shipment:return')) return;
    const selectedId = idOf(selected.peek() ?? {});
    const shipments = finRows(selected.peek()?.shipments);
    const canReceive = shipments.some((shipment) =>
      ['DISPATCHED', 'IN_TRANSIT', 'DELIVERED'].includes(stateOf(shipment)),
    );
    const canPutaway = shipments.some((shipment) =>
      finRows(shipment.returns).some((receipt) => stateOf(receipt) === 'RECEIVED'),
    );
    const [quarantine, storage] = await Promise.allSettled([
      canReceive ? read('/api/v1/shipment-return-locations') : undefined,
      canPutaway ? read('/api/v1/shipment-return-putaway-locations') : undefined,
    ]);
    if (idOf(selected.peek() ?? {}) !== selectedId) return;
    const choices = (result: PromiseSettledResult<unknown>) =>
      finRows(finRecord(result.status === 'fulfilled' ? result.value : undefined).items).map(
        (row) => ({
          value: idOf(row),
          label: `${finText(row, 'code')} · ${finText(row, 'name')}`,
        }),
      );
    returnLocationChoices.value = choices(quarantine);
    returnPutawayLocationChoices.value = choices(storage);
  };
  const writer = createOpsWriter(
    (path, body) => controller.submit(path, body),
    async () => {
      if (!canReadShipments) return;
      const [, related] = await Promise.allSettled([list.reload(), controller.load()]);
      const selectedId = idOf(selected.peek() ?? {});
      if (selectedId) await loadIssueLocations(selectedId);
      const current = selection();
      if (current.rows.some((row) => idOf(row) === idOf(selected.peek() ?? {})))
        syncSelected(current);
      await reloadSelectedDetail(current);
      await loadReturnLocations();
      if (related.status === 'rejected') throw related.reason;
    },
  );
  const loadSources = async (query = '', cursor?: string | null, append = false) => {
    retrySources = () => loadSources(query, cursor, append);
    const request = ++sourceRequest;
    requestSource.value = { ...requestSource.peek(), loading: true, error: '', query };
    const params = new URLSearchParams({ limit: '25' });
    if (query.trim()) params.set('query', query.trim());
    if (cursor) params.set('cursor', cursor);
    try {
      if (!read) throw new Error('Shipment source reader unavailable');
      const response = finRecord(await read(`/api/v1/shipment-request-sources?${params}`));
      if (request !== sourceRequest) return;
      const current = requestSource.peek();
      const rows = finRows(response.items).filter(sourceKey);
      requestSource.value = {
        ...current,
        rows: append ? [...current.rows, ...rows] : rows,
        cursor: typeof response.nextCursor === 'string' ? response.nextCursor : null,
        query,
        selectedKey: append ? current.selectedKey : '',
        loading: false,
        error: '',
      };
    } catch (error) {
      if (request !== sourceRequest) return;
      requestSource.value = {
        ...requestSource.peek(),
        loading: false,
        error:
          error instanceof RequestError && error.status === 403
            ? '当前权限无法查看可履约来源，请联系管理员核对发货申请权限和数据范围。'
            : '可履约来源加载失败，请重试。',
      };
    }
  };
  const openRequestPicker = async () => {
    requestSource.value = {
      open: true,
      rows: [],
      cursor: null,
      query: '',
      selectedKey: '',
      loading: false,
      error: '',
    };
    await loadSources();
  };
  const closeRequestPicker = () => {
    sourceRequest += 1;
    requestSource.value = { ...requestSource.peek(), open: false };
  };
  const selectSource = (key: string) => {
    requestSource.value = { ...requestSource.peek(), selectedKey: key };
  };
  const loadMoreSources = () => {
    const current = requestSource.peek();
    if (current.cursor) void loadSources(current.query, current.cursor, true);
  };
  const openRequestForm = () => {
    const current = requestSource.peek();
    if (!current.open || current.loading || current.error || !current.selectedKey) return;
    const source = current.rows.find((row) => sourceKey(row) === current.selectedKey);
    if (!source) return;
    writer.open(shipmentRequest(source));
    closeRequestPicker();
  };
  const close = () => {
    if (writer.busy.peek()) return;
    selected.value = null;
    detailLoading.value = false;
    writer.close();
  };
  const open = async (row: FinRow) => {
    writer.close();
    writer.notice.value = '';
    selected.value = row;
    detailLoading.value = true;
    await reloadSelectedDetail(selection());
    if (idOf(selected.peek() ?? {}) === idOf(row)) await loadIssueLocations(idOf(row));
    await loadReturnLocations();
    if (idOf(selected.peek() ?? {}) === idOf(row)) detailLoading.value = false;
  };
  return {
    list,
    selected,
    detailLoading,
    writer,
    requestSource,
    openRequestPicker,
    closeRequestPicker,
    retrySources: () => retrySources(),
    loadSources,
    selectSource,
    loadMoreSources,
    openRequestForm,
    locationChoices: () => issueLocationChoices.peek(),
    returnLocationChoices: () => returnLocationChoices.value,
    returnPutawayLocationChoices: () => returnPutawayLocationChoices.value,
    close,
    open,
  };
}

type Model = ReturnType<typeof createShipmentModel>;

function ShipmentSummary({ model }: Readonly<{ model: Model }>) {
  const summary = finRecord(model.list.summary.value);
  return (
    <SummaryCards
      label="发货状态汇总"
      testId="kt-shipment-summary"
      items={[
        {
          id: 'requests',
          label: '放行申请',
          value: finText(summary, 'requests') || '—',
          hint: '全部放行申请 · 张',
        },
        {
          id: 'exceptions',
          label: '例外待审',
          value: finText(summary, 'exceptions') || '—',
          hint: '待例外审批的放行申请 · 张',
        },
        {
          id: 'released',
          label: '已放行',
          value: finText(summary, 'released') || '—',
          hint: '已执行仓库放行的申请 · 张',
        },
        {
          id: 'delivered',
          label: '已签收',
          value: finText(summary, 'delivered') || '—',
          hint: '已登记签收的发运单 · 票',
        },
      ]}
    />
  );
}

const shipmentColumns = (open: Model['open']): readonly DataTableColumn<FinRow>[] => [
  {
    key: 'request',
    header: '放行申请号',
    sortable: true,
    field: numberOf,
    render: (row) => <strong data-testid="kt-shipment-number">{numberOf(row) || '—'}</strong>,
  },
  opsColumn('销售订单', 'orderNumber', 'order_number'),
  opsColumn('生产工单', 'productionOrderNumber', 'production_order_number'),
  opsColumn('成品批次', 'lotNumber', 'lot_number'),
  {
    key: 'state',
    header: '状态',
    sortable: true,
    field: stateOf,
    render: (row) => (
      <span class={`console-chip state-${stateOf(row).toLowerCase()}`}>{labelOf(row)}</span>
    ),
  },
  {
    key: 'actions',
    header: '操作',
    render: (row) =>
      idOf(row) ? (
        <button
          type="button"
          class="secondary compact"
          data-testid="kt-shipment-open"
          onClick={() => {
            void open(row);
          }}
        >
          查看
        </button>
      ) : (
        '—'
      ),
  },
];

function ShipmentDrawer({
  model,
  context,
}: Readonly<{ model: Model; context: ProductionOrderHostContext }>) {
  const { writer } = model;
  const row = model.selected.value;
  const form = writer.form.value;
  if (!row && !form) return null;
  return (
    <DetailDrawer
      title={row ? numberOf(row) || '发货放行' : (form?.title ?? '')}
      onClose={model.close}
      footer={<ConsoleNotice message={writer.notice.value} />}
    >
      {row ? <ShipmentDetail row={row} context={context} close={model.close} /> : null}
      {row && !form && !model.detailLoading.value ? (
        <div class="fin-filters">
          {shipmentForms(
            row,
            context.permissions,
            model.locationChoices(),
            model.returnLocationChoices(),
            model.returnPutawayLocationChoices(),
          ).map((action) => (
            <button
              key={action.label}
              type="button"
              class="secondary compact"
              onClick={() => {
                writer.open(action.form);
              }}
            >
              {action.label}
            </button>
          ))}
        </div>
      ) : null}
      {row &&
      stateOf(row) === 'RELEASED' &&
      context.permissions.has('warehouse:issue') &&
      model.locationChoices().length === 0 &&
      !finRows(row.warehouseIssues).some(
        (issue) => issue.state === 'DRAFT' || issue.state === 'POSTED',
      ) ? (
        <p role="status">
          没有可用整卷库存库位，或放行/付款/质量/有效成本条件已变化。请刷新来源与库存后重试。
        </p>
      ) : null}
      {model.detailLoading.value ? <p role="status">正在加载详情…</p> : null}
      <OpsInlineForm model={writer} />
      <FocusAnchor token={`${form?.title ?? ''}|${stateOf(row ?? {})}|${writer.notice.value}`} />
    </DetailDrawer>
  );
}

export function mountShipmentConsole(host: HTMLElement, context: ProductionOrderHostContext) {
  const model = createShipmentModel(context);
  const canReadShipments = context.permissions.has('shipment:read');
  const columns = shipmentColumns(model.open);
  const Page = () => (
    <div class="commercial-console-page fin-page">
      <PageHeader
        title="发货放行与物流签收"
        actions={
          context.permissions.has('shipment:request') ? (
            <button
              class="primary"
              type="button"
              data-testid="kt-shipment-create"
              onClick={() => void model.openRequestPicker()}
            >
              ＋ 发起发货门禁检查
            </button>
          ) : undefined
        }
      />
      {model.requestSource.value.open ? (
        <section class="console-panel" aria-label="发货履约来源选择">
          <h2>选择订单行与已放行成品卷</h2>
          {model.requestSource.value.error ? (
            <>
              <p role="alert">{model.requestSource.value.error}</p>
              <button
                type="button"
                class="secondary compact"
                onClick={() => void model.retrySources()}
              >
                重试查找可履约来源
              </button>
            </>
          ) : null}
          <label>
            搜索订单、行描述、工单或卷号
            <input
              type="search"
              value={model.requestSource.value.query}
              onInput={(event) => void model.loadSources(event.currentTarget.value)}
            />
          </label>
          {model.requestSource.value.loading ? <p role="status">正在查找可履约来源…</p> : null}
          {model.requestSource.value.rows.length && !model.requestSource.value.error ? (
            <label>
              可履约来源
              <select
                value={model.requestSource.value.selectedKey}
                disabled={model.requestSource.value.loading}
                onChange={(event) => {
                  model.selectSource(event.currentTarget.value);
                }}
              >
                <option value="">请选择订单行与生产卷</option>
                {model.requestSource.value.rows.map((source) => {
                  const key = sourceKey(source);
                  return (
                    <option key={key} value={key}>
                      {finText(source, 'salesOrderNumber')} · {finText(source, 'lineDescription')} ·{' '}
                      {finText(source, 'rollNumber')} / {finText(source, 'lotNumber')} ·{' '}
                      {finText(source, 'quantity')} {finText(source, 'baseUnitCode')}
                    </option>
                  );
                })}
              </select>
            </label>
          ) : !model.requestSource.value.loading && !model.requestSource.value.error ? (
            <p role="status">
              没有通过订单、质量、成本和付款门禁的可履约来源。请核对订单行与成品卷的放行状态。
            </p>
          ) : null}
          {model.requestSource.value.cursor && !model.requestSource.value.error ? (
            <button
              type="button"
              class="secondary compact"
              disabled={model.requestSource.value.loading}
              onClick={model.loadMoreSources}
            >
              加载更多来源
            </button>
          ) : null}
          <button
            type="button"
            class="primary compact"
            disabled={
              !model.requestSource.value.selectedKey ||
              model.requestSource.value.loading ||
              Boolean(model.requestSource.value.error)
            }
            onClick={model.openRequestForm}
          >
            继续填写放行申请
          </button>
          <button type="button" class="secondary compact" onClick={model.closeRequestPicker}>
            取消
          </button>
        </section>
      ) : null}
      {model.selected.value || model.writer.form.value ? null : (
        <ConsoleNotice message={model.writer.notice.value} />
      )}
      {canReadShipments ? <ShipmentSummary model={model} /> : null}
      {canReadShipments ? (
        <OpsLedger
          prefix="kt-shipment"
          label="发货放行"
          states={states}
          columns={columns}
          model={model.list}
        />
      ) : null}
      {canReadShipments ? <ShipmentDrawer model={model} context={context} /> : null}
      <ConsoleConfirmDialog pending={model.writer.confirmation} />
    </div>
  );
  render(<Page />, host);
  if (canReadShipments) void model.list.reload();
}
