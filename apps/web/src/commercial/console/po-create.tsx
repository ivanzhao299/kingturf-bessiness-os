// TD-MFG-013：普通采购单可从采购授权范围内的窄建议摘要选择来源；MRP 上下文入口保留固定来源。
import { useCallback, useEffect, useState } from 'preact/hooks';
import { DetailDrawer, FormSection, type FormSectionField } from '@kingturf/ui';
import type { PurchaseOrderConsolePorts, PurchaseProposalSource } from './po-ports';

export type PurchaseProposalOrigin = Readonly<{
  id: string;
  itemVersionId: string;
  quantity: string;
  requiredAt: string;
  number?: string;
  sku?: string;
  itemName?: string;
  unitCode?: string;
}>;
type ProposalSelection = PurchaseProposalOrigin;
type Choices = Pick<PurchaseOrderConsolePorts, 'supplierChoices' | 'itemVersionChoices'> &
  Partial<Pick<PurchaseOrderConsolePorts, 'listPurchaseProposalSources'>>;
type Props = Readonly<{
  ports: Choices;
  origin?: PurchaseProposalOrigin;
  error: string;
  close: () => void;
  submit: (values: Readonly<Record<string, string>>) => Promise<void>;
}>;

export const purchaseOrderPayload = (values: Readonly<Record<string, string>>) => ({
  poNumber: values.poNumber ?? '',
  supplierId: values.supplierId ?? '',
  supplierQuoteId: null,
  currency: 'CNY',
  issue: true,
  lines: [
    {
      itemVersionId: values.itemVersionId ?? '',
      quantity: values.quantity ?? '',
      unitPrice: values.unitPrice ?? '',
      requiredAt: values.requiredAt ?? '',
    },
  ],
  ...(values.mrpProposalId?.trim() ? { mrpProposalId: values.mrpProposalId.trim() } : {}),
});

const sourceLabel = (source: ProposalSelection): string =>
  [
    source.number,
    source.sku,
    source.itemName,
    `可转 ${source.quantity}${source.unitCode ? ` ${source.unitCode}` : ''}`,
    `需求 ${source.requiredAt}`,
  ]
    .filter((value): value is string => typeof value === 'string' && value !== '')
    .join(' · ');

