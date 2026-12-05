import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mountWorkspace } from './bootstrap';
import { mustChangeRequired, renderMustChangeScreen } from './must-change-screen';
import { SessionState, type SessionContext } from './session';
import { parseSessionRestore } from './shared/session-parser';
import { sessionResponse } from './test-fixtures/session';
import {
  BehaviorElement,
  BehaviorInput,
  createBehaviorElement,
  findElement,
  flushBehaviorPromises,
  htmlElement,
} from '../test/fixtures/behavior-dom';

const context = () => {
  let writable = true;
  return {
    session: {
      employeeId: 'employee',
      companyId: 'company',
      displayName: null,
      employeeNumber: null,
      permissions: [],
      credentialState: 'MUST_CHANGE',
    },
    generation: 'g'.repeat(43),
    csrfToken: 'v1.s.'.padEnd(10, 'x'),
    owner: {
      isCurrent: () => true,
      canWrite: () => writable,
      pause: () => {
        writable = false;
      },
      onDispose: () => undefined,
    },
    epoch: 1,
  } as unknown as SessionContext;
};

const setup = () => {
  const host = createBehaviorElement('main');
  const done = vi.fn();
  const currentSession = context();
  renderMustChangeScreen(htmlElement(host), currentSession, done);
  const form = findElement(host, (node) => node.tagName === 'FORM');
  const field = (name: string) => findElement(form, (node) => node.getAttribute('name') === name);
  return {
    host,
    done,
    currentSession,
    send: () => form.dispatchEvent(new Event('submit', { cancelable: true })),
    current: field('currentPassword'),
    next: field('password'),
    confirm: field('passwordConfirm'),
    nextError: findElement(
      form,
      (node) =>
        node.classList.contains('password-change-field-error') &&
        node.parentElement?.children.some((child) =>
          child.children.some((input) => input.getAttribute('name') === 'password'),
        ) === true,
    ),
    confirmError: findElement(
      form,
      (node) =>
        node.classList.contains('password-change-field-error') &&
        node.parentElement?.children.some((child) =>
          child.children.some((input) => input.getAttribute('name') === 'passwordConfirm'),
        ) === true,
    ),
    currentError: findElement(
      form,
      (node) =>
        node.classList.contains('password-change-field-error') &&
        node.parentElement?.children.some((child) =>
          child.children.some((input) => input.getAttribute('name') === 'currentPassword'),
        ) === true,
    ),
    submit: findElement(form, (node) => node.tagName === 'BUTTON' && node.type === 'submit'),
    status: findElement(form, (node) => node.classList.contains('password-change-status')),
    relogin: findElement(form, (node) => node.textContent === '使用新密码重新登录'),
  };
};

