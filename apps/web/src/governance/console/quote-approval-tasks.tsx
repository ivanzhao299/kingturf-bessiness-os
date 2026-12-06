import { signal } from '@preact/signals';
import type { ComponentType } from 'preact';
import { failureMessage } from '../../shared/api-error-message';
import { recordOf, textOf, type ConsolePorts } from './ports';

const PATH = '/api/v1/quote-approval-tasks';
const PAGE_SIZE = '20';

export function QuoteApprovalTasksAppendix(ports: ConsolePorts): ComponentType {
  const initial = ports.initialView(PATH);
  const rows = signal<readonly Readonly<Record<string, unknown>>[]>(initial.items.map(recordOf));
  const cursor = signal<string | null>(initial.nextCursor);
  const total = signal(initial.total ?? initial.items.length);
  const query = signal('');
  const error = signal(ports.viewError(PATH) ?? '');
  const loading = signal(false);
  let generation = 0;

  async function read(more = false): Promise<void> {
    if (!ports.permissions.has('quote:approve') || loading.value) return;
    const request = ++generation;
    loading.value = true;
    error.value = '';
    try {
      const page = await ports.fetchPage(PATH, {
        view: 'summary',
        limit: PAGE_SIZE,
        ...(query.value.trim() ? { q: query.value.trim() } : {}),
        ...(more && cursor.value ? { cursor: cursor.value } : {}),
      });
      if (request !== generation) return;
      rows.value = [...(more ? rows.value : []), ...page.items.map(recordOf)];
      cursor.value = page.nextCursor;
      total.value = page.total ?? rows.value.length;
    } catch (reason) {
      if (request === generation)
        error.value = failureMessage(reason, '报价审批任务读取失败，请重试。');
    } finally {
      if (request === generation) loading.value = false;
    }
  }

  const View = () => {
    if (!ports.permissions.has('quote:approve')) return null;
    const canReadDetails = ports.permissions.has('quote:read');
    return (
      <section
        class="quote-approval-queue"
        aria-label="报价审批待办"
        data-testid="kt-my-work-quotes"
      >
        <header>
          <div>
            <h2>报价审批</h2>
            <p>报价审批由报价业务域处理；通知状态不代表审批结果。</p>
          </div>
          <span aria-live="polite">{String(total.value)} 条</span>
        </header>
        {!canReadDetails ? (
          <p class="governance-quote-tasks-note" role="note">
            你可以查看获授权的审批任务摘要，但当前账号没有报价详情读取权限，无法打开报价详情。请联系管理员核对
            quote:read 与数据范围。
          </p>
        ) : null}
        <form
          class="console-filters"
          onSubmit={(event) => {
            event.preventDefault();
            cursor.value = null;
            rows.value = [];
            void read(false);
          }}
        >
          <label>
            搜索报价审批
            <input
              type="search"
              value={query.value}
              maxLength={200}
              onInput={(event) => {
                query.value = event.currentTarget.value;
              }}
            />
          </label>
          <button class="secondary compact" type="submit" disabled={loading.value}>
            查询
          </button>
          <button
            class="secondary compact"
            type="button"
            disabled={loading.value}
            onClick={() => void read(false)}
          >
            刷新
          </button>
        </form>
        {error.value ? (
          <p role="alert">
            {error.value}{' '}
            <button
              class="secondary compact"
              type="button"
              disabled={loading.value}
              onClick={() => void read(false)}
            >
              重试
            </button>
          </p>
        ) : null}
        {rows.value.length === 0 && !error.value ? (
          <p role="status">
            {loading.value ? '正在读取报价审批任务…' : '当前没有待我处理的报价审批。'}
          </p>
        ) : (
          <ul>
            {rows.value.map((row) => {
              const revisionId = textOf(row.id);
              const number = textOf(row.quoteNumber, '报价任务');
              const revision =
                typeof row.revision === 'number' ? String(row.revision) : textOf(row.revision, '—');
              const status = textOf(row.status, '状态暂不可见');
              return (
                <li key={revisionId} data-testid="kt-my-work-quote-task">
                  <span>
                    {number} · 第 {revision} 版 · {status}
                  </span>
                  {canReadDetails && revisionId ? (
                    <a
                      class="secondary compact"
                      href={`#/quotes?approval=${encodeURIComponent(revisionId)}`}
                      data-testid="kt-my-work-open-quote"
                    >
                      打开对应报价
                    </a>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {cursor.value ? (
          <button
            class="secondary compact"
            type="button"
            data-testid="kt-my-work-quotes-more"
            disabled={loading.value}
            onClick={() => void read(true)}
          >
            加载更多报价审批
          </button>
        ) : null}
      </section>
    );
  };

  if (!ports.loaded(PATH)) void read(false);
  return View;
}
