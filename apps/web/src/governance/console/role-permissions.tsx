import type { RefObject } from 'preact';
import { DetailDrawer } from '@kingturf/ui';
import { useEffect, useRef, useState } from 'preact/hooks';
import { RequestError } from '../../http-core';
import { failureMessage } from '../../shared/api-error-message';
import { recordOf, type ConsolePorts } from './ports';
import {
  compareBatch,
  fieldsText,
  loadRoleDirectory,
  scopeText,
  type Grant,
  type Capability,
  type RoleDirectoryData,
} from './role-grant-model';
import { RoleGrantPicker } from './role-grant-picker';
import { RoleGrantEdit } from './role-grant-edit';

type Action = { kind: 'add' } | { kind: 'edit' | 'revoke'; original: Grant };
type Props = { ports: ConsolePorts; roleId: string; roleName: string; onClose: () => void };
async function saveRoleAction(
  ports: ConsolePorts,
  roleId: string,
  roleName: string,
  action: Action,
  review: Grant[],
) {
  if (action.kind === 'add') {
    const receipt = recordOf(
      await (ports.command ?? ports.submit)(
        '/api/v1/grants/batch',
        { roleId, items: review },
        'POST',
      ),
    );
    const trace =
      typeof receipt.correlationId === 'string' ? ' · 审计关联号 ' + receipt.correlationId : '';
    return '已为' + roleName + '新增 ' + String(review.length) + ' 项能力' + trace;
  } else if (action.kind === 'edit') {
    await ports.submit(
      '/api/v1/grants/edit',
      {
        roleId,
        item: review[0],
        expected: { scopes: action.original.scopes, fields: action.original.fields },
      },
      'POST',
    );
    return '授权设置已更新';
  } else {
    await ports.submit(
      '/api/v1/grants',
      {
        roleId,
        permissionId: action.original.permissionId,
        expected: { scopes: action.original.scopes, fields: action.original.fields },
      },
      'DELETE',
    );
    return '已撤销角色能力';
  }
}

export function RolePermissions({ ports, roleId, roleName, onClose }: Props) {
  const [data, setData] = useState<RoleDirectoryData | null>(null);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [writeError, setWriteError] = useState('');
  const [action, setAction] = useState<Action | null>(null);
  const [review, setReview] = useState<Grant[] | null>(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const generation = useRef(0);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const pendingReadback = useRef<Grant[] | null>(null);
  const canRead = ports.loaded('/api/v1/grants');
  const canList = ports.loaded('/api/v1/permissions');
  const manage =
    ports.permissions.has('role:manage') || ports.permissions.has('authorization:manage');
  const refresh = async () => {
    const ticket = ++generation.current;
    setReady(false);
    setLoadError('');
    if (!canRead) return;
    try {
      const latest = await loadRoleDirectory(ports, roleId);
      if (ticket !== generation.current) return;
      if (pendingReadback.current) {
        setWriteError(compareBatch(pendingReadback.current, latest.grants));
        pendingReadback.current = null;
      }
      setData(latest);
      setReady(true);
    } catch (reason) {
      if (ticket === generation.current) setLoadError(failureMessage(reason, '授权读取失败'));
    }
  };
  useEffect(() => {
    void refresh();
    return () => {
      generation.current++;
    };
  }, [ports, roleId]);
  useEffect(() => {
    if (review) reviewHeading.current?.focus();
    else if (ready && !busy) {
      const selector = action ? 'form h3' : '[data-result], [data-open-grants]';
      root.current?.querySelector<HTMLElement>(selector)?.focus();
    }
  }, [review, action, ready, busy]);
  const names = new Map(data?.capabilities.map((c) => [c.id, c]));
  const name = (id: string) => names.get(id)?.name ?? '能力目录不可见';
  const finish = () => {
    setAction(null);
    setReview(null);
  };
  const close = () => {
    if (submitting.current) return;
    if (action && !globalThis.confirm('放弃本次未提交的授权操作？')) return;
    onClose();
  };
  const start = (next: Action) => {
    setAction(next);
    setNotice('');
    setWriteError('');
    setReview(next.kind === 'revoke' ? [next.original] : null);
  };
  const save = async () => {
    if (!ready || !action || !review || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setWriteError('');
    try {
      setNotice(await saveRoleAction(ports, roleId, roleName, action, review));
      finish();
    } catch (reason) {
      setReview(null);
      if (action.kind !== 'add') setAction(null);
      const known = reason instanceof RequestError && reason.status < 500;
      if (!known && action.kind === 'add') pendingReadback.current = review;
      setWriteError(
        known
          ? failureMessage(reason, '操作失败')
          : '提交结果待核对，请检查重新读取的授权明细后再操作。',
      );
    } finally {
      await refresh();
      submitting.current = false;
      setBusy(false);
    }
  };
  const summaryTitle =
    action?.kind === 'revoke' ? '核对撤销' : action?.kind === 'edit' ? '核对修改' : '核对新增能力';
  return (
    <DetailDrawer size="wide" title={'角色权限 · ' + roleName} onClose={close}>
      <div class="role-permissions" ref={root}>
        {notice && (
          <p role="status" data-result tabIndex={-1}>
            {notice}
          </p>
        )}
        {writeError && (
          <p role="alert" data-result tabIndex={-1}>
            {writeError}
          </p>
        )}
        {!canRead && <p>当前岗位无法查看角色授权，请联系具有角色读取权限的管理员。</p>}
        {canRead && !canList && <p>缺少能力目录读取权限，无法核对能力名称，授权操作暂不可用。</p>}
        {canRead && !ready && !loadError && <p role="status">正在读取授权…</p>}
        {loadError && (
          <p role="alert">
            {loadError}{' '}
            <button type="button" onClick={() => void refresh()}>
              重新读取
            </button>
          </p>
        )}
        {manage && canList && canRead && !action && (
          <button
            type="button"
            data-open-grants
            disabled={!ready || busy}
            onClick={() => {
              start({ kind: 'add' });
            }}
          >
            授予角色能力
          </button>
        )}
        {action?.kind === 'add' && data && (
          <div hidden={review !== null}>
            <RoleGrantPicker data={data} disabled={!ready || busy} onReview={setReview} />
          </div>
        )}
        {action?.kind === 'edit' && (
          <div hidden={review !== null}>
            <RoleGrantEdit
              original={action.original}
              name={name(action.original.permissionId)}
              onReview={(row) => {
                setReview([row]);
              }}
            />
          </div>
        )}
        {review && action && (
          <GrantReview
            items={review}
            action={action}
            names={names}
            title={summaryTitle + ' · ' + roleName}
            heading={reviewHeading}
            disabled={!ready || busy}
            busy={busy}
            save={save}
          />
        )}
        {action && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (review && action.kind !== 'revoke') {
                setReview(null);
                return;
              }
              if (action.kind === 'revoke' || globalThis.confirm('放弃本次未提交的授权操作？'))
                finish();
            }}
          >
            {review && action.kind !== 'revoke' ? '返回修改' : '取消操作'}
          </button>
        )}
        {data && (
          <ExistingGrants
            grants={data.grants}
            names={names}
            ready={ready && !busy}
            canManage={manage && !action}
            start={start}
          />
        )}
      </div>
    </DetailDrawer>
  );
}

