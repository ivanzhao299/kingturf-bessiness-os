import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BehaviorElement,
  BehaviorInput,
  BehaviorSelect,
  createBehaviorElement,
  findElement,
  flushBehaviorPromises,
  htmlElement,
} from '../../test/fixtures/behavior-dom';
import { openOrderReleaseForm, type ReleaseOptions } from './order-release-form';

const options: ReleaseOptions = {
  quoteRevisionId: 'quote-1',
  quoteSnapshotId: 'snapshot-1',
  customerId: 'customer-1',
  opportunityId: 'opportunity-1',
  quoteNumber: 'Q-1',
  currency: 'CNY',
  total: '95.000000',
  lines: [
    {
      id: 'line-1',
      line_number: 1,
      description: '服务费',
      quantity: '1',
      unit_code: 'EA',
      unit_price: '100.000000',
      netTotal: '95.000000',
    },
  ],
  creditDecisions: [{ id: 'credit-1', valid_until: '2099-01-01' }],
  contracts: [
    {
      id: 'contract-1',
      contract_number: 'C-1',
      signature_evidence_id: 'signature-1',
      payment_plan_version_id: 'plan-1',
    },
  ],
  itemVersions: [{ id: 'item-1', sku: 'FG-1', name: '草坪', base_unit_code: 'M2' }],
  unitConversions: [{ sales_unit_code: 'M2', base_unit_code: 'M2', conversion_factor: '1' }],
};

describe('order release form', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps hidden product selectors optional for service lines and requires them for products', async () => {
    vi.stubGlobal('document', { createElement: createBehaviorElement });
    vi.stubGlobal('HTMLElement', BehaviorElement);
    vi.stubGlobal('HTMLInputElement', BehaviorInput);
    vi.stubGlobal('HTMLSelectElement', BehaviorSelect);
    const host = createBehaviorElement('main');
    const submit = vi
      .fn<(payload: Record<string, unknown>) => Promise<void>>()
      .mockResolvedValue(undefined);
    openOrderReleaseForm(htmlElement(host), options, submit);

    const dialog = findElement(host, (node) => node.tagName === 'DIALOG');
    const form = findElement(dialog, (node) => node.tagName === 'FORM');
    const selects = form.querySelectorAll('select');
    const kind = selects[2];
    const item = selects[3];
    if (!kind || !item) throw new Error('line controls missing');
    const productFields = findElement(form, (node) =>
      node.classList.contains('order-release-product-fields'),
    );
    expect(item.required).toBe(false);
    expect(productFields.hidden).toBe(true);

    kind.value = 'PRODUCT';
    kind.dispatchEvent(new Event('change'));
    expect(item.required).toBe(true);
    expect(productFields.hidden).toBe(false);
    kind.value = 'SERVICE';
    kind.dispatchEvent(new Event('change'));
    expect(item.required).toBe(false);
    expect(productFields.hidden).toBe(true);

    const number = form.querySelectorAll('input')[0];
    if (!number) throw new Error('order number input missing');
    number.value = 'SO-1';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await flushBehaviorPromises();
    expect(submit).toHaveBeenCalledOnce();
    const submitted = submit.mock.calls[0]?.[0];
    if (!submitted) throw new Error('order release payload missing');
    expect(submitted.lines).toEqual([
      expect.objectContaining({ lineKind: 'SERVICE', quoteLineId: 'line-1' }),
    ]);
  });
});
