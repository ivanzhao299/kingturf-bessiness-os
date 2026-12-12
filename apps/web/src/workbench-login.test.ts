import { afterEach, describe, expect, it, vi } from 'vitest';
import { offerWorkbenchLogin, takeWorkbenchResult } from './workbench-login';
import { createBehaviorElement, type BehaviorElement } from '../test/fixtures/behavior-dom';

function mount(href: string, enabled: boolean) {
  const url = new URL(href);
  const assign = vi.fn();
  const replaceState = vi.fn();
  vi.stubGlobal('location', { href, pathname: url.pathname, hash: url.hash, assign });
  vi.stubGlobal('history', { replaceState });
  vi.stubGlobal('document', {
    createElement: (tag: string) => Object.assign(createBehaviorElement(tag), { style: {} }),
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response(JSON.stringify({ enabled })))),
  );
  const added: BehaviorElement[] = [];
  const status = Object.assign(createBehaviorElement('p'), {
    before: (node: BehaviorElement) => added.push(node),
  }) as unknown as HTMLElement;
  return { assign, replaceState, added, status };
}
const form = { isConnected: true } as HTMLElement;

afterEach(() => vi.unstubAllGlobals());

describe('workbench button on the login page', () => {
  it('stays hidden while workbench sign-in is off', async () => {
    const page = mount('https://erp.example/', false);
    await offerWorkbenchLogin(form, page.status);
    expect(page.added).toHaveLength(0);
  });

  it('starts sign-in in the same window and returns to the current page', async () => {
    const page = mount('https://erp.example/?workbench=failed#/orders', true);
    await offerWorkbenchLogin(form, page.status);
    expect(page.status.textContent).toContain('工作台账号登录失败');
    page.added[0]?.click();
    expect(page.assign).toHaveBeenCalledExactlyOnceWith(
      '/api/v1/auth/workbench/start?returnTo=%2F%23%2Forders',
    );
  });

  it('shows known results only, once, and cleans the address', () => {
    const page = mount('https://erp.example/?workbench=unlinked&x=1#/a', true);
    expect(takeWorkbenchResult()?.message).toContain('尚未绑定');
    expect(page.replaceState).toHaveBeenCalledWith(null, '', '/?x=1#/a');
    mount('https://erp.example/?workbench=%3Cscript%3E', true);
    expect(takeWorkbenchResult()).toBeNull();
  });
});
