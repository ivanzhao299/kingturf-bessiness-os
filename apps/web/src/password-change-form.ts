import { el } from './dom';
import { json, requestId } from './http';
import { failureMessage } from './shared/api-error-message';
import type { SessionContext } from './session';

type PasswordField = Readonly<{ input: HTMLInputElement; error: HTMLElement }>;

export type PasswordChangeFormOptions = Readonly<{
  context: SessionContext;
  currentLabel?: string;
  onSuccess?: () => void;
  onRelogin: () => void;
}>;

const passwordField = (
  form: HTMLFormElement,
  name: string,
  labelText: string,
  autocomplete: 'current-password' | 'new-password',
): PasswordField => {
  const group = el('div', 'password-change-field');
  const label = el('label', 'form-field', labelText);
  const input = el('input');
  input.type = 'password';
  input.name = name;
  input.setAttribute('name', name);
  input.autocomplete = autocomplete;
  input.setAttribute('autocomplete', autocomplete);
  input.required = true;
  input.setAttribute('aria-label', labelText);
  const error = el('span', 'form-error password-change-field-error');
  error.id = `password-change-${name}-error-${crypto.randomUUID()}`;
  error.hidden = true;
  input.setAttribute('aria-describedby', error.id);
  label.append(input);
  group.append(label, error);
  form.append(group);
  return { input, error };
};

function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function createPasswordChangeForm(options: PasswordChangeFormOptions): HTMLFormElement {
  const form = el('form', 'form-section password-change-form');
  form.setAttribute('autocomplete', 'on');
  const current = passwordField(
    form,
    'currentPassword',
    options.currentLabel ?? '当前密码',
    'current-password',
  );
  const next = passwordField(form, 'password', '新密码', 'new-password');
  const confirm = passwordField(form, 'passwordConfirm', '确认新密码', 'new-password');
  const visibility = el('button', 'password-visibility-toggle', '显示密码');
  visibility.type = 'button';
  visibility.setAttribute('aria-pressed', 'false');
  visibility.addEventListener('click', () => {
    const show = visibility.getAttribute('aria-pressed') !== 'true';
    for (const field of [current.input, next.input, confirm.input])
      field.type = show ? 'text' : 'password';
    visibility.setAttribute('aria-pressed', String(show));
    visibility.textContent = show ? '隐藏密码' : '显示密码';
  });
  const submit = el('button', 'primary', '更新密码');
  submit.type = 'submit';
  const status = el('p', 'form-progress password-change-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const relogin = el('button', 'primary', '使用新密码重新登录');
  relogin.type = 'button';
  relogin.hidden = true;
  relogin.addEventListener('click', options.onRelogin);
  form.append(visibility, submit, status, relogin);

  const clearErrors = () => {
    for (const field of [current, next, confirm]) {
      field.input.removeAttribute('aria-invalid');
      field.error.hidden = true;
      field.error.textContent = '';
      delete field.error.dataset.state;
    }
    status.textContent = '';
    delete status.dataset.state;
    status.classList.remove('form-error');
    status.removeAttribute('role');
    status.setAttribute('role', 'status');
  };
  const fieldError = (field: PasswordField, message: string) => {
    field.input.setAttribute('aria-invalid', 'true');
    field.error.textContent = message;
    field.error.dataset.state = 'error';
    field.error.hidden = false;
    field.input.focus();
  };
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    clearErrors();
    if (codePointLength(next.input.value) < 15) {
      fieldError(next, '新密码至少需要 15 个 Unicode 字符');
      return;
    }
    if (next.input.value !== confirm.input.value) {
      fieldError(confirm, '两次输入的新密码不一致');
      return;
    }
    submit.disabled = true;
    for (const field of [current.input, next.input, confirm.input]) field.disabled = true;
    visibility.disabled = true;
    form.dataset.passwordChangePending = 'true';
    form.setAttribute('aria-busy', 'true');
    status.dataset.state = 'loading';
    status.textContent = '正在安全更新密码…';
    void json('/api/v1/auth/credential', options.context, {
      method: 'PUT',
      headers: { 'idempotency-key': requestId() },
      body: JSON.stringify({ currentPassword: current.input.value, password: next.input.value }),
    })
      .then(() => {
        options.context.owner.pause();
        delete form.dataset.passwordChangePending;
        form.removeAttribute('aria-busy');
        form.dataset.passwordChangeSucceeded = 'true';
        current.input.value = '';
        next.input.value = '';
        confirm.input.value = '';
        for (const field of [current.input, next.input, confirm.input]) field.disabled = true;
        visibility.disabled = true;
        submit.hidden = true;
        status.setAttribute('role', 'alert');
        status.textContent = '密码已更新，所有现有登录会话已撤销。请使用新密码重新登录。';
        status.dataset.state = 'success';
        status.setAttribute('role', 'status');
        options.onSuccess?.();
        relogin.hidden = false;
        relogin.focus();
      })
      .catch((failure: unknown) => {
        delete form.dataset.passwordChangePending;
        form.removeAttribute('aria-busy');
        const statusCode =
          typeof failure === 'object' && failure !== null && 'status' in failure
            ? failure.status
            : undefined;
        const message =
          statusCode === 429
            ? '尝试次数已达上限，请稍后再试。'
            : failureMessage(failure, '修改失败，请重试');
        status.dataset.state = 'error';
        for (const field of [current.input, next.input, confirm.input]) field.disabled = false;
        visibility.disabled = false;
        if (/当前密码.*不正确|密码.*错误|current password/iu.test(message)) {
          fieldError(current, message);
        } else {
          status.classList.add('form-error');
          status.setAttribute('role', 'alert');
          status.textContent = message;
        }
        submit.disabled = false;
      });
  });
  return form;
}
