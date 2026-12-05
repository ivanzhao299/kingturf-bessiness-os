import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMyProfileDrawer } from './profile-self-service';
import { sessionFixture } from './test-fixtures/session';
import {
  BehaviorElement,
  createBehaviorElement,
  findElement,
  flushBehaviorPromises,
} from '../test/fixtures/behavior-dom';

const profile = (overrides: Record<string, unknown> = {}) => ({
  displayName: '王小明',
  employeeNumber: 'E-001',
  organizationName: '销售部',
  workEmail: 'wang@example.invalid',
  preferredName: null,
  version: 1,
  ...overrides,
});

const mount = (fetcher: ReturnType<typeof vi.fn>) => {
  const body = createBehaviorElement('body');
  vi.stubGlobal('document', { body, createElement: createBehaviorElement });
  vi.stubGlobal('HTMLElement', BehaviorElement);
  vi.stubGlobal('fetch', fetcher);
  const context = sessionFixture();
  const returnFocus = createBehaviorElement('summary');
  const drawer = createMyProfileDrawer(
    context,
    returnFocus as unknown as HTMLElement,
  ) as unknown as BehaviorElement;
  body.append(drawer);
  return { body, context, returnFocus, drawer };
};

const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const inputOf = (root: BehaviorElement) =>
  findElement(root, (node) => node.getAttribute('name') === 'preferredName');
const formOf = (root: BehaviorElement) => findElement(root, (node) => node.tagName === 'FORM');
const statusOf = (root: BehaviorElement) =>
  findElement(root, (node) => node.classList.contains('form-progress'));
const settle = async () => {
  await flushBehaviorPromises();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flushBehaviorPromises();
};

afterEach(() => vi.unstubAllGlobals());

