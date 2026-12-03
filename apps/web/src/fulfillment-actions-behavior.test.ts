import { describe, expect, it, vi } from 'vitest';
import { createOpsWriter, trimOpsValues, type OpsForm } from './commercial/console/ops-form';
import {
  shipmentForms,
  shipmentDecision,
  shipmentRequest,
  postWarehouseIssue,
  cancelWarehouseIssue,
  confirmShipment,
  shipmentDispatch,
  cancelShipment,
  receiveShipmentReturn,
  dispositionShipmentReturn,
} from './commercial/console/shipment-forms';
import type { CommercialPermission } from './commercial/permissions';

const setup = () => {
  const submit = vi.fn<(path: string, body: Record<string, unknown>) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const load = vi.fn(() => Promise.resolve());
  const writer = createOpsWriter(submit, load);
  const choose = (form: OpsForm) => ({
    fields: form.fields,
    run: (values: Readonly<Record<string, string>>) => {
      writer.open(form);
      const pending = writer.write(values);
      void writer.confirmation.peek()?.run();
      return pending;
    },
  });
  return { submit, load, writer, choose };
};
const grants = (...values: CommercialPermission[]) => new Set(values);

describe('shipment action callback contracts', () => {
  it('offers split allocation only for posted issues and a role with dispatch permission', () => {
    const permissions = grants('shipment:dispatch');
    const posted = { id: 'issue-1', state: 'POSTED', quantity: '10' };
    expect(
      shipmentForms(
        { id: 'release-1', state: 'RELEASED', warehouseIssues: [posted] },
        permissions,
      ).map(({ label }) => label),
    ).toEqual(['新建分票（剩余 10）']);
    expect(
      shipmentForms(
        { id: 'release-1', state: 'RELEASED', warehouseIssues: [{ ...posted, state: 'DRAFT' }] },
        permissions,
      ),
    ).toHaveLength(0);
    expect(
      shipmentForms({ id: 'release-1', state: 'RELEASED', warehouseIssues: [posted] }, grants()),
    ).toHaveLength(0);
    const allocated = {
      id: 'shipment-1',
      state: 'CONFIRMED',
      warehouse_issue_id: 'issue-1',
      dispatched_quantity: '4',
      tracking_number: 'TRK-1',
    };
    const [remaining] = shipmentForms(
      { id: 'release-1', state: 'RELEASED', warehouseIssues: [posted], shipments: [allocated] },
      permissions,
    );
    expect(remaining?.label).toBe('新建分票（剩余 6）');
    const [dispatch, cancel] = shipmentForms(
      { id: 'release-1', state: 'RELEASED', warehouseIssues: [posted], shipments: [allocated] },
      permissions,
    ).slice(1);
    expect(dispatch?.label).toBe('登记发车 TRK-1');
    expect(cancel?.label).toBe('取消未发车运单 —');
    const afterCancel = shipmentForms(
      {
        id: 'release-1',
        state: 'RELEASED',
        warehouseIssues: [posted],
        shipments: [{ ...allocated, state: 'CANCELLED' }],
      },
      permissions,
    );
    expect(afterCancel.map(({ label }) => label)).toEqual(['新建分票（剩余 10）']);
  });

  it('posts a warehouse issue exactly once and only exposes cancel for an unposted draft', async () => {
    const f = setup();
    const [action] = shipmentForms(
      { id: 'release-1', state: 'RELEASED', warehouseIssues: [] },
      grants('warehouse:issue'),
      [{ value: 'loc-1', label: 'FG-A01 · 成品一区' }],
    );
    if (!action) throw new Error('Warehouse issue action missing');
    const opened = f.choose(action.form);
    const values = { issueNumber: 'ISS-1', locationId: 'loc-1', reason: '订单发货' };
    await opened.run(values);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith('/api/v1/warehouse-issues', {
      issueNumber: 'ISS-1',
      locationId: 'loc-1',
      reason: '订单发货',
      releaseRequestId: 'release-1',
      idempotencyKey: 'ISS-1',
    });
    expect(JSON.stringify(f.submit.mock.calls[0]?.[1])).toBe(
      '{"issueNumber":"ISS-1","locationId":"loc-1","reason":"订单发货","releaseRequestId":"release-1","idempotencyKey":"ISS-1"}',
    );
    expect(f.load).toHaveBeenCalledTimes(1);
    expect(f.writer.notice.peek()).toContain('成功');
    const draft = { id: 'issue-1', state: 'DRAFT' };
    const draftActions = shipmentForms(
      { id: 'release-1', state: 'RELEASED', warehouseIssues: [draft] },
      grants('warehouse:issue'),
    );
    expect(draftActions.map((entry) => entry.label)).toContain('确认仓库出库');
    expect(draftActions.map((entry) => entry.label)).toContain('取消未过账草稿');
    expect(
      postWarehouseIssue('issue-1').payload({ reason: '已拣货', evidenceReference: 'PICK-1' }),
    ).toEqual([
      '/api/v1/warehouse-issues/issue-1/post',
      { reason: '已拣货', evidence: { reference: 'PICK-1' }, idempotencyKey: 'POST-issue-1' },
    ]);
    expect(cancelWarehouseIssue('issue-1').payload({ reason: '调整拣货' })).toEqual([
      '/api/v1/warehouse-issues/issue-1/cancel',
      { reason: '调整拣货', idempotencyKey: 'CANCEL-issue-1' },
    ]);
  });

  it('posts shipment confirmation, departure, pre-departure cancellation and physical return forms', () => {
    const issue = { id: 'issue-1', quantity: '10' };
    const confirm = confirmShipment('release-1', issue);
    expect(
      confirm.payload({
        shipmentNumber: 'S-1',
        quantity: '4',
        carrierName: 'C',
        trackingNumber: 'T-1',
      }),
    ).toEqual([
      '/api/v1/shipment-releases/release-1/shipments',
      {
        shipmentNumber: 'S-1',
        warehouseIssueId: 'issue-1',
        quantity: '4',
        carrierName: 'C',
        trackingNumber: 'T-1',
        idempotencyKey: 'S-1',
      },
    ]);
    expect(
      shipmentDispatch('shipment-1').payload({
        dispatchedAt: '2026-12-01T08:00',
        location: '出货口',
        sealReference: 'SEAL-1',
      }),
    ).toEqual([
      '/api/v1/shipments/shipment-1/dispatch',
      {
        dispatchedAt: new Date('2026-12-01T08:00').toISOString(),
        location: '出货口',
        evidence: { sealReference: 'SEAL-1' },
        idempotencyKey: 'DISPATCH-shipment-1',
      },
    ]);
    expect(cancelShipment('shipment-1').payload({ reason: '订单改期' })).toEqual([
      '/api/v1/shipments/shipment-1/cancel',
      { reason: '订单改期', idempotencyKey: 'CANCEL-shipment-1' },
    ]);
    expect(
      receiveShipmentReturn('shipment-1', [{ value: 'q-1', label: '隔离区' }]).payload({
        returnNumber: 'R-1',
        quantity: '2',
        quarantineLocationId: 'q-1',
        reason: '客户退货',
      }),
    ).toEqual([
      '/api/v1/shipments/shipment-1/returns',
      {
        returnNumber: 'R-1',
        quantity: '2',
        quarantineLocationId: 'q-1',
        reason: '客户退货',
        idempotencyKey: 'R-1',
      },
    ]);
    expect(dispositionShipmentReturn('return-1', 'POSTED').payload({ reason: '质检通过' })).toEqual(
      [
        '/api/v1/shipment-returns/return-1/disposition',
        { state: 'POSTED', reason: '质检通过', evidence: {}, idempotencyKey: 'POSTED-return-1' },
      ],
    );
  });

  it('omits delivered/no-permission rows and binds POD to the clicked shipment', async () => {
    const records = [
      { id: 'delivered-1', state: 'DELIVERED' },
      { id: 'shipment-1', state: 'DISPATCHED', tracking_number: 'TRACK-1' },
      { id: 'shipment-2', state: 'IN_TRANSIT', trackingNumber: 'TRACK-2' },
    ];
    const f = setup();
    const release = { id: 'release-1', shipments: records };
    expect(shipmentForms(release, grants())).toHaveLength(0);
    const actions = shipmentForms(release, grants('shipment:track'));
    expect(actions.map(({ label }) => label)).toEqual(['登记签收 TRACK-1', '登记签收 TRACK-2']);
    const action = actions[1];
    if (!action) throw new Error('Delivery missing');
    const opened = f.choose(action.form);
    const values = {
      receiverName: 'Receiver',
      receivedAt: '2026-10-17T04:00:00Z',
      proofReference: 'POD-REF',
      location: 'Customer gate',
    };
    await opened.run(values);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith('/api/v1/shipments/shipment-2/deliver', {
      occurredAt: '2026-10-17T04:00:00Z',
      location: 'Customer gate',
      evidence: {
        receiverName: 'Receiver',
        receivedAt: '2026-10-17T04:00:00Z',
        proofReference: 'POD-REF',
      },
      idempotencyKey: 'POD-shipment-2',
    });
    expect(JSON.stringify(f.submit.mock.calls[0]?.[1])).toBe(
      '{"occurredAt":"2026-10-17T04:00:00Z","location":"Customer gate","evidence":{"receiverName":"Receiver","receivedAt":"2026-10-17T04:00:00Z","proofReference":"POD-REF"},"idempotencyKey":"POD-shipment-2"}',
    );
    expect(f.load).toHaveBeenCalledTimes(1);
    expect(f.writer.notice.peek()).toContain('成功');
    f.submit.mockRejectedValueOnce(new Error('delivery rejected'));
    await opened.run(values);
    expect(f.writer.error.peek()).toContain('delivery rejected');
    expect(f.load).toHaveBeenCalledTimes(1);
  });

  it('offers return putaway only for a received inspection-released lot', () => {
    const release = {
      id: 'release-1',
      shipments: [
        {
          id: 'shipment-1',
          state: 'DELIVERED',
          returns: [
            {
              id: 'r-pending',
              returnNumber: 'RETURN-QA',
              state: 'RECEIVED',
              returnLotQuality: 'QUARANTINE',
            },
            {
              id: 'r-ready',
              returnNumber: 'RETURN-OK',
              state: 'RECEIVED',
              returnLotQuality: 'RELEASED',
            },
          ],
        },
      ],
    };
    const storage = [{ value: 'storage-1', label: '正式库位' }];
    const labels = shipmentForms(release, grants('shipment:return'), [], [], storage).map(
      ({ label }) => label,
    );
    expect(labels).toContain('退货入库 RETURN-OK');
    expect(labels).not.toContain('退货入库 RETURN-QA');
    expect(labels).toContain('拒收退货 RETURN-QA');
  });
});

