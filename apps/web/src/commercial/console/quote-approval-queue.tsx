import type { QuoteRow } from './quote-ports';

export type QuoteApprovalQueueProps = Readonly<{
  canApprove: boolean;
  tasks: readonly QuoteRow[];
  total: number;
  nextCursor: string | null;
  query: string;
  error: string;
  loading: boolean;
  textValue: (value: unknown, fallback?: string) => string;
  onQuery: (query: string) => void;
  onSearch: () => void;
  onMore: () => void;
  onOpen: (task: QuoteRow) => void;
}>;

export function QuoteApprovalQueue(props: QuoteApprovalQueueProps) {
  if (!props.canApprove) return null;
  return (
    <section
      class="quote-approval-queue"
      aria-label="待我处理的报价审批"
      data-testid="kt-quote-approval-queue"
    >
      <header>
        <h2>待我处理</h2>
        <span>{String(props.total)} 条报价审批</span>
      </header>
      <form
        class="commercial-console-filters"
        onSubmit={(event) => {
          event.preventDefault();
          props.onSearch();
        }}
      >
        <label>
          搜索待审批报价
          <input
            type="search"
            maxLength={200}
            value={props.query}
            onInput={(event) => {
              props.onQuery((event.target as { value?: string }).value ?? '');
            }}
          />
        </label>
        <button class="secondary compact" type="submit" disabled={props.loading}>
          查询
        </button>
      </form>
      {props.error ? <p role="alert">{props.error}</p> : null}
      {props.tasks.length === 0 && !props.error ? (
        <p role="status">{props.loading ? '正在读取待审批报价…' : '当前没有待我处理的报价审批'}</p>
      ) : (
        <ul>
          {props.tasks.map((task) => (
            <li key={props.textValue(task.id, '')} data-testid="kt-quote-approval-task">
              <div>
                <strong>
                  {props.textValue(task.quoteNumber, '报价')} · 第{' '}
                  {props.textValue(task.revision, '1')} 版
                </strong>
                <span>
                  {props.textValue(task.customerName, '客户')} ·{' '}
                  {props.textValue(task.currency, '')} {props.textValue(task.total, '—')}
                </span>
              </div>
              <button
                class="secondary compact"
                type="button"
                data-testid="kt-quote-approval-open"
                onClick={() => {
                  props.onOpen(task);
                }}
              >
                去报价审批
              </button>
            </li>
          ))}
        </ul>
      )}
      {props.nextCursor ? (
        <button
          class="secondary compact"
          type="button"
          disabled={props.loading}
          onClick={() => {
            props.onMore();
          }}
        >
          加载更多待办
        </button>
      ) : null}
    </section>
  );
}
