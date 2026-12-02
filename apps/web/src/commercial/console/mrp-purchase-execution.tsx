import type { ComponentChildren } from 'preact';
import type { MrpRow } from './mrp-ports';
import { idOf, records, textOf } from './mrp-state';

const Section = ({
  title,
  testId,
  children,
}: Readonly<{ title: string; testId: string; children: ComponentChildren }>) => (
  <section class="po-section" data-testid={testId}>
    <h3>{title}</h3>
    {children}
  </section>
);

const Allocation = ({ row }: Readonly<{ row: MrpRow }>) => {
  const trace = row.mrpTrace;
  const bomPaths =
    typeof trace === 'object' &&
    trace !== null &&
    !Array.isArray(trace) &&
    Array.isArray((trace as MrpRow).bomPaths)
      ? ((trace as MrpRow).bomPaths as unknown[])
      : [];
  return (
    <li data-testid="kt-mrp-purchase-source-allocation">
      {`销售行 ${textOf(row.sourceSalesOrderLineNumber)} · 销售量 ${textOf(row.sourceSalesQuantity)} ${textOf(row.sourceSalesUnitCode)} · 折算 ${textOf(row.sourceBaseQuantity)} ${textOf(row.sourceBaseUnitCode)}（系数 ${textOf(row.sourceConversionFactor)}）· 采购建议分配 ${textOf(row.allocatedQuantity)} ${textOf(row.proposalUnitCode)} · 已释放 ${textOf(row.releasedQuantity)} · 仍占用 ${textOf(row.activeQuantity)} · BOM 路径 ${String(bomPaths.length)} 条`}
    </li>
  );
};

const PurchaseLine = ({ row }: Readonly<{ row: MrpRow }>) => (
  <li data-testid="kt-mrp-purchase-line">
    <span>{`采购行 ${textOf(row.lineNumber)} · ${textOf(row.sku)} · 建议 ${textOf(row.orderedQuantity)} · 已收 ${textOf(row.receivedQuantity)} · 短交关闭 ${textOf(row.shortClosedQuantity)} · 未到 ${textOf(row.openQuantity)}`}</span>
    <ul>
      {records(row.sourceAllocations).map((allocation) => (
        <Allocation key={textOf(allocation.sourceSalesOrderLineId)} row={allocation} />
      ))}
    </ul>
  </li>
);

const PurchaseOrder = ({
  row,
  label,
}: Readonly<{ row: MrpRow; label: (value: unknown) => string }>) => {
  const orderId = textOf(row.orderId);
  return (
    <li key={orderId} data-testid="kt-mrp-purchase">
      <strong>{textOf(row.poNumber)}</strong>
      <span>{label(row.status)}</span>
      <ul data-testid="kt-mrp-purchase-lines">
        {records(row.lines).map((line) => (
          <PurchaseLine key={`${orderId}-${textOf(line.lineNumber)}`} row={line} />
        ))}
      </ul>
    </li>
  );
};

export const MrpPurchaseExecutionSection = ({
  current,
  detail,
  label,
}: Readonly<{ current: MrpRow; detail: MrpRow | null; label: (value: unknown) => string }>) => {
  if (current.proposal_type !== 'PURCHASE') return null;
  if (detail?.purchaseOrders === undefined)
    return (
      <Section title="执行（引用这条建议的采购订单）" testId="kt-mrp-purchases">
        <p class="mrp-muted">当前权限范围未提供采购订单明细</p>
      </Section>
    );
  const orders = records(detail.purchaseOrders).filter(
    (order) => order.proposalId === idOf(current),
  );
  return (
    <Section title="执行（引用这条建议的采购订单）" testId="kt-mrp-purchases">
      <ul class="mrp-ledger">
        {orders.map((order) => (
          <PurchaseOrder key={textOf(order.orderId)} row={order} label={label} />
        ))}
      </ul>
    </Section>
  );
};
