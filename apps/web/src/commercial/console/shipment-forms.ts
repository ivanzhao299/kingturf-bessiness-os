import type { CommercialPermission } from '../permissions';
import { boundedCommandKey } from '../../shared/command-idempotency-key';
import type { Choice } from './console-choices';
import { finRows, finText, type FinRow } from './fin-kit';
import { opsForm, type OpsForm } from './ops-form';

export const shipmentPath = '/api/v1/shipment-releases';

export function shipmentRequest(source: FinRow) {
  return opsForm(
    '发起发货放行申请',
    `申请绑定 ${finText(source, 'salesOrderNumber')} · ${finText(source, 'lineDescription')} · ${finText(source, 'rollNumber')} / ${finText(source, 'lotNumber')} · ${finText(source, 'quantity')} ${finText(source, 'baseUnitCode')}。支付阶段由服务器按已签计划计算。`,
    [
      { name: 'requestNumber', label: '放行申请号', required: true },
      { name: 'reason', label: '发货事由', required: true },
    ],
    '执行门禁检查',
    (values) => [
      shipmentPath,
      {
        requestNumber: values.requestNumber,
        salesOrderLineId: finText(source, 'salesOrderLineId'),
        productionRollId: finText(source, 'productionRollId'),
        reason: values.reason,
        idempotencyKey: String(values.requestNumber),
      },
    ],
  );
}

export function warehouseIssue(releaseRequestId: string, locations: readonly Choice[]) {
  return opsForm(
    '创建仓库出库草稿',
    '草稿不扣库存；过账时会重新核对放行、质量、有效成本、付款阶段和实际库存。',
    [
      { name: 'issueNumber', label: '出库单号', required: true },
      { name: 'locationId', label: '库位', type: 'select', required: true, options: locations },
      { name: 'reason', label: '出库事由', required: true },
    ],
    '创建出库草稿',
    (values) => [
      '/api/v1/warehouse-issues',
      { ...values, releaseRequestId, idempotencyKey: String(values.issueNumber) },
    ],
  );
}

export function postWarehouseIssue(issueId: string) {
  return opsForm(
    '确认实物出库',
    '过账将写入唯一负向库存移动，提交后不可撤回；实物退回须另走收货和隔离流程。',
    [
      { name: 'reason', label: '过账说明', required: true },
      { name: 'evidenceReference', label: '拣货/装车凭证', required: true },
    ],
    '确认过账',
    (values) => [
      `/api/v1/warehouse-issues/${issueId}/post`,
      {
        reason: values.reason,
        evidence: { reference: values.evidenceReference },
        idempotencyKey: `POST-${issueId}`,
      },
    ],
  );
}

export function cancelWarehouseIssue(issueId: string) {
  return opsForm(
    '取消未过账出库草稿',
    '此操作只取消草稿，不产生库存移动；已过账出库不能取消。',
    [{ name: 'reason', label: '取消原因', required: true }],
    '取消草稿',
    (values) => [
      `/api/v1/warehouse-issues/${issueId}/cancel`,
      { reason: values.reason, idempotencyKey: `CANCEL-${issueId}` },
    ],
  );
}

export function shipmentDecision(row: FinRow, action: 'approve-exception' | 'release') {
  const approve = action === 'approve-exception';
  const id = finText(row, 'id');
  const requestNumber = finText(row, 'request_number', 'requestNumber');
  return opsForm(
    approve ? '批准发货例外' : '执行仓库放行',
    '复核门禁结果并填写审批依据。',
    [
      { name: 'reason', label: '决定理由', type: 'textarea', required: true },
      { name: 'evidenceReference', label: '审批凭证编号', required: true },
    ],
    approve ? '确认批准例外' : '确认仓库放行',
    (values) => {
      const reference = String(values.evidenceReference);
      const idempotencyKey = boundedCommandKey(
        `${requestNumber}-${reference}`,
        approve ? 'SHIP-EXCEPTION' : 'SHIP-RELEASE',
        [id, action, reference],
      );
      return [
        `${shipmentPath}/${id}/${action}`,
        {
          reason: values.reason,
          evidence: { reference: values.evidenceReference },
          idempotencyKey,
        },
      ];
    },
    '该决定将写入不可变发货证据链。',
  );
}