export const PurchaseOrderCreateDrawer = ({ ports, origin, error, close, submit }: Props) => {
  const [selected, setSelected] = useState<ProposalSelection | null>(origin ?? null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<readonly PurchaseProposalSource[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [searching, setSearching] = useState(false);
  const [sourceError, setSourceError] = useState('');

  const searchSources = useCallback(
    async (value: string): Promise<void> => {
      if (!ports.listPurchaseProposalSources) {
        setSourceError('采购建议查询暂不可用；可以继续创建普通采购单');
        return;
      }
      setSearching(true);
      setSourceError('');
      try {
        const result = await ports.listPurchaseProposalSources(value);
        setResults(result.items);
        setHasMore(result.hasMore);
      } catch {
        setResults([]);
        setHasMore(false);
        setSourceError('采购建议加载失败，可稍后重试；也可以继续创建普通采购单');
      } finally {
        setSearching(false);
      }
    },
    [ports.listPurchaseProposalSources],
  );

  useEffect(() => {
    if (!origin && ports.listPurchaseProposalSources) void searchSources('');
  }, [origin, searchSources]);

  const itemVersionChoices = selected
    ? [
        {
          value: selected.itemVersionId,
          label: [selected.sku, selected.itemName].filter(Boolean).join(' · ') || '来源建议物料',
        },
      ]
    : ports.itemVersionChoices;
  const fields: FormSectionField[] = [
    { name: 'poNumber', label: '采购订单号', required: true },
    ports.supplierChoices.length > 0
      ? {
          name: 'supplierId',
          label: '供应商',
          type: 'select',
          required: true,
          options: ports.supplierChoices,
        }
      : { name: 'supplierId', label: '供应商编号', required: true },
    itemVersionChoices.length > 0
      ? {
          name: 'itemVersionId',
          label: selected ? '来源物料（已锁定）' : '物料',
          type: 'select',
          required: true,
          options: itemVersionChoices,
          ...(selected ? { value: selected.itemVersionId } : {}),
        }
      : {
          name: 'itemVersionId',
          label: selected ? '来源物料版本（已锁定）' : '物料版本编号',
          required: true,
          ...(selected ? { value: selected.itemVersionId } : {}),
        },
    {
      name: 'quantity',
      label: selected
        ? `数量（最多来源可转 ${selected.quantity}${selected.unitCode ? ` ${selected.unitCode}` : ''}，可减少）`
        : '数量',
      type: 'number',
      required: true,
      ...(selected ? { value: selected.quantity } : {}),
      ...(selected ? { max: Number(selected.quantity) } : {}),
    },
    { name: 'unitPrice', label: '含税单价', type: 'number', required: true },
    ...(!selected
      ? [{ name: 'requiredAt', label: '要求到货日', type: 'date' as const, required: true }]
      : []),
  ];

  return (
    <DetailDrawer title="创建采购订单" onClose={close}>
      {origin ? (
        <section data-testid="kt-po-source-fixed">
          <p>来源建议：{sourceLabel(origin)}</p>
          <input name="mrpProposalId" value={origin.id} readOnly aria-readonly="true" />
        </section>
      ) : (
        <section class="po-proposal-source-picker" data-testid="kt-po-source-picker">
          <label class="form-field">
            采购来源建议（可选）
            <input
              type="search"
              value={query}
              placeholder="输入批次号、SKU、物料名称或建议 ID"
              aria-label="搜索采购来源建议"
              data-testid="kt-po-source-search"
              onInput={(event) => {
                setQuery(event.currentTarget.value);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void searchSources(query);
                }
              }}
            />
          </label>
          <button
            type="button"
            class="secondary compact"
            data-testid="kt-po-source-search-submit"
            disabled={searching}
            onClick={() => void searchSources(query)}
          >
            {searching ? '查询中…' : '查询建议'}
          </button>
          {sourceError !== '' ? <p role="alert">{sourceError}</p> : null}
          {results.length > 0 ? (
            <ul data-testid="kt-po-source-options">
              {results.map((source) => (
                <li key={source.id}>
                  <button
                    type="button"
                    class="secondary"
                    data-testid={`kt-po-source-option-${source.id}`}
                    aria-pressed={selected?.id === source.id}
                    onClick={() => {
                      setSelected(source);
                    }}
                  >
                    {sourceLabel(source)}
                  </button>
                </li>
              ))}
            </ul>
          ) : !searching && sourceError === '' ? (
            <p data-testid="kt-po-source-empty">暂无可采购建议；可以继续创建普通采购单</p>
          ) : null}
          {hasMore ? <p>仅显示前 20 条，请输入关键词缩小范围。</p> : null}
          {selected ? (
            <div data-testid="kt-po-source-selected" data-proposal-id={selected.id}>
              已选择：{sourceLabel(selected)}
              <button
                type="button"
                class="secondary compact"
                data-testid="kt-po-source-clear"
                onClick={() => {
                  setSelected(null);
                }}
              >
                清除来源
              </button>
            </div>
          ) : null}
        </section>
      )}
      {selected ? (
        <label class="form-field" data-testid="kt-po-source-required-at">
          要求到货日（按来源建议锁定）
          <input
            type="date"
            name="requiredAt"
            value={selected.requiredAt}
            readOnly
            aria-readonly="true"
          />
        </label>
      ) : null}
      <FormSection
        key={selected?.id ?? 'no-proposal-source'}
        title="创建采购订单"
        description="订单只允许选择已准入供应商和已发布物料版本。选择建议后，物料与需求日期按来源锁定；数量可减少，但不能超过当前可转量。"
        fields={fields}
        submitLabel="签发采购订单"
        error={error}
        onSubmit={(values) =>
          submit(
            selected
              ? { ...values, mrpProposalId: selected.id, requiredAt: selected.requiredAt }
              : values,
          )
        }
      />
    </DetailDrawer>
  );
};
