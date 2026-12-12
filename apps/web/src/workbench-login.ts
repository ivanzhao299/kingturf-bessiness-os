import { el, setOperationStatus } from './dom';
import { exchange } from './http-core';

const RESULTS: Readonly<Record<string, string>> = {
  linked: '工作台账号已绑定，下次可直接登录',
  unlinked: '该工作台账号尚未绑定，请先用账号密码登录，再到个人资料中绑定',
  taken: '绑定失败：该工作台账号或当前账号已有绑定',
  cancelled: '已取消工作台账号登录',
  expired: '登录已过期，请重试',
  limited: '登录尝试过于频繁，请稍后再试',
  failed: '工作台账号登录失败，请重试或使用账号密码登录',
};

/** Reads the sign-in result once and removes it from the address bar. */
export function takeWorkbenchResult(): Readonly<{ ok: boolean; message: string }> | null {
  const url = new URL(globalThis.location.href);
  const result = url.searchParams.get('workbench');
  if (result === null) return null;
  url.searchParams.delete('workbench');
  globalThis.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  const message = Object.hasOwn(RESULTS, result) ? RESULTS[result] : undefined;
  return message === undefined ? null : { ok: result === 'linked', message };
}

function parseEnabled(value: unknown): boolean {
  return (
    typeof value === 'object' && value !== null && 'enabled' in value && value.enabled === true
  );
}

/** Adds the workbench button to the login form once the server says it is available. */
export async function offerWorkbenchLogin(form: HTMLElement, status: HTMLElement): Promise<void> {
  const result = takeWorkbenchResult();
  if (result) setOperationStatus(status, result.ok ? 'success' : 'error', result.message);
  const enabled = await exchange<boolean>('/api/v1/auth/workbench', undefined, parseEnabled);
  if (!enabled || !form.isConnected) return;
  const button = el('button', 'secondary', '工作台账号登录');
  button.type = 'button';
  button.dataset.testid = 'kt-workbench-login';
  // Styled here because this optional button must not grow the login stylesheet.
  Object.assign(button.style, {
    width: '100%',
    minHeight: '48px',
    marginTop: '12px',
    border: '1px solid var(--kt-border)',
    borderRadius: '11px',
    background: '#fff',
    color: '#245d46',
    cursor: 'pointer',
  });
  button.addEventListener('click', () => {
    button.disabled = true;
    const { pathname, hash } = globalThis.location;
    globalThis.location.assign(
      `/api/v1/auth/workbench/start?returnTo=${encodeURIComponent(pathname + hash)}`,
    );
  });
  status.before(button);
}

/** Login-page hook: takes only the form so the login bundle stays within its budget. */
export async function offerWorkbenchLoginOn(form: HTMLElement): Promise<void> {
  const status = form.querySelector<HTMLElement>('.login-status');
  if (status) await offerWorkbenchLogin(form, status);
}
