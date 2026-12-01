import { signal } from '@preact/signals';
import { failureMessage } from '../../shared/api-error-message';
import { recordOf, textOf, type ConsolePorts } from './ports';

type Criteria = Readonly<Record<string, string>>;
export function peopleDirectory(ports: ConsolePorts, path: string, initialStatus = '') {
  const page = signal(ports.initialView(path));
  const error = signal(ports.viewError(path) ?? '');
  const busy = signal(false);
  const cursors = signal<readonly (string | undefined)[]>([undefined]);
  const criteria = signal<Criteria>(initialStatus ? { status: initialStatus } : {});
  const size = signal('25');
  const draft = signal('');
  let generation = 0;
  let requested = { filters: criteria.value, limit: size.value, history: cursors.value };
  async function read(history: readonly (string | undefined)[], filters: Criteria, limit: string) {
    requested = { filters, limit, history };
    const request = ++generation;
    busy.value = true;
    error.value = '';
    const cursor = history.at(-1);
    try {
      const result = await ports.fetchPage(path, {
        ...filters,
        limit,
        ...(cursor ? { cursor } : {}),
      });
      if (request !== generation) return;
      page.value = result;
      cursors.value = history;
      criteria.value = filters;
      size.value = limit;
    } catch (reason) {
      if (request === generation) error.value = failureMessage(reason, '目录读取失败，请重试');
    } finally {
      if (request === generation) busy.value = false;
    }
  }
  function apply(patch: Criteria, limit = requested.limit) {
    const next = Object.fromEntries(
      Object.entries({ ...requested.filters, ...patch }).filter(([, value]) => value !== ''),
    );
    return read([undefined], next, limit);
  }
  const initial = page.value;
  if (initial.nextCursor || initial.items.length > 25) {
    page.value = { items: [], nextCursor: null };
    void apply({});
  } else if (initialStatus === 'accounts') {
    page.value = {
      items: initial.items.filter((r) => typeof recordOf(r).identityId === 'string'),
      nextCursor: null,
    };
  }
  return {
    page,
    error,
    busy,
    criteria,
    draft,
    size,
    cursors,
    apply,
    retry: () => read(requested.history, requested.filters, requested.limit),
    refresh: () => read(cursors.value, criteria.value, size.value),
    next: () => {
      const token = page.value.nextCursor;
      if (token) void read([...cursors.value, token], criteria.value, size.value);
    },
    previous: () => {
      if (cursors.value.length > 1)
        void read(cursors.value.slice(0, -1), criteria.value, size.value);
    },
  };
}

export type Directory = ReturnType<typeof peopleDirectory>;
export function DirectoryToolbar({
  directory: d,
  identity = false,
  roles = [],
}: Readonly<{
  directory: Directory;
  identity?: boolean;
  roles?: readonly unknown[];
}>) {
  const scope = identity ? '账号' : '员工';
  return (
    <div class="action-bar" aria-label={scope + '目录工具栏'}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void d.apply({ q: d.draft.value.trim() });
        }}
      >
        <label>
          {scope}查询{' '}
          <input
            type="search"
            value={d.draft.value}
            placeholder={identity ? '登录名、姓名或工号' : '姓名、工号或邮箱'}
            onInput={(e) => {
              d.draft.value = e.currentTarget.value;
            }}
          />
        </label>
        <button class="secondary compact" type="submit">
          查询
        </button>
      </form>
      <button
        class="secondary compact"
        type="button"
        onClick={() => {
          d.draft.value = '';
          void d.apply({ q: '', role: '', status: identity ? 'accounts' : '', sort: '' });
        }}
      >
        清空查询
      </button>
      <label>
        {scope}状态{' '}
        <select
          aria-label={scope + '状态'}
          value={d.criteria.value.status ?? ''}
          onChange={(e) => {
            void d.apply({ status: e.currentTarget.value });
          }}
        >
          <option value="">全部</option>
          {identity && <option value="accounts">已开户</option>}
          <option value="active">{identity ? '已启用' : '在职'}</option>
          <option value="inactive">{identity ? '已停用' : '停用'}</option>
          {identity && <option value="unprovisioned">待开户</option>}
        </select>
      </label>
      {identity && roles.length > 0 && (
        <label>
          角色{' '}
          <select
            value={d.criteria.value.role ?? ''}
            onChange={(e) => {
              void d.apply({ role: e.currentTarget.value });
            }}
          >
            <option value="">全部角色</option>
            {roles.map(recordOf).map((r) => (
              <option value={textOf(r.id)}>{textOf(r.name)}</option>
            ))}
          </select>
        </label>
      )}
      <label>
        排序{' '}
        <select
          value={d.criteria.value.sort ?? ''}
          onChange={(e) => {
            void d.apply({ sort: e.currentTarget.value });
          }}
        >
          <option value="">最近创建</option>
          <option value="name">姓名顺序</option>
          <option value="number">工号顺序</option>
        </select>
      </label>
      <label>
        每页{' '}
        <select
          value={d.size.value}
          onChange={(e) => {
            void d.apply({}, e.currentTarget.value);
          }}
        >
          {['25', '50', '100'].map((size) => (
            <option value={size}>{size}</option>
          ))}
        </select>
      </label>
      <button
        class="secondary compact"
        type="button"
        disabled={d.busy.value || d.cursors.value.length === 1}
        onClick={d.previous}
      >
        上一页
      </button>
      <span role="status">
        第 {d.cursors.value.length} 页 · {d.page.value.items.length} 条
      </span>
      <button
        class="secondary compact"
        type="button"
        disabled={d.busy.value || !d.page.value.nextCursor}
        data-testid="kt-directory-next"
        onClick={d.next}
      >
        下一页
      </button>
      {d.error.value && (
        <span role="alert">
          {d.error.value}{' '}
          <button
            class="secondary compact"
            type="button"
            onClick={() => {
              void d.retry();
            }}
          >
            重试
          </button>
        </span>
      )}
    </div>
  );
}