export function confirmShipment(releaseId: string, issue: FinRow) {
  const issueId = finText(issue, 'id');
  const remaining =
    finText(issue, 'remainingAllocation', 'remaining_allocation') || finText(issue, 'quantity');
  return opsForm(
    '确认分票',
    `创建待发运运单并占用 ${remaining} 单位出库分配；取消未发车运单只释放分配，不回加库存。`,
    [
      { name: 'shipmentNumber', label: '运单号', required: true },
      {
        name: 'quantity',
        label: '本票数量',
        type: 'number',
        min: 0.000001,
        step: 0.000001,
        required: true,
        value: remaining,
      },
      { name: 'carrierName', label: '承运商', required: true },
      { name: 'trackingNumber', label: '物流单号', required: true },
    ],
    '确认待发运运单',
    (values) => [
      `${shipmentPath}/${releaseId}/shipments`,
      {
        shipmentNumber: values.shipmentNumber,
        warehouseIssueId: issueId,
        quantity: values.quantity,
        carrierName: values.carrierName,
        trackingNumber: values.trackingNumber,
        idempotencyKey: String(values.shipmentNumber),
      },
    ],
    '该运单创建后占用出库分配；发车前可取消并释放分配。',
  );
}

export function shipmentDispatch(shipmentId: string) {
  return opsForm(
    '登记承运发车',
    '发车时重新校验已签合同付款阶段，并记录封车凭证。',
    [
      { name: 'dispatchedAt', label: '发车时间', type: 'datetime-local', required: true },
      { name: 'location', label: '发车地点', required: true },
      { name: 'sealReference', label: '封车/装车凭证编号', required: true },
    ],
    '确认发车',
    (values) => [
      `/api/v1/shipments/${shipmentId}/dispatch`,
      {
        dispatchedAt: new Date(values.dispatchedAt ?? '').toISOString(),
        location: values.location,
        evidence: { sealReference: values.sealReference },
        idempotencyKey: `DISPATCH-${shipmentId}`,
      },
    ],
    '确认后运单进入运输状态，无法取消。',
  );
}

export function cancelShipment(shipmentId: string) {
  return opsForm(
    '取消未发车运单',
    '取消只释放该运单的分票分配，不恢复仓库已过账库存。再次发运请新建运单。',
    [{ name: 'reason', label: '取消原因', required: true }],
    '取消运单并释放分配',
    (values) => [
      `/api/v1/shipments/${shipmentId}/cancel`,
      { reason: values.reason, idempotencyKey: `CANCEL-${shipmentId}` },
    ],
    '仅待发运运单可以取消。',
  );
}

export function receiveShipmentReturn(shipmentId: string, locations: readonly Choice[]) {
  return opsForm(
    '登记客户退货实物',
    '退回批次先进入隔离库位；完成质检放行后才能过账为库存。',
    [
      { name: 'returnNumber', label: '退货收货单号', required: true },
      {
        name: 'quantity',
        label: '实收数量',
        type: 'number',
        min: 0.000001,
        step: 0.000001,
        required: true,
      },
      {
        name: 'quarantineLocationId',
        label: '隔离库位',
        type: 'select',
        required: true,
        options: locations,
      },
      { name: 'reason', label: '退货原因', required: true },
    ],
    '登记实物退货',
    (values) => [
      `/api/v1/shipments/${shipmentId}/returns`,
      { ...values, idempotencyKey: String(values.returnNumber) },
    ],
  );
}

export function dispositionShipmentReturn(
  returnId: string,
  state: 'POSTED' | 'REJECTED',
  putawayLocations: readonly Choice[] = [],
) {
  return opsForm(
    state === 'POSTED' ? '检验合格后入库' : '拒收退回批次',
    state === 'POSTED'
      ? '必须已有合格的退货批次质检记录；过账会将退货批次从隔离库位调拨到正式储位。'
      : '拒收不产生库存移动，保留隔离退货证据。',
    [
      ...(state === 'POSTED'
        ? [
            {
              name: 'putawayLocationId',
              label: '正式储位',
              type: 'select' as const,
              required: true,
              options: putawayLocations,
            },
          ]
        : []),
      { name: 'reason', label: state === 'POSTED' ? '入库依据' : '拒收原因', required: true },
    ],
    state === 'POSTED' ? '过账入库' : '拒收退货',
    (values) => [
      `/api/v1/shipment-returns/${returnId}/disposition`,
      {
        state,
        reason: values.reason,
        ...(state === 'POSTED' ? { putawayLocationId: values.putawayLocationId } : {}),
        evidence: {},
        idempotencyKey: `${state}-${returnId}`,
      },
    ],
    state === 'POSTED'
      ? '确认后写入隔离库位转出与正式储位转入两条不可变流水。'
      : '拒收后不可再次处理。',
  );
}

export function shipmentDelivery(id: string) {
  return opsForm(
    '登记客户签收回单',
    '填写实际签收人、签收时间和回单编号。',
    [
      { name: 'receiverName', label: '签收人', required: true },
      { name: 'receivedAt', label: '签收时间', required: true },
      { name: 'proofReference', label: '回单/附件编号', required: true },
      { name: 'location', label: '签收地点', required: true },
    ],
    '确认签收',
    (values) => [
      `/api/v1/shipments/${id}/deliver`,
      {
        occurredAt: values.receivedAt,
        location: values.location,
        evidence: {
          receiverName: values.receiverName,
          receivedAt: values.receivedAt,
          proofReference: values.proofReference,
        },
        idempotencyKey: `POD-${id}`,
      },
    ],
    '确认后将记录客户签收，签收记录无法撤回。',
  );
}

