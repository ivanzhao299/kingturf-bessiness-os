import { el } from './dom';
import { json, requestId, RequestError } from './http';
import { failureMessage } from './shared/api-error-message';
import type { SessionContext } from './session';

type OwnProfile = Readonly<{
  displayName: string | null;
  employeeNumber: string | null;
  organizationName: string | null;
  workEmail: string | null;
  preferredName: string | null;
  version: number;
}>;

type DrawerState = {
  version: number;
  loading: boolean;
  saving: boolean;
  confirming: boolean;
  closed: boolean;
};

type DrawerView = Readonly<{
  root: HTMLElement;
  drawer: HTMLElement;
  loading: HTMLElement;
  values: ReadonlyMap<string, HTMLElement>;
  form: HTMLFormElement;
  preferredInput: HTMLInputElement;
  fieldError: HTMLElement;
  clear: HTMLButtonElement;
  status: HTMLElement;
  retryRead: HTMLButtonElement;
  cancel: HTMLButtonElement;
  save: HTMLButtonElement;
  closeButton: HTMLButtonElement;
}>;

const parseProfile = (value: unknown): OwnProfile => {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('本人资料格式无效');
  const record = value as Record<string, unknown>;
  const optionalText = (key: string): string | null => {
    const item = record[key];
    if (item !== null && item !== undefined && typeof item !== 'string')
      throw new Error('本人资料格式无效');
    return item ?? null;
  };
  const version = record.version;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0)
    throw new Error('本人资料版本无效');
  return {
    displayName: optionalText('displayName'),
    employeeNumber: optionalText('employeeNumber'),
    organizationName: optionalText('organizationName'),
    workEmail: optionalText('workEmail'),
    preferredName: optionalText('preferredName'),
    version,
  };
};

const display = (value: string | null): string => {
  const text = value?.trim();
  return text === undefined || text === '' ? '未填写' : text;
};
const codePoints = (value: string): number => Array.from(value).length;

function createDrawerView(): DrawerView {
  const root = el('div', 'drawer-root');
  root.dataset.testid = 'kt-profile-self-service';
  const backdrop = el('div', 'drawer-overlay');
  const drawer = el('section', 'detail-drawer');
  drawer.setAttribute('role', 'dialog');
  drawer.setAttribute('aria-modal', 'true');
  drawer.setAttribute('aria-label', '个人资料');
  drawer.tabIndex = -1;
  const header = el('header', 'drawer-header');
  header.append(el('h2', '', '个人资料'));
  const closeButton = el('button', 'drawer-close', '×');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', '关闭个人资料');
  closeButton.dataset.testid = 'kt-profile-close';
  header.append(closeButton);
  const body = el('div', 'drawer-body');
  const loading = el('p', 'form-progress', '正在读取本人资料…');
  loading.setAttribute('role', 'status');
  const details = el('dl', 'record-detail-fields');
  const values = new Map<string, HTMLElement>();
  for (const [key, label] of [
    ['displayName', '企业姓名'],
    ['employeeNumber', '员工编号'],
    ['organizationName', '所属组织'],
    ['workEmail', '工作邮箱'],
  ] as const) {
    details.append(el('dt', '', label));
    const value = el('dd', '', '未填写');
    value.dataset.profileField = key;
    values.set(key, value);
    details.append(value);
  }
  const form = el('form', 'form-section');
  form.id = 'kt-profile-form';
  form.dataset.testid = 'kt-profile-form';
  form.setAttribute('autocomplete', 'on');
  const preferredLabel = el('label', 'form-field', '个人称呼');
  const preferredInput = el('input');
  preferredInput.name = 'preferredName';
  preferredInput.setAttribute('name', 'preferredName');
  preferredInput.type = 'text';
  preferredInput.setAttribute('autocomplete', 'nickname');
  preferredInput.setAttribute(
    'aria-describedby',
    'kt-profile-preferred-hint kt-profile-preferred-error',
  );
  preferredInput.dataset.testid = 'kt-profile-preferred-name';
  preferredLabel.append(preferredInput);
  const hint = el(
    'span',
    'field-hint',
    '最多 40 个 Unicode 字符；仅用于工作台称呼，清空后恢复企业姓名。',
  );
  hint.id = 'kt-profile-preferred-hint';
  const fieldError = el('span', 'form-error');
  fieldError.id = 'kt-profile-preferred-error';
  fieldError.hidden = true;
  const clear = el('button', 'secondary', '清除称呼');
  clear.type = 'button';
  clear.dataset.testid = 'kt-profile-clear';
  clear.addEventListener('click', () => {
    preferredInput.value = '';
    preferredInput.focus();
  });
  const status = el('p', 'form-progress');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const retryRead = el('button', 'secondary', '重新读取资料');
  retryRead.type = 'button';
  retryRead.hidden = true;
  retryRead.dataset.testid = 'kt-profile-retry-read';
  form.append(preferredLabel, hint, fieldError, clear, status);
  const footer = el('footer', 'drawer-footer');
  const cancel = el('button', 'secondary', '取消');
  cancel.type = 'button';
  cancel.dataset.testid = 'kt-profile-cancel';
  const save = el('button', 'primary', '保存');
  save.type = 'submit';
  save.setAttribute('form', form.id);
  save.dataset.testid = 'kt-profile-save';
  save.disabled = true;
  clear.disabled = true;
  preferredInput.disabled = true;
  footer.append(cancel, save);
  body.append(loading, details, retryRead, form);
  drawer.append(header, body, footer);
  root.append(backdrop, drawer);
  return {
    root,
    drawer,
    loading,
    values,
    form,
    preferredInput,
    fieldError,
    clear,
    status,
    retryRead,
    cancel,
    save,
    closeButton,
  };
}

