import { useEffect, useState } from 'preact/hooks';
import { DetailDrawer, FormSection } from '@kingturf/ui';
import type { FollowUpCommand, FollowUpPorts, FollowUpRow } from '../../crm/types';
import { failureMessage } from '../../shared/api-error-message';

const buckets = [
  ['OVERDUE', '逾期'],
  ['TODAY', '今日'],
  ['UPCOMING', '后续'],
] as const;

type EditorProps = Readonly<{
  subjectId: string;
  hasOwner: boolean;
  ports: FollowUpPorts;
  onChanged: () => void;
}>;

export function FollowUpEditor({ subjectId, hasOwner, ports, onChanged }: EditorProps) {
  const [item, setItem] = useState<FollowUpRow | null>();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const { get, write } = ports;

  useEffect(() => {
    let current = true;
    void get(subjectId).then(
      (loaded) => {
        if (current) setItem(loaded);
      },
      (cause: unknown) => {
        if (current) setError(failureMessage(cause, '跟进待办加载失败'));
      },
    );
    return () => {
      current = false;
    };
  }, [get, subjectId, revision]);

  const submit = async (command: FollowUpCommand) => {
    if (!write || busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await write(subjectId, command);
      setEditing(false);
      setItem(undefined);
      setRevision((value) => value + 1);
      onChanged();
      setMessage(command.action === 'complete' ? '已完成并记录活动' : '已保存跟进待办');
    } catch (cause: unknown) {
      setError(failureMessage(cause, '跟进待办保存失败'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="下一步行动" data-testid="kt-follow-up-editor">
      <h3>下一步行动</h3>
      {error && !editing ? <p role="alert">{error}</p> : null}
      {message ? <p role="status">{message}</p> : null}
      {item === null && !editing ? <p>暂无待办</p> : null}
      {item && !editing ? (
        <p>
          {item.summary} · <time dateTime={item.dueOn}>{item.dueOn}</time> ·{' '}
          {buckets.find(([key]) => key === item.dueBucket)?.[1]}
          {' · '}
          {item.ownerId === null ? '待认领' : (ports.ownerLabel?.(item.ownerId) ?? '当前负责人')}
        </p>
      ) : null}
      {write && !hasOwner ? <p>分配负责人后可处理待办。</p> : null}
      {write && hasOwner && item !== undefined && !editing ? (
        <div class="console-actions">
          <button
            type="button"
            class="secondary"
            onClick={() => {
              setEditing(true);
            }}
          >
            {item ? '调整待办' : '设置待办'}
          </button>
          {item ? (
            <button
              type="button"
              class="secondary"
              disabled={busy}
              onClick={() => {
                void submit({ action: 'complete', id: item.id, expectedVersion: item.version });
              }}
            >
              完成待办
            </button>
          ) : null}
        </div>
      ) : null}
      {editing ? (
        <>
          <FormSection
            title={item ? '调整待办' : '设置待办'}
            fields={[
              {
                name: 'summary',
                label: '行动内容',
                type: 'textarea',
                required: true,
                maxLength: 500,
                value: item?.summary ?? '',
              },
              {
                name: 'dueOn',
                label: '截止日期',
                type: 'date',
                required: true,
                value: item?.dueOn ?? '',
              },
            ]}
            submitLabel="保存待办"
            error={error}
            onSubmit={(values) =>
              submit({
                action: 'schedule',
                id: item?.id ?? null,
                summary: values.summary ?? '',
                dueOn: values.dueOn ?? '',
                expectedVersion: item?.version ?? 0,
              })
            }
          />
          <button
            type="button"
            class="secondary"
            onClick={() => {
              setEditing(false);
              setError('');
            }}
          >
            取消
          </button>
        </>
      ) : null}
    </section>
  );
}

export function FollowUpQueue({
  ports,
  revision,
}: Readonly<{ ports: FollowUpPorts; revision: number }>) {
  const [all, setAll] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<FollowUpRow>();
  const [result, setResult] = useState<Awaited<ReturnType<FollowUpPorts['list']>>>();
  const [reload, setReload] = useState(0);
  const [bucket, setBucket] = useState<FollowUpRow['dueBucket']>('TODAY');
  const { list } = ports;

  useEffect(() => {
    let current = true;
    setResult(undefined);
    setError('');
    void list(all).then(
      (loaded) => {
        if (current) setResult(loaded);
      },
      (cause: unknown) => {
        if (current) setError(failureMessage(cause, '跟进待办加载失败'));
      },
    );
    return () => {
      current = false;
    };
  }, [list, all, revision, reload]);

  return (
    <section aria-label="跟进待办" data-testid="kt-follow-up-queue">
      <h3>跟进待办</h3>
      <div class="console-actions">
        {ports.canSeeAll ? (
          <button
            type="button"
            class="secondary"
            aria-pressed={all}
            onClick={() => {
              setAll((value) => !value);
            }}
          >
            授权范围内
          </button>
        ) : null}
        {buckets.map(([key, label]) => (
          <button
            type="button"
            class="secondary"
            key={key}
            aria-pressed={bucket === key}
            onClick={() => {
              setBucket(key);
            }}
          >
            {label} {result ? result.items.filter((row) => row.dueBucket === key).length : ''}
          </button>
        ))}
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {result ? (
        <ul>
          {result.items
            .filter((row) => row.dueBucket === bucket)
            .map((row) => (
              <li key={row.id}>
                <button
                  type="button"
                  class="text-button"
                  onClick={() => {
                    setSelected(row);
                  }}
                >
                  {row.subjectName ? `${row.subjectName} · ` : ''}
                  {row.summary}
                </button>
                {' · '}
                <time dateTime={row.dueOn}>{row.dueOn}</time>
                {all && row.ownerId ? ` · ${ports.ownerLabel?.(row.ownerId) ?? '当前负责人'}` : ''}
              </li>
            ))}
        </ul>
      ) : null}
      {result?.hasMore ? <p>每组显示最早到期的 100 条待办。</p> : null}
      {selected ? (
        <DetailDrawer
          title={selected.subjectName ?? '跟进待办'}
          onClose={() => {
            setSelected(undefined);
          }}
        >
          <FollowUpEditor
            key={selected.id}
            subjectId={selected.subjectId}
            hasOwner={selected.ownerId !== null}
            ports={ports}
            onChanged={() => {
              setReload((value) => value + 1);
            }}
          />
        </DetailDrawer>
      ) : null}
    </section>
  );
}
