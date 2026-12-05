// A1（TD-SEC-011）：首次登录与常态改密共用表单校验和凭据端点。
import { el } from './dom';
import { createPasswordChangeForm } from './password-change-form';
import type { SessionContext } from './session';

export async function mustChangeGate(root: HTMLElement, context: SessionContext): Promise<void> {
  await Promise.resolve();
  renderMustChangeScreen(root, context, () => {
    globalThis.location.reload();
  });
}

export const mustChangeRequired = (session: Readonly<{ credentialState?: string }>): boolean =>
  session.credentialState === 'MUST_CHANGE';

export function renderMustChangeScreen(
  root: HTMLElement,
  context: SessionContext,
  done: () => void,
): void {
  const shell = el('main', 'login-shell');
  const story = el('section', 'login-story');
  story.append(
    el('p', 'eyebrow', '金特夫企业经营管理系统'),
    el('p', 'muted', '管理员下发的临时密码必须更换后才能进入系统'),
  );
  const card = el('section', 'login-card');
  card.append(el('p', 'eyebrow', '账号安全'), el('h2', '', '首次登录请修改密码'));
  const form = createPasswordChangeForm({
    context,
    currentLabel: '临时密码',
    onRelogin: done,
  });
  card.append(form);
  shell.append(story, card);
  root.replaceChildren(shell);
  (form.elements[0] as HTMLElement | undefined)?.focus();
}