function setBusy(view: DrawerView, state: DrawerState, busy: boolean, message = ''): void {
  state.saving = busy;
  view.form.setAttribute('aria-busy', String(busy));
  view.loading.setAttribute('aria-busy', String(busy));
  view.save.disabled = busy || state.loading;
  view.cancel.disabled = busy;
  view.closeButton.disabled = busy;
  view.clear.disabled = busy || state.loading;
  view.preferredInput.disabled = busy || state.loading;
  view.status.textContent = message;
  if (busy) {
    view.status.classList.remove('form-error');
    view.status.setAttribute('role', 'status');
    view.status.dataset.state = 'loading';
  } else if (message === '') {
    delete view.status.dataset.state;
  }
}

function renderProfile(view: DrawerView, state: DrawerState, profile: OwnProfile): void {
  const setValue = (key: string, value: string | null) => {
    const field = view.values.get(key);
    if (field) field.textContent = display(value);
  };
  setValue('displayName', profile.displayName);
  setValue('employeeNumber', profile.employeeNumber);
  setValue('organizationName', profile.organizationName);
  setValue('workEmail', profile.workEmail);
  state.version = profile.version;
}

function showReadError(view: DrawerView, error: unknown): void {
  view.loading.hidden = true;
  view.preferredInput.disabled = true;
  view.clear.disabled = true;
  view.save.disabled = true;
  view.status.classList.add('form-error');
  view.status.dataset.state = 'error';
  view.status.setAttribute('role', 'alert');
  view.status.textContent = failureMessage(error, '读取个人资料失败，请重新读取或关闭后重试');
  view.retryRead.hidden = false;
}

function readProfile(
  view: DrawerView,
  context: SessionContext,
  state: DrawerState,
): Promise<OwnProfile> {
  const preferenceRevision = context.owner.getPreferredNameRevision();
  return json('/api/v1/me/profile', context)
    .then(parseProfile)
    .then((profile) => {
      if (state.closed || !context.owner.isCurrent()) return profile;
      renderProfile(view, state, profile);
      if (context.owner.getPreferredNameRevision() === preferenceRevision)
        context.owner.updatePreferredName(profile.preferredName);
      view.preferredInput.value = context.owner.getPreferredName() ?? '';
      state.loading = false;
      view.loading.hidden = true;
      view.retryRead.hidden = true;
      view.save.disabled = false;
      view.clear.disabled = false;
      view.preferredInput.disabled = false;
      view.preferredInput.focus();
      return profile;
    });
}

function loadProfile(view: DrawerView, context: SessionContext, state: DrawerState): void {
  if (state.closed || state.saving) return;
  state.loading = true;
  view.loading.hidden = false;
  view.loading.textContent = '正在读取本人资料…';
  view.retryRead.hidden = true;
  view.preferredInput.disabled = true;
  view.clear.disabled = true;
  view.save.disabled = true;
  view.status.classList.remove('form-error');
  view.status.removeAttribute('role');
  view.status.setAttribute('role', 'status');
  view.status.textContent = '';
  void readProfile(view, context, state).catch((error: unknown) => {
    if (!state.closed) showReadError(view, error);
    state.loading = false;
  });
}

function showSaveError(view: DrawerView, error: unknown, fallback: string): void {
  view.status.classList.add('form-error');
  view.status.dataset.state = 'error';
  view.status.setAttribute('role', 'alert');
  view.status.textContent = failureMessage(error, fallback);
  view.preferredInput.focus();
}