describe('current user profile drawer', () => {
  it('loads and renders the four read-only fields as text', async () => {
    const page = mount(
      vi.fn().mockResolvedValue(response(profile({ displayName: '<img src=x>' }))),
    );
    await settle();
    const displayName = findElement(
      page.drawer,
      (node) => node.dataset.profileField === 'displayName',
    );
    expect(displayName.textContent).toBe('<img src=x>');
    expect(displayName.children).toHaveLength(0);
    expect(inputOf(page.drawer).disabled).toBe(false);
  });

  it('saves a preferred name and immediately updates the session account label', async () => {
    const updated = profile({ preferredName: '小王', version: 2 });
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response(profile()))
      .mockResolvedValueOnce(response(updated));
    const page = mount(fetcher);
    const preferredNameChanged = vi.fn();
    page.context.owner.onPreferredNameChange(preferredNameChanged);
    preferredNameChanged.mockClear();
    await settle();
    const field = inputOf(page.drawer);
    const form = formOf(page.drawer);
    field.value = '小王';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(JSON.parse((fetcher.mock.calls[1]?.[1] as RequestInit).body as string)).toEqual({
      preferredName: '小王',
      expectedVersion: 1,
    });
    expect(preferredNameChanged).toHaveBeenCalledExactlyOnceWith('小王');
    expect(statusOf(form).textContent).toBe('个人称呼已保存。');
  });

  it('refreshes the version after 409, preserves the draft, and requires a second save click', async () => {
    const conflict = { error: { code: 'conflict', message: 'Profile version conflict' } };
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response(profile()))
      .mockResolvedValueOnce(response(conflict, 409))
      .mockResolvedValueOnce(response(profile({ preferredName: '服务器称呼', version: 2 })))
      .mockResolvedValueOnce(response(profile({ preferredName: '草稿称呼', version: 3 })));
    const page = mount(fetcher);
    await settle();
    const field = inputOf(page.drawer);
    const form = formOf(page.drawer);
    field.value = '草稿称呼';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(field.value).toBe('草稿称呼');
    expect(statusOf(form).textContent).toContain('个人资料已在别处更新');
    expect(statusOf(form).textContent).toContain('草稿已保留');
    expect(findElement(page.drawer, (node) => node.textContent === '确认保存').textContent).toBe(
      '确认保存',
    );
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    await settle();
    expect(JSON.parse((fetcher.mock.calls[3]?.[1] as RequestInit).body as string)).toEqual({
      preferredName: '草稿称呼',
      expectedVersion: 2,
    });
    expect(findElement(page.drawer, (node) => node.textContent === '保存').textContent).toBe(
      '保存',
    );
  });

  it('restores focus on cancel and sends null when the user clears the preferred name', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response(profile({ preferredName: '小王' })))
      .mockResolvedValueOnce(response(profile({ version: 2 })));
    const page = mount(fetcher);
    await settle();
    const clear = findElement(page.drawer, (node) => node.textContent === '清除称呼');
    clear.click();
    expect(inputOf(page.drawer).value).toBe('');
    const form = formOf(page.drawer);
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
    expect(JSON.parse((fetcher.mock.calls[1]?.[1] as RequestInit).body as string)).toEqual({
      preferredName: null,
      expectedVersion: 1,
    });
    findElement(page.drawer, (node) => node.textContent === '取消').click();
    expect(page.returnFocus.focusCalls).toBe(1);
  });

  it('allows a user to cancel while the initial read is pending', () => {
    const fetcher = vi.fn().mockReturnValue(new Promise<Response>(() => undefined));
    const page = mount(fetcher);
    findElement(page.drawer, (node) => node.textContent === '取消').click();
    expect(page.drawer.parentElement).toBeNull();
    expect(page.returnFocus.focusCalls).toBe(1);
  });

  it('locks the draft and write actions until the profile read completes', async () => {
    let resolveRead: (value: Response) => void = () => undefined;
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveRead = resolve;
        }),
    );
    const page = mount(fetcher);
    expect(inputOf(page.drawer).disabled).toBe(true);
    expect(findElement(page.drawer, (node) => node.textContent === '清除称呼').disabled).toBe(true);
    expect(findElement(page.drawer, (node) => node.textContent === '保存').disabled).toBe(true);
    expect(findElement(page.drawer, (node) => node.textContent === '取消').disabled).toBe(false);
    resolveRead(response(profile({ preferredName: '小王' })));
    await settle();
    expect(inputOf(page.drawer).disabled).toBe(false);
    expect(inputOf(page.drawer).value).toBe('小王');
  });

  it('does not let an older profile read overwrite a newer session preferred name', async () => {
    let resolveRead: (value: Response) => void = () => undefined;
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveRead = resolve;
        }),
    );
    const page = mount(fetcher);
    page.context.owner.updatePreferredName('新称呼');
    resolveRead(response(profile({ preferredName: '旧称呼' })));
    await settle();
    expect(page.context.owner.getPreferredName()).toBe('新称呼');
    expect(inputOf(page.drawer).value).toBe('新称呼');
  });

  it('keeps editing disabled after a failed read and enables it only after explicit retry', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response({ error: { message: 'Internal server error' } }, 503))
      .mockResolvedValueOnce(response(profile()));
    const page = mount(fetcher);
    await settle();
    expect(inputOf(page.drawer).disabled).toBe(true);
    expect(findElement(page.drawer, (node) => node.textContent === '保存').disabled).toBe(true);
    expect(findElement(page.drawer, (node) => node.textContent === '重新读取资料').hidden).toBe(
      false,
    );
    findElement(page.drawer, (node) => node.textContent === '重新读取资料').click();
    await settle();
    expect(inputOf(page.drawer).disabled).toBe(false);
    expect(findElement(page.drawer, (node) => node.textContent === '保存').disabled).toBe(false);
  });

  it('removes the open profile drawer when its session owner is disposed', () => {
    const page = mount(vi.fn(() => new Promise<Response>(() => undefined)));
    page.context.owner.dispose();
    expect(page.drawer.parentElement).toBeNull();
  });
});
