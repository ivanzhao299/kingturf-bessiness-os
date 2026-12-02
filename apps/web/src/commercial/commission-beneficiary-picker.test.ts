import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installGlobalTestDom, TestElement } from '../../test/fixtures/preact-dom';
import { openCommissionBeneficiaryPicker } from './commission-beneficiary-picker';
import type { FinanceRiskViewContext } from './finance-risk-view-ports';

const priorShowModal = Object.getOwnPropertyDescriptor(TestElement.prototype, 'showModal');
const priorReplaceChildren = Object.getOwnPropertyDescriptor(
  TestElement.prototype,
  'replaceChildren',
);

beforeEach(() => {
  installGlobalTestDom();
  Object.defineProperty(TestElement.prototype, 'showModal', {
    configurable: true,
    value: () => undefined,
  });
  Object.defineProperty(TestElement.prototype, 'replaceChildren', {
    configurable: true,
    value: function replaceChildren(this: TestElement, ...children: TestElement[]) {
      for (const child of [...this.childNodes]) this.removeChild(child);
      for (const child of children) this.appendChild(child);
    },
  });
});

afterEach(() => {
  if (priorShowModal) Object.defineProperty(TestElement.prototype, 'showModal', priorShowModal);
  else Reflect.deleteProperty(TestElement.prototype, 'showModal');
  if (priorReplaceChildren)
    Object.defineProperty(TestElement.prototype, 'replaceChildren', priorReplaceChildren);
  else Reflect.deleteProperty(TestElement.prototype, 'replaceChildren');
});

it('locks search input while an in-flight page is being resolved', async () => {
  const workspace = document.createElement('div');
  let resolvePage: ((value: Record<string, unknown>) => void) | undefined;
  const get = vi.fn(
    () =>
      new Promise<Record<string, unknown>>((resolve) => {
        resolvePage = resolve;
      }),
  );
  openCommissionBeneficiaryPicker(
    {
      workspace: workspace as unknown as HTMLElement,
      controller: { api: { get } },
    } as unknown as FinanceRiskViewContext,
    () => undefined,
  );

  const search = workspace.querySelector('[data-testid="kt-commission-beneficiary-search"]');
  if (!(search instanceof TestElement)) throw new Error('Expected beneficiary search input');
  expect(search.disabled).toBe(true);
  expect(get).toHaveBeenCalledTimes(1);

  resolvePage?.({ items: [], nextCursor: null, hasMore: false });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));

  expect(search.disabled).toBe(false);
});