it('preserves shipment request and release decision bytes', () => {
  const create = shipmentRequest({
    salesOrderNumber: 'SO-NO',
    lineDescription: '产品',
    rollNumber: 'ROLL',
    quantity: '2.5',
    baseUnitCode: 'M2',
    salesOrderLineId: 'line-id',
    productionRollId: 'roll-id',
  });
  const payload = trimOpsValues({
    requestNumber: ' REL-1 ',
    salesOrderLineId: 'line-id',
    productionRollId: 'roll-id',
    reason: '订单交付',
  });
  expect(JSON.stringify(create.payload(payload))).toBe(
    '["/api/v1/shipment-releases",{"requestNumber":"REL-1","salesOrderLineId":"line-id","productionRollId":"roll-id","reason":"订单交付","idempotencyKey":"REL-1"}]',
  );
  for (const action of ['approve-exception', 'release'] as const) {
    const form = shipmentDecision({ id: 'release-1', request_number: 'REL-1' }, action);
    expect(JSON.stringify(form.payload({ reason: '已核对', evidenceReference: 'E-1' }))).toBe(
      `["/api/v1/shipment-releases/release-1/${action}",{"reason":"已核对","evidence":{"reference":"E-1"},"idempotencyKey":"REL-1-E-1"}]`,
    );
  }
});