async function refreshConflict(
  view: DrawerView,
  context: SessionContext,
  state: DrawerState,
  draft: string,
): Promise<void> {
  setBusy(view, state, true, '资料已被更新，正在读取最新版本…');
  try {
    const latest = await readProfile(view, context, state);
    if (state.closed || !context.owner.isCurrent()) return;
    renderProfile(view, state, latest);
    view.preferredInput.value = draft;
    state.confirming = true;
    setBusy(view, state, false);
    view.status.classList.remove('form-error');
    view.status.setAttribute('role', 'status');
    view.status.dataset.state = 'error';
    view.status.textContent =
      '个人资料已在别处更新。只读资料已刷新，称呼草稿已保留；请再次点击“确认保存”以应用草稿。';
    view.save.textContent = '确认保存';
    view.preferredInput.focus();
  } catch (error: unknown) {
    setBusy(view, state, false);
    showSaveError(view, error, '资料冲突后无法读取最新内容；草稿已保留，请稍后重试');
  }
}

function finishSave(
  view: DrawerView,
  context: SessionContext,
  state: DrawerState,
  profile: OwnProfile,
): void {
  if (state.closed || !context.owner.isCurrent()) return;
  renderProfile(view, state, profile);
  context.owner.updatePreferredName(profile.preferredName);
  view.preferredInput.value = profile.preferredName ?? '';
  setBusy(view, state, false);
  view.status.dataset.state = 'success';
  view.status.textContent = '个人称呼已保存。';
  view.save.textContent = '保存';
  state.confirming = false;
}

function handleSaveFailure(
  view: DrawerView,
  context: SessionContext,
  state: DrawerState,
  error: unknown,
): void {
  if (state.closed) return;
  setBusy(view, state, false);
  if (error instanceof RequestError && error.status === 409) {
    void refreshConflict(view, context, state, view.preferredInput.value);
    return;
  }
  showSaveError(view, error, '保存个人资料失败，请重试');
}

function updateProfile(
  view: DrawerView,
  context: SessionContext,
  state: DrawerState,
  preferredName: string | null,
  confirming: boolean,
): void {
  setBusy(view, state, true, confirming ? '正在确认保存…' : '正在保存…');
  const body = JSON.stringify({ preferredName, expectedVersion: state.version });
  void json<OwnProfile>('/api/v1/me/profile', context, {
    method: 'PATCH',
    headers: { 'idempotency-key': requestId() },
    body,
  })
    .then(parseProfile)
    .then((profile) => {
      finishSave(view, context, state, profile);
    })
    .catch((error: unknown) => {
      handleSaveFailure(view, context, state, error);
    });
}

function submitProfile(
  event: Event,
  view: DrawerView,
  context: SessionContext,
  state: DrawerState,
): void {
  event.preventDefault();
  if (state.saving || state.loading || state.closed) return;
  view.fieldError.hidden = true;
  view.fieldError.textContent = '';
  view.preferredInput.removeAttribute('aria-invalid');
  view.status.classList.remove('form-error');
  view.status.removeAttribute('role');
  view.status.setAttribute('role', 'status');
  view.status.textContent = '';
  delete view.status.dataset.state;
  const normalized = view.preferredInput.value.trim().normalize('NFC');
  if (codePoints(normalized) > 40) {
    view.preferredInput.setAttribute('aria-invalid', 'true');
    view.fieldError.hidden = false;
    view.fieldError.dataset.state = 'error';
    view.fieldError.textContent = '个人称呼最多 40 个 Unicode 字符';
    view.preferredInput.focus();
    return;
  }
  const confirming = state.confirming;
  state.confirming = false;
  updateProfile(view, context, state, normalized || null, confirming);
}

function wireDrawer(
  view: DrawerView,
  context: SessionContext,
  returnFocus: HTMLElement,
  state: DrawerState,
): void {
  const unregisterDispose = context.owner.onDispose(() => {
    state.closed = true;
    view.root.remove();
  });
  const close = () => {
    if (state.saving || state.closed) return;
    state.closed = true;
    view.root.remove();
    unregisterDispose();
    returnFocus.focus();
  };
  view.cancel.addEventListener('click', close);
  view.closeButton.addEventListener('click', close);
  view.root.querySelector<HTMLElement>('.drawer-overlay')?.addEventListener('click', close);
  view.drawer.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(
      view.drawer.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)'),
    ).filter((node) => !node.hidden && node.getAttribute('aria-hidden') !== 'true');
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  view.retryRead.addEventListener('click', () => {
    loadProfile(view, context, state);
  });
  view.form.addEventListener('submit', (event) => {
    submitProfile(event, view, context, state);
  });
  loadProfile(view, context, state);
}

export function createMyProfileDrawer(
  context: SessionContext,
  returnFocus: HTMLElement,
  extra?: HTMLElement,
): HTMLElement {
  const view = createDrawerView();
  const state: DrawerState = {
    version: 0,
    loading: true,
    saving: false,
    confirming: false,
    closed: false,
  };
  wireDrawer(view, context, returnFocus, state);
  if (extra) view.form.parentElement?.append(extra);
  return view.root;
}
