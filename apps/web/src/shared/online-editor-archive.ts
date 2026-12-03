import { setOperationStatus } from '../dom';
import type { OnlineEditorContext } from './online-editor-types';

export function bindOnlineEditorArchive(
  context: Pick<
    OnlineEditorContext,
    | 'archive'
    | 'permissions'
    | 'documentData'
    | 'onlineDocumentApi'
    | 'state'
    | 'body'
    | 'toolbar'
    | 'summary'
    | 'status'
    | 'save'
    | 'versionStatus'
    | 'onSaved'
  >,
): void {
  const { archive, permissions, documentData, onlineDocumentApi, state } = context;
  archive.addEventListener('click', () => {
    if (!permissions.manage || state.documentState === 'ARCHIVED' || archive.disabled) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'form-dialog document-archive-confirm';
    dialog.setAttribute('aria-label', '归档在线文档');
    const form = document.createElement('form');
    form.className = 'entity-form';
    const heading = document.createElement('h2');
    heading.textContent = '归档在线文档';
    const description = document.createElement('p');
    description.textContent = '归档后文档将从当前工作区移入归档列表，历史版本和发送回执仍可查询。';
    const reasonLabel = document.createElement('label');
    reasonLabel.textContent = '归档原因';
    const reason = document.createElement('textarea');
    reason.required = true;
    reason.minLength = 2;
    reason.maxLength = 500;
    reason.setAttribute('aria-label', '归档原因');
    reason.dataset.testid = 'kt-document-archive-reason';
    reasonLabel.append(reason);
    const notice = document.createElement('p');
    notice.className = 'operation-status';
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-live', 'polite');
    notice.tabIndex = -1;
    const actions = document.createElement('div');
    actions.className = 'form-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'secondary';
    cancel.textContent = '取消';
    cancel.addEventListener('click', () => {
      dialog.close();
    });
    const confirm = document.createElement('button');
    confirm.type = 'submit';
    confirm.className = 'secondary danger';
    confirm.textContent = '确认归档';
    confirm.dataset.testid = 'kt-document-archive-confirm';
    actions.append(cancel, confirm);
    form.append(heading, description, reasonLabel, notice, actions);
    dialog.append(form);
    dialog.addEventListener('close', () => {
      dialog.remove();
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const archiveReason = reason.value.trim();
      if (archiveReason.length < 2 || confirm.disabled) return;
      confirm.disabled = true;
      archive.disabled = true;
      setOperationStatus(notice, 'loading', '正在归档并记录回执…');
      void onlineDocumentApi<{ id: string; state: string; currentVersion: number }>(
        `/api/v1/business-documents/${documentData.id}/archive`,
        {
          method: 'POST',
          body: JSON.stringify({ expectedVersion: state.activeVersion, reason: archiveReason }),
        },
      )
        .then((result) => {
          if (result.state !== 'ARCHIVED' || result.id !== documentData.id)
            throw new Error('归档回执与当前文档不匹配');
          state.documentState = 'ARCHIVED';
          state.editable = false;
          context.body.contentEditable = 'false';
          context.toolbar.hidden = true;
          context.summary.hidden = true;
          context.save.hidden = true;
          context.archive.hidden = true;
          context.versionStatus.textContent = `当前版本 V${String(result.currentVersion)} · 已归档`;
          setOperationStatus(context.status, 'success', '文档已归档，历史记录和发送回执仍可查询。');
          context.onSaved?.(result.currentVersion, 'ARCHIVED');
          dialog.close();
        })
        .catch((failure: unknown) => {
          confirm.disabled = false;
          archive.disabled = false;
          setOperationStatus(
            notice,
            'error',
            failure instanceof Error ? failure.message : '归档失败，请重试',
          );
          notice.focus();
        });
    });
    document.body.append(dialog);
    dialog.showModal();
    reason.focus();
  });
}
