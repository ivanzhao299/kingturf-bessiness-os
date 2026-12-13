import { el, setOperationStatus } from './dom';
import { json } from './http';
import { failureMessage } from './shared/api-error-message';
import type { SessionContext } from './session';
import { takeWorkbenchResult } from './workbench-login';

const PATH = '/api/v1/auth/workbench/link';
type LinkState = Readonly<{ enabled: boolean; linkedAt: string | null }>;

function parseLinkState(value: unknown): LinkState {
  const record = (typeof value === 'object' && value !== null ? value : {}) as Partial<LinkState>;
  return {
    enabled: record.enabled === true,
    linkedAt: typeof record.linkedAt === 'string' ? record.linkedAt : null,
  };
}

function parseAuthorizationUrl(value: unknown): string {
  const record = (typeof value === 'object' && value !== null ? value : {}) as Record<
    string,
    unknown
  >;
  const url = record.authorizationUrl;
  if (typeof url !== 'string' || !/^https?:\/\//u.test(url)) throw new Error('登录地址无效');
  return url;
}

function unlinkedForm(context: SessionContext, status: HTMLElement): HTMLElement {
  const form = el('form', 'form-section');
  const label = el('label', 'form-field', '当前登录密码');
  const password = el('input');
  password.type = 'password';
  password.required = true;
  password.autocomplete = 'current-password';
  password.dataset.testid = 'kt-workbench-password';
  label.append(password);
  const submit = el('button', 'secondary', '绑定工作台账号');
  submit.type = 'submit';
  submit.dataset.testid = 'kt-workbench-link';
  form.append(label, submit);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    setOperationStatus(status, 'loading', '正在前往工作台账号登录…');
    json<string>(
      PATH,
      context,
      { method: 'POST', body: JSON.stringify({ currentPassword: password.value }) },
      parseAuthorizationUrl,
    )
      .then((url) => {
        globalThis.location.assign(url);
      })
      .catch((error: unknown) => {
        submit.disabled = false;
        password.value = '';
        password.focus();
        setOperationStatus(status, 'error', failureMessage(error, '绑定失败，请重试'));
      });
  });
  return form;
}

function linkedView(
  context: SessionContext,
  status: HTMLElement,
  state: LinkState,
  reload: () => void,
): HTMLElement {
  const view = el('div', 'form-section');
  const since = state.linkedAt ? new Date(state.linkedAt).toLocaleDateString('zh-CN') : '';
  const remove = el('button', 'secondary', '解除绑定');
  remove.type = 'button';
  remove.dataset.testid = 'kt-workbench-unlink';
  let confirmed = false;
  remove.addEventListener('click', () => {
    if (!confirmed) {
      confirmed = true;
      remove.textContent = '确认解除绑定';
      return;
    }
    remove.disabled = true;
    json(PATH, context, { method: 'DELETE' })
      .then(() => {
        setOperationStatus(status, 'success', '已解除绑定');
        reload();
      })
      .catch((error: unknown) => {
        remove.disabled = false;
        setOperationStatus(status, 'error', failureMessage(error, '解除绑定失败，请重试'));
      });
  });
  view.append(el('p', '', `已绑定${since ? `（${since}）` : ''}`), remove);
  return view;
}

/** The owner's workbench link; stays empty while workbench sign-in is turned off. */
export function workbenchLinkSection(context: SessionContext): HTMLElement {
  const section = el('section');
  section.dataset.testid = 'kt-workbench-section';
  section.hidden = true;
  const content = el('div');
  const status = el('p', 'form-progress');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  section.append(el('h3', '', '工作台账号'), content, status);
  const load = () => {
    json<LinkState>(PATH, context, undefined, parseLinkState)
      .then((state) => {
        section.hidden = !state.enabled;
        content.replaceChildren(
          state.linkedAt ? linkedView(context, status, state, load) : unlinkedForm(context, status),
        );
      })
      .catch(() => {
        section.hidden = true;
      });
  };
  load();
  return section;
}

/** Shows the result of a finished link over the workspace. */
export function announceWorkbenchResult(): void {
  const result = takeWorkbenchResult();
  if (!result) return;
  const notice = el('p', 'form-progress');
  notice.setAttribute('role', 'status');
  notice.dataset.testid = 'kt-workbench-result';
  setOperationStatus(notice, result.ok ? 'success' : 'error', result.message);
  Object.assign(notice.style, {
    position: 'fixed',
    insetInline: '16px',
    bottom: '16px',
    zIndex: '1000',
    maxWidth: '480px',
    marginInline: 'auto',
    padding: '12px 16px',
    background: 'Canvas',
    borderRadius: '8px',
    boxShadow: '0 4px 16px rgb(0 0 0 / 20%)',
  });
  document.body.append(notice);
  globalThis.setTimeout(() => {
    notice.remove();
  }, 6000);
}
