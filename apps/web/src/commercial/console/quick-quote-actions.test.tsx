import { render } from 'preact';
import { describe, expect, it, vi } from 'vitest';
import { installGlobalTestDom, type TestElement } from '../../../test/fixtures/preact-dom';
import { draftFor, quoteLauncherFor } from '../quote-draft';
import { CustomerQuoteAction } from './quick-quote-actions';

const customer = { id: 'school', name: '学校' };
const first = { id: 'op-1', customerId: 'school', name: '球场' };
const second = { id: 'op-2', customerId: 'school', name: '操场' };
const view = {
  customer,
  opportunities: [first, second],
  contacts: [
    { name: '主联系人', primary: true, email: 'private@example.test', phone: '123' },
    { name: '他人', customerId: 'other' },
    { id: 'hidden', primary: true },
  ],
};

function mount(source: Readonly<Record<string, unknown>>) {
  const host = installGlobalTestDom().document.createElement('div');
  const start = vi.fn();
  const close = vi.fn();
  const readCustomer = vi.fn().mockResolvedValue(source);
  const invalidate = vi.fn();
  render(
    <CustomerQuoteAction
      customer={customer}
      view={source}
      start={start}
      close={close}
      readCustomer={readCustomer}
      invalidate={invalidate}
    />,
    host,
  );
  const button = () => host.querySelector('[data-testid="kt-customer-quote"]') as TestElement;
  const mountedButton = host.querySelector('[data-testid="kt-customer-quote"]');
  if (mountedButton) Object.assign(mountedButton, { isConnected: true, closest: () => null });
  return { host, start, close, button, readCustomer, invalidate };
}

describe('客户与商机起草入口', () => {
  it('多商机需明确选择，不带出受限联系人、电话或邮箱', async () => {
    const { host, button, start, close } = mount(view);
    expect(button().disabled).toBe(true);
    const select = host.querySelector('select') as TestElement;
    select.value = 'op-2';
    select.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
    expect(button().disabled).toBe(false);
    button().click();
    await Promise.resolve();
    expect(start).toHaveBeenCalledWith({
      customerId: 'school',
      customerName: '学校',
      opportunityId: 'op-2',
      opportunityName: '操场',
      contacts: [{ name: '主联系人', primary: true }],
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('仅有一条可核对的商机时直接进入，过滤其他客户的记录', async () => {
    const { host, button, start } = mount({
      ...view,
      opportunities: [first, { ...second, customerId: 'other' }],
    });
    expect(host.querySelector('select')).toBeNull();
    button().click();
    await Promise.resolve();
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ opportunityId: 'op-1' }));
  });

  it.each([
    { ...view, customer: {} },
    { ...view, customer: { id: 'other' } },
    { ...view, opportunities: [] },
    { ...view, opportunities: [{ id: 'op-1' }] },
    { ...view, opportunities: [{ ...first, customerId: 'other' }] },
  ])('缺少可核验的关联时，不得用之前选中的商机起草 %#', (source) => {
    const { button, host } = mount(source);
    expect(button()).toBeNull();
    expect(host.textContent).toMatch(/关联商机|核对/u);
    expect(() => draftFor('school', source, first)).toThrow('核对');
  });

  it('缺报价创建、关联读取或政策评估能力时不提供入口', () => {
    const grants = [
      'customer:read',
      'customer-360:read',
      'opportunity:read',
      'quote:read',
      'quote:create',
      'sales-policy:evaluate',
      'sales-policy:read',
      'cost:read',
      'technical-solution:read',
      'ctr:read',
    ];
    const crm = { customer360: vi.fn() };
    expect(quoteLauncherFor(new Set(grants), crm, () => null)).toBeDefined();
    for (const removed of grants) {
      expect(
        quoteLauncherFor(new Set(grants.filter((item) => item !== removed)), crm, () => null),
      ).toBeUndefined();
    }
    expect(crm.customer360).not.toHaveBeenCalled();
  });
});