describe('must-change screen behavior (A1)', () => {
  beforeEach(() => {
    vi.stubGlobal('document', { createElement: createBehaviorElement });
    vi.stubGlobal('HTMLElement', BehaviorElement);
    vi.stubGlobal('HTMLInputElement', BehaviorInput);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('opens the password change screen when a restored browser session reaches the workspace', async () => {
    const host = createBehaviorElement('main');
    const state = new SessionState();
    const restored = parseSessionRestore({ ...sessionResponse(), credentialState: 'MUST_CHANGE' });
    const current = state.install(restored, state.begin());
    if (!current) throw new Error('Missing current session');
    const progress = vi.fn();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);

    await mountWorkspace(htmlElement(host), current.session, current, progress);

    expect(findElement(host, (node) => node.tagName === 'H2').textContent).toBe(
      '首次登录请修改密码',
    );
    expect(progress).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('requires matching 8 Unicode code points before any request', () => {
    const f = setup();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    f.current.value = 'temp';
    f.next.value = '🟦'.repeat(7);
    f.confirm.value = f.next.value;
    f.send();
    expect(f.nextError.textContent).toContain('至少需要 8');
    f.next.value = 'Fresh-Owned-Pass-2026';
    f.confirm.value = 'Fresh-Other-Pass-2026';
    f.send();
    expect(f.confirmError.textContent).toContain('不一致');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('counts Unicode code points and exposes paste-friendly masked fields with a visibility toggle', async () => {
    const f = setup();
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetcher);
    f.current.value = 'temp';
    f.next.value = '密码🟦'.repeat(2) + '更新';
    f.confirm.value = f.next.value;
    const visibility = findElement(
      findElement(f.host, (node) => node.tagName === 'FORM'),
      (node) => node.classList.contains('password-visibility-toggle'),
    );
    visibility.click();
    expect(f.current.type).toBe('text');
    f.send();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(f.current.getAttribute('autocomplete')).toBe('current-password');
    expect(f.next.getAttribute('autocomplete')).toBe('new-password');
    await flushBehaviorPromises();
    await flushBehaviorPromises();
    await flushBehaviorPromises();
    expect(f.current.value).toBe('');
  });

  it('submits PUT /auth/credential with an idempotency key and relogin guidance on success', async () => {
    const f = setup();
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetcher);
    f.current.value = 'Fresh-Temp-Pass-2026';
    f.next.value = 'Fresh-Owned-Pass-2026';
    f.confirm.value = 'Fresh-Owned-Pass-2026';
    f.send();
    await flushBehaviorPromises();
    await flushBehaviorPromises();
    await flushBehaviorPromises();
    expect(fetcher).toHaveBeenCalledOnce();
    const init = fetcher.mock.calls[0]?.[1] as RequestInit;
    expect(String(fetcher.mock.calls[0]?.[0])).toContain('/api/v1/auth/credential');
    expect(init.method).toBe('PUT');
    expect(new Headers(init.headers).has('idempotency-key')).toBe(true);
    expect(f.current.value).toBe('');
    expect(f.next.value).toBe('');
    expect(f.confirm.value).toBe('');
    expect(f.status.textContent).toContain('请使用新密码重新登录');
    expect(f.status.getAttribute('role')).toBe('status');
    expect(f.status.dataset.state).toBe('success');
    expect(f.currentSession.owner.canWrite()).toBe(false);
    f.relogin.click();
    expect(f.done).toHaveBeenCalledOnce();
  });

  it('shows the server rejection and re-enables retry without done()', async () => {
    const f = setup();
    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: 'forbidden', message: 'Current password is incorrect' },
        }),
        { status: 403 },
      ),
    );
    vi.stubGlobal('fetch', fetcher);
    f.current.value = 'wrong';
    f.next.value = 'Fresh-Owned-Pass-2026';
    f.confirm.value = 'Fresh-Owned-Pass-2026';
    f.send();
    await flushBehaviorPromises();
    await flushBehaviorPromises();
    expect(f.currentError.textContent).toContain('当前密码不正确');
    expect(f.submit.disabled).toBe(false);
    expect(f.currentSession.owner.canWrite()).toBe(true);
    expect(
      findElement(f.host, (node) => node.tagName === 'FORM').getAttribute('aria-busy'),
    ).toBeNull();
    expect(f.done).not.toHaveBeenCalled();
  });

  it('turns a 429 password-change response into a readable wait message', async () => {
    const f = setup();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: 'rate_limited',
              message: 'Too many password change attempts. Try again later.',
            },
          }),
          { status: 429, headers: { 'retry-after': '60' } },
        ),
      ),
    );
    f.current.value = 'Fresh-Temp-Pass-2026';
    f.next.value = 'Fresh-Owned-Pass-2026';
    f.confirm.value = 'Fresh-Owned-Pass-2026';
    f.send();
    await flushBehaviorPromises();
    await flushBehaviorPromises();
    expect(f.status.textContent).toContain('尝试次数已达上限');
    expect(f.submit.disabled).toBe(false);
  });

  it('marks a request busy until the credential response and then leaves a relogin handoff', async () => {
    const f = setup();
    let resolveResponse: (response: Response) => void = () => undefined;
    const response = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(response));
    f.current.value = 'Fresh-Temp-Pass-2026';
    f.next.value = 'Fresh-Owned-Pass-2026';
    f.confirm.value = 'Fresh-Owned-Pass-2026';
    f.send();
    const form = findElement(f.host, (node) => node.tagName === 'FORM');
    expect(form.dataset.passwordChangePending).toBe('true');
    expect(form.getAttribute('aria-busy')).toBe('true');
    resolveResponse(new Response(null, { status: 204 }));
    await flushBehaviorPromises();
    await flushBehaviorPromises();
    await flushBehaviorPromises();
    expect(form.dataset.passwordChangePending).toBeUndefined();
    expect(form.dataset.passwordChangeSucceeded).toBe('true');
    expect(form.getAttribute('aria-busy')).toBeNull();
    expect(f.status.textContent).toContain('请使用新密码重新登录');
  });

  it('detects MUST_CHANGE sessions only', () => {
    expect(mustChangeRequired({ credentialState: 'MUST_CHANGE' })).toBe(true);
    expect(mustChangeRequired({ credentialState: 'OK' })).toBe(false);
    expect(mustChangeRequired({})).toBe(false);
  });
});
