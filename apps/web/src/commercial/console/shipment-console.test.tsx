import { act } from 'preact/test-utils';
import { expect, it, vi } from 'vitest';
import {
  installGlobalTestDom,
  type TestElement,
  expectTestElement,
} from '../../../test/fixtures/preact-dom';
import { operationsContext } from '../../../test/fixtures/operations-context';
import type { ProductionOrderHostContext } from './production-order-host';
import { mountShipmentConsole } from './shipment-console';
import { RequestError } from '../../http';

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const find = (host: TestElement, selector: string): TestElement => {
  const element = host.querySelector(selector);
  if (!element) throw new Error(`Missing ${selector}`);
  return expectTestElement(element);
};

const mount = async (getSource: (path: string) => Promise<unknown>) => {
  const { context } = operationsContext();
  const host = installGlobalTestDom().document.createElement('div');
  const configured: ProductionOrderHostContext = {
    ...context,
    ports: {
      ...context.ports,
      displayMoney: () => '—',
      shipmentGateLabel: () => '—',
      businessEventLabel: () => '—',
      businessEventDetailLabel: () => '—',
      operationsNextAction: () => '—',
    },
    permissions: new Set(['shipment:read', 'shipment:request']),
    controller: {
      ...context.controller,
      opportunities: [],
      loadOrder360: () => Promise.resolve({}),
      api: {
        get: vi.fn((path: string): Promise<Record<string, unknown>> =>
          path.startsWith('/api/v1/shipment-request-sources')
            ? (getSource(path) as Promise<Record<string, unknown>>)
            : Promise.resolve({ items: [], nextCursor: null, summary: {} }),
        ),
      },
    },
  };
  await act(async () => {
    mountShipmentConsole(host as unknown as HTMLElement, configured);
    await tick();
  });
  return { host, get: configured.controller.api.get };
};

it('reports no eligible source after a successful empty response', async () => {
  const { host, get } = await mount(() => Promise.resolve({ items: [], nextCursor: null }));
  await act(async () => {
    find(host, '[data-testid="kt-shipment-create"]').click();
    await tick();
  });
  expect(get).toHaveBeenCalledWith('/api/v1/shipment-releases?limit=25&summary=true');
  expect(get).toHaveBeenCalledWith('/api/v1/shipment-request-sources?limit=25');
  expect(host.textContent).toContain('没有通过订单、质量、成本和付款门禁的可履约来源。');
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('shows loading, retries a failed read, then allows choosing the eligible source', async () => {
  const source = {
    salesOrderNumber: 'SO-100',
    salesOrderLineId: 'line-1',
    lineDescription: '人造草坪',
    productionRollId: 'roll-1',
    rollNumber: 'R-1',
    lotNumber: 'LOT-1',
    quantity: '12',
    baseUnitCode: 'M2',
  };
  const get = vi
    .fn<(path: string) => Promise<unknown>>()
    .mockRejectedValueOnce(new RequestError('无权查看', 403))
    .mockResolvedValueOnce({ items: [source], nextCursor: null });
  const { host } = await mount(get);
  const picker = find(host, '[data-testid="kt-shipment-create"]');
  await act(async () => {
    picker.click();
    await tick();
  });
  expect(host.textContent).toContain('当前权限无法查看可履约来源');
  const retry = host
    .querySelectorAll('button')
    .find((button) => button.textContent === '重试查找可履约来源');
  if (!retry) throw new Error('Missing source retry');
  await act(async () => {
    expectTestElement(retry).click();
    await tick();
  });
  expect(host.textContent).toContain('SO-100');
  const select = find(host, 'select');
  await act(async () => {
    select.value = 'line-1:roll-1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
  });
  const proceed = host
    .querySelectorAll('button')
    .find((button) => button.textContent === '继续填写放行申请');
  if (!proceed) throw new Error('Missing continue button');
  await act(async () => {
    expectTestElement(proceed).click();
    await tick();
  });
  expect(host.textContent).toContain('发起发货放行申请');
  expect(host.textContent).toContain('LOT-1');
  expect(get).toHaveBeenCalledTimes(2);
});

it('ignores a stale source read that completes after a newer search', async () => {
  let resolveOld!: (value: unknown) => void;
  const get = vi
    .fn<(path: string) => Promise<unknown>>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    )
    .mockResolvedValueOnce({
      items: [
        { salesOrderLineId: 'new-line', productionRollId: 'new-roll', salesOrderNumber: 'SO-NEW' },
      ],
      nextCursor: null,
    });
  const { host } = await mount(get);
  await act(async () => {
    find(host, '[data-testid="kt-shipment-create"]').click();
    await tick();
  });
  const query = find(host, 'input[type="search"]');
  await act(async () => {
    query.value = 'new';
    query.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
  });
  expect(host.textContent).toContain('SO-NEW');
  await act(async () => {
    resolveOld({
      items: [
        { salesOrderLineId: 'old-line', productionRollId: 'old-roll', salesOrderNumber: 'SO-OLD' },
      ],
      nextCursor: null,
    });
    await tick();
  });
  expect(host.textContent).toContain('SO-NEW');
  expect(host.textContent).not.toContain('SO-OLD');
});
