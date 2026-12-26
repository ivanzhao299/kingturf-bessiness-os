import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import type { ComponentType } from 'preact';
import {
  installGlobalTestDom,
  expectTestElement,
  TestElement,
} from '../../../test/fixtures/preact-dom';
import { CustomerConsolePage } from './customer-console';
import type { CustomerConsolePorts } from './customer-ports';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const first = { id: 'customer-1', customerNumber: 'C-1', name: '学校', status: 'ACTIVE' };
const second = { id: 'customer-2', customerNumber: 'C-2', name: '球场', status: 'ACTIVE' };
const opportunity = { id: 'op-1', customerId: first.id, name: '项目' };
const initial = {
  customer: first,
  opportunities: [opportunity],
  contacts: [{ name: '旧联系人', primary: true }],
};
const refreshed = {
  ...initial,
  contacts: [{ name: '新联系人', primary: true }],
};
const other = {
  customer: second,
  opportunities: [{ id: 'op-2', customerId: second.id, name: '另一个项目' }],
  contacts: [],
};
type View = Readonly<Record<string, unknown>> | null;
function deferred() {
  let resolve!: (value: View) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<View>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const mounted: TestElement[] = [];
const originalConnected = Object.getOwnPropertyDescriptor(TestElement.prototype, 'isConnected');
const originalClosest = Object.getOwnPropertyDescriptor(TestElement.prototype, 'closest');
function restoreProperty(key: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(TestElement.prototype, key, descriptor);
  else Reflect.deleteProperty(TestElement.prototype, key);
}

function mount(
  load360 = vi.fn((id: string): Promise<View> =>
    Promise.resolve(id === first.id ? initial : other),
  ),
) {
  const { document } = installGlobalTestDom();
  const events = new EventTarget();
  const windowEvents = new EventTarget();
  Object.assign(document, {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    visibilityState: 'visible',
  });
  vi.stubGlobal('window', Object.assign(windowEvents, { document }));
  Object.defineProperty(TestElement.prototype, 'isConnected', {
    configurable: true,
    get(this: TestElement) {
      return document.documentElement.contains(this);
    },
  });
  Object.defineProperty(TestElement.prototype, 'closest', {
    configurable: true,
    value(this: TestElement, selector: string) {
      for (
        let node: TestElement | null = this.parentNode as TestElement | null;
        node;
        node = node.parentNode as TestElement | null
      ) {
        if (selector === '[hidden]' && node.hidden) return node;
      }
      return null;
    },
  });
  const startQuote = vi.fn();
  const refresh = vi.fn().mockResolvedValue([first, second]);
  const ports: CustomerConsolePorts = {
    permissions: new Set(['customer:read', 'customer-360:read', 'customer:update', 'quote:create']),
    initialCustomers: [first, second],
    opportunities: [],
    textValue: (value, fallback = '') => (typeof value === 'string' ? value : fallback),
    submit: vi.fn().mockResolvedValue(null),
    createContact: vi.fn().mockResolvedValue(null),
    createActivity: vi.fn().mockResolvedValue(null),
    refresh,
    load360,
    startQuote,
  };
  const host = document.createElement('div');
  document.documentElement.appendChild(host);
  mounted.push(host);
  render(h(CustomerConsolePage(ports) as ComponentType, {}), host);
  const find = (selector: string): TestElement => expectTestElement(host.querySelector(selector));
  const open = async (index = 0): Promise<void> => {
    expectTestElement(host.querySelectorAll('[data-testid="kt-customer-open"]')[index]).click();
    await flush();
  };
  return { host, find, open, load360, refresh, startQuote, events, windowEvents };
}

afterEach(() => {
  for (const host of mounted.splice(0)) {
    render(null, host);
    host.remove();
  }
  restoreProperty('isConnected', originalConnected);
  restoreProperty('closest', originalClosest);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TD-CRM-016 客户归属变化与报价起草', () => {
  it('点击起草重新读取客户，只带入最新获授权联系人，重复点击只发一次请求', async () => {
    const pending = deferred();
    const load360 = vi.fn().mockResolvedValueOnce(initial).mockReturnValueOnce(pending.promise);
    const { open, find, startQuote } = mount(load360);
    await open();
    expect(load360).toHaveBeenCalledTimes(1);
    const button = find('[data-testid="kt-customer-quote"]');
    button.click();
    button.click();
    expect(load360).toHaveBeenCalledTimes(2);
    expect(load360).toHaveBeenLastCalledWith(first.id);
    expect(startQuote).not.toHaveBeenCalled();
    pending.resolve(refreshed);
    await flush();
    expect(startQuote).toHaveBeenCalledTimes(1);
    expect(startQuote).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: first.id,
        opportunityId: opportunity.id,
        contacts: [{ name: '新联系人', primary: true }],
      }),
    );
  });

  it.each([
    ['客户不可见', () => Promise.reject(Object.assign(new Error('not found'), { status: 404 }))],
    ['网络错误', () => Promise.reject(new Error('offline'))],
    ['客户为空', () => Promise.resolve(null)],
    ['客户不匹配', () => Promise.resolve(other)],
    [
      '商机关联变更',
      () =>
        Promise.resolve({
          ...refreshed,
          opportunities: [{ ...opportunity, customerId: second.id }],
        }),
    ],
    ['选定商机已移除', () => Promise.resolve({ ...refreshed, opportunities: [] })],
  ])('%s时清除旧详情并阻止起草', async (_name, result) => {
    const load360 = vi.fn().mockResolvedValueOnce(initial).mockImplementationOnce(result);
    const { host, open, find, startQuote } = mount(load360);
    await open();
    find('[data-testid="kt-customer-quote"]').click();
    await flush();
    expect(startQuote).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="kt-customer-quote"]')).toBeNull();
    expect(host.textContent).not.toContain('旧联系人');
  });

  it.each(['关闭', '切换'])('%s抽屉后忽略迟到的起草结果', async (action) => {
    const pending = deferred();
    const load360 = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(other);
    const { host, open, find, startQuote } = mount(load360);
    await open();
    find('[data-testid="kt-customer-quote"]').click();
    if (action === '关闭') {
      find('.drawer-close').click();
      await flush();
    } else {
      await open(1);
    }
    pending.resolve(refreshed);
    await flush();
    expect(startQuote).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain('新联系人');
    if (action === '切换') expect(host.textContent).toContain('球场');
  });

  it('切走路由后，即使原抽屉仍挂载也不可发起跳转', async () => {
    const pending = deferred();
    const load360 = vi.fn().mockResolvedValueOnce(initial).mockReturnValueOnce(pending.promise);
    const { host, open, find, startQuote } = mount(load360);
    await open();
    find('[data-testid="kt-customer-quote"]').click();
    host.hidden = true;
    pending.resolve(refreshed);
    await flush();
    expect(startQuote).not.toHaveBeenCalled();
  });

  it('同一客户重新打开后，第一次读取迟到也不能恢复已失权的详情', async () => {
    const pending = deferred();
    const load360 = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(null);
    const { host, open, find } = mount(load360);
    await open();
    find('.drawer-close').click();
    await flush();
    await open();
    pending.resolve(initial);
    await flush();
    expect(host.textContent).not.toContain('旧联系人');
    expect(host.querySelector('[data-testid="kt-customer-quote"]')).toBeNull();
    expect(host.textContent).toContain('无法核验');
  });

  it('路由隐藏期间不读，返回客户页即重验，与紧随的焦点事件合并', async () => {
    const load360 = vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce(null);
    const { host, open, windowEvents } = mount(load360);
    await open();
    host.hidden = true;
    windowEvents.dispatchEvent(new Event('hashchange'));
    expect(load360).toHaveBeenCalledTimes(1);
    host.hidden = false;
    windowEvents.dispatchEvent(new Event('hashchange'));
    windowEvents.dispatchEvent(new Event('focus'));
    await flush();
    expect(load360).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain('旧联系人');
  });

  it('客户列表刷新未完成时回焦也必须重验，列表响应不能恢复已清除的详情', async () => {
    const pending = deferred();
    const load360 = vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce(null);
    const { host, find, open, windowEvents, refresh } = mount(load360);
    refresh.mockReturnValueOnce(pending.promise.then(() => [first, second]));
    await open();
    find('[data-testid="kt-customer-refresh"]').click();
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    windowEvents.dispatchEvent(new Event('focus'));
    await flush();
    expect(load360).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain('旧联系人');
    pending.resolve(null);
    await flush();
    expect(host.querySelector('[data-testid="kt-customer-quote"]')).toBeNull();
  });

  it('回焦断网遮蔽旧资料但保留输入，再次回焦确认 404 后清除表单', async () => {
    const load360 = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(Object.assign(new Error('not found'), { status: 404 }));
    const { host, open, find, windowEvents } = mount(load360);
    await open();
    find('[data-testid="kt-customer-add-contact"]').click();
    await flush();
    const input = find('input[name="name"]');
    input.value = '待录入';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    windowEvents.dispatchEvent(new Event('focus'));
    await flush();
    expect(host.textContent).not.toContain('旧联系人');
    expect(find('input[name="name"]').value).toBe('待录入');
    windowEvents.dispatchEvent(new Event('focus'));
    await flush();
    expect(host.querySelector('input[name="name"]')).toBeNull();
    expect(host.textContent).not.toContain('旧联系人');
    expect(load360).toHaveBeenCalledTimes(3);
  });

  it('窗口恢复焦点时重验，失去权限后清除已打开的联系人和入口', async () => {
    const load360 = vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce(null);
    const { host, open, windowEvents, startQuote } = mount(load360);
    await open();
    windowEvents.dispatchEvent(new Event('focus'));
    await flush();
    expect(load360).toHaveBeenCalledTimes(2);
    expect(load360).toHaveBeenLastCalledWith(first.id);
    expect(host.textContent).not.toContain('旧联系人');
    expect(host.querySelector('[data-testid="kt-customer-quote"]')).toBeNull();
    expect(startQuote).not.toHaveBeenCalled();
  });

  it('页面恢复可见时重验，切换客户后旧重验不能覆盖新详情', async () => {
    const pending = deferred();
    const load360 = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(other);
    const { host, open, events, startQuote } = mount(load360);
    await open();
    events.dispatchEvent(new Event('visibilitychange'));
    expect(load360).toHaveBeenCalledTimes(2);
    await open(1);
    pending.resolve(refreshed);
    await flush();
    expect(host.textContent).not.toContain('新联系人');
    expect(host.textContent).toContain('另一个项目');
    expect(startQuote).not.toHaveBeenCalled();
  });
});
