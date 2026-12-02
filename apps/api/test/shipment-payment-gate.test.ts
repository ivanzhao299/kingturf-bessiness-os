import { describe, expect, it, vi } from 'vitest';
import { PostgresShipmentReadRepository } from '../src/shipment-read-repositories.ts';

const tenant = '11111111-1111-4111-8111-111111111111';
const orderId = '66666666-6666-4666-8666-666666666666';
const context = {
  actor: { companyId: tenant, employeeId: 'employee-1' },
  scopes: ['COMPANY'] as const,
  anchors: [],
};

describe('server-derived shipment payment gate read contract', () => {
  it('calls the shared tenant-bound SQL gate with an authorized order lookup', async () => {
    const gate = {
      orderId,
      planVersionId: 'plan-1',
      currency: 'USD',
      signedTotal: '0.333333',
      stageNumber: 1,
      stageCode: 'ORDER_RELEASE',
      dueEvent: 'ORDER_RELEASE',
      paidAmount: '0.100000',
      requiredAmount: '0.100000',
      eligible: true,
    };
    const query = vi.fn().mockResolvedValue({ rows: [{ gate }] });
    const repository = new PostgresShipmentReadRepository({ query } as never);
    await expect(
      repository.getOrderPaymentGate(orderId, 'ORDER_RELEASE', context),
    ).resolves.toEqual(gate);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toContain('shipment_payment_gate($1,$2,$3)');
    expect(query.mock.calls[0]?.[0]).toContain('o.tenant_id=$1 AND o.id=$2');
    expect(query.mock.calls[0]?.[1]).toEqual([tenant, orderId, 'ORDER_RELEASE']);
  });

  it('does not reveal whether an out-of-scope or missing order has a payment plan', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const repository = new PostgresShipmentReadRepository({ query } as never);
    await expect(
      repository.getOrderPaymentGate(orderId, 'SHIPMENT', context),
    ).rejects.toMatchObject({
      code: 'not_found',
      message: 'Sales order not found',
    });
  });
});