function ExistingGrants({
  grants,
  names,
  ready,
  canManage,
  start,
}: {
  grants: Grant[];
  names: Map<string, RoleDirectoryData['capabilities'][number]>;
  ready: boolean;
  canManage: boolean;
  start: (next: Action) => void;
}) {
  return (
    <section aria-label="已有授权">
      <h3>已有授权</h3>
      {ready && !grants.length && <p>此角色暂无授权</p>}
      {grants.map((g) => {
        const capability = names.get(g.permissionId);
        return (
          <article class="role-grant-row" key={g.permissionId}>
            <strong>{capability?.name ?? '能力目录不可见'}</strong>{' '}
            <code>{names.get(g.permissionId)?.code ?? g.permissionId}</code>
            <br />
            <small>{names.get(g.permissionId)?.description}</small>
            <p>
              {scopeText(g.scopes)} · 字段限制：{fieldsText(g.fields)}
            </p>
            {canManage && capability && (
              <div class="action-bar">
                <button
                  type="button"
                  disabled={!ready}
                  aria-label={'编辑范围/字段 · ' + capability.name + ' ' + capability.code}
                  onClick={() => {
                    start({ kind: 'edit', original: g });
                  }}
                >
                  编辑范围/字段
                </button>
                <button
                  type="button"
                  disabled={!ready}
                  aria-label={'撤销角色能力 · ' + capability.name + ' ' + capability.code}
                  onClick={() => {
                    start({ kind: 'revoke', original: g });
                  }}
                >
                  撤销角色能力
                </button>
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}

function GrantReview({
  items,
  action,
  names,
  title,
  heading,
  disabled,
  busy,
  save,
}: {
  items: Grant[];
  action: Action;
  names: Map<string, Capability>;
  title: string;
  heading: RefObject<HTMLHeadingElement | null>;
  disabled: boolean;
  busy: boolean;
  save: () => Promise<void>;
}) {
  return (
    <section class="role-grant-review">
      <h3 ref={heading} tabIndex={-1}>
        {title}
      </h3>
      <ul>
        {items.map((g) => (
          <li key={g.permissionId}>
            <strong>{names.get(g.permissionId)?.name ?? '能力目录不可见'}</strong>{' '}
            <code>{names.get(g.permissionId)?.code ?? g.permissionId}</code>
            <br />
            <small>{names.get(g.permissionId)?.description}</small>
            <br />
            数据范围：{scopeText(g.scopes)} · 字段限制：{fieldsText(g.fields)}
          </li>
        ))}
      </ul>
      <button type="button" class="primary" disabled={disabled} onClick={() => void save()}>
        {busy
          ? '正在保存…'
          : '确认' +
            (action.kind === 'revoke'
              ? '撤销'
              : action.kind === 'edit'
                ? '修改'
                : '授予 ' + String(items.length) + ' 项能力')}
      </button>
    </section>
  );
}