export function shipmentForms(
  row: FinRow,
  permissions: ReadonlySet<CommercialPermission>,
  locations: readonly Choice[] = [],
  returnLocations: readonly Choice[] = [],
  returnPutawayLocations: readonly Choice[] = [],
) {
  const id = finText(row, 'id');
  if (!id) return [];
  const state = finText(row, 'state');
  const result: { label: string; form: OpsForm }[] = [];
  if (state === 'EXCEPTION_PENDING' && permissions.has('shipment:approve-exception'))
    result.push({ label: '批准例外', form: shipmentDecision(row, 'approve-exception') });
  if ((state === 'READY' || state === 'APPROVED') && permissions.has('shipment:release'))
    result.push({ label: '执行仓库放行', form: shipmentDecision(row, 'release') });
  const issues = finRows(row.warehouseIssues);
  const shipments = finRows(row.shipments);
  if (state === 'RELEASED' && permissions.has('warehouse:issue')) {
    if (!issues.some((issue) => issue.state === 'POSTED')) {
      const draft = issues.find((issue) => issue.state === 'DRAFT');
      if (draft) {
        result.push({ label: '确认仓库出库', form: postWarehouseIssue(finText(draft, 'id')) });
        result.push({ label: '取消未过账草稿', form: cancelWarehouseIssue(finText(draft, 'id')) });
      } else if (locations.length)
        result.push({ label: '创建仓库出库草稿', form: warehouseIssue(id, locations) });
    }
  }
  if (state === 'RELEASED' && permissions.has('shipment:dispatch')) {
    for (const issue of issues.filter((item) => item.state === 'POSTED')) {
      const issueId = finText(issue, 'id');
      const allocated = shipments
        .filter(
          (shipment) =>
            finText(shipment, 'warehouse_issue_id', 'warehouseIssueId') === issueId &&
            shipment.state !== 'CANCELLED',
        )
        .reduce(
          (sum, shipment) =>
            sum + Number(finText(shipment, 'dispatched_quantity', 'dispatchedQuantity') || 0),
          0,
        );
      const remaining = Math.max(0, Number(finText(issue, 'quantity') || 0) - allocated);
      if (issueId && remaining > 0)
        result.push({
          label: `新建分票（剩余 ${String(remaining)}）`,
          form: confirmShipment(id, { ...issue, remainingAllocation: String(remaining) }),
        });
    }
  }
  for (const shipment of shipments) {
    const shipmentId = finText(shipment, 'id');
    const shipmentState = finText(shipment, 'state');
    if (!shipmentId) continue;
    if (shipmentState === 'CONFIRMED' && permissions.has('shipment:dispatch')) {
      result.push({
        label: `登记发车 ${finText(shipment, 'tracking_number', 'trackingNumber')}`,
        form: shipmentDispatch(shipmentId),
      });
      result.push({
        label: `取消未发车运单 ${finText(shipment, 'shipment_number', 'shipmentNumber') || '—'}`,
        form: cancelShipment(shipmentId),
      });
    }
    if (
      (shipmentState === 'DISPATCHED' || shipmentState === 'IN_TRANSIT') &&
      permissions.has('shipment:track')
    )
      result.push({
        label: `登记签收 ${finText(shipment, 'tracking_number', 'trackingNumber')}`,
        form: shipmentDelivery(shipmentId),
      });
    if (
      ['DISPATCHED', 'IN_TRANSIT', 'DELIVERED'].includes(shipmentState) &&
      permissions.has('shipment:return') &&
      returnLocations.length
    )
      result.push({
        label: `登记退货 ${finText(shipment, 'shipment_number', 'shipmentNumber')}`,
        form: receiveShipmentReturn(shipmentId, returnLocations),
      });
    for (const receipt of finRows(shipment.returns)) {
      const receiptId = finText(receipt, 'id');
      if (
        receiptId &&
        finText(receipt, 'state') === 'RECEIVED' &&
        permissions.has('shipment:return')
      ) {
        if (returnPutawayLocations.length && finText(receipt, 'returnLotQuality') === 'RELEASED')
          result.push({
            label: `退货入库 ${finText(receipt, 'returnNumber', 'return_number')}`,
            form: dispositionShipmentReturn(receiptId, 'POSTED', returnPutawayLocations),
          });
        result.push({
          label: `拒收退货 ${finText(receipt, 'returnNumber', 'return_number')}`,
          form: dispositionShipmentReturn(receiptId, 'REJECTED'),
        });
      }
    }
  }
  return result;
}
