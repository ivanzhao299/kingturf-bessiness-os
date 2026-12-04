import { render } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { FormSection, StatusBadge } from '@kingturf/ui';
import { json } from '../http';
import type { SessionContext } from '../session';
import { appRouteFromHash } from '../shared/navigation';
import { describeError, ImportPanel, ledgerApi, type SaveResult } from './import-panel';
import {
  commonFields,
  display,
  displayCny,
  fields,
  isFinance,
  kinds,
  toRecord,
  type Kind,
  type LedgerRow,
} from './fields';
import './workspace.css';

type Page = { items: LedgerRow[]; nextCursor: string | null };
type Editor = { row?: LedgerRow; rowKey: string };

type EditRow = (trigger: HTMLButtonElement, row: LedgerRow) => void;

const titleFields = ['name', 'document', 'groupKey', 'customer'] as const;

function RecordCard({
  kind,
  row,
  edit,
  editing,
}: {
  kind: Kind;
  row: LedgerRow;
  edit: EditRow | undefined;
  editing: boolean;
}) {
  const titleField = titleFields.find((field) => {
    const value = row.payload[field];
    return typeof value === 'string' && value.trim() !== '';
  });
  const title = titleField ? display(row.payload[titleField]) : '单据号待确认';
  const details = [...fields[kind], ...commonFields]
    .filter((field) => field.name !== titleField)
    .map((field) => {
      const value = row.payload[field.name];
      const formatted =
        field.name === 'amount' || field.name === 'taxInclusivePrice'
          ? displayCny(value)
          : display(value);
      return (
        <div key={field.name}>
          <dt>{field.label}</dt>
          <dd>{formatted}</dd>
        </div>
      );
    });
  const editButton = (
    <button
      class="secondary"
      type="button"
      aria-describedby={`ledger-record-${row.id}`}
      disabled={editing}
      onClick={(event) => edit?.(event.currentTarget, row)}
    >
      编辑
    </button>
  );
  const dispatchLink = (
    <div>
      <dt>销售关联</dt>
      <dd>{row.payload.matchedSaleId ? '已关联销售流水' : '未关联销售流水'}</dd>
    </div>
  );
  return (
    <li class="panel">
      <div class="bd-row-title">
        <h2
          id={`ledger-record-${row.id}`}
          style={{ flex: '1 1 12rem', fontSize: '1.25rem', lineHeight: 1.3 }}
        >
          {title}
        </h2>
        {isFinance(kind) && <StatusBadge tone="warning">待确认</StatusBadge>}
        {edit && editButton}
      </div>
      <dl>
        {details}
        {kind === 'dispatch' && dispatchLink}
      </dl>
      <small>
        来源 {row.source_sheet} · {row.source_row_key} · 版本 {row.version}
      </small>
    </li>
  );
}

function LedgerEditor({
  kind,
  editor,
  problem,
  saving,
  save,
  close,
}: {
  kind: Kind;
  editor: Editor;
  problem: string;
  saving: boolean;
  save: (values: Readonly<Record<string, string>>, editor: Editor) => Promise<void>;
  close: () => void;
}) {
  const form = useRef<HTMLDivElement>(null);
  const title = `${editor.row ? '编辑' : '新增'}${kinds[kind]}`;
  useEffect(() => {
    form.current?.focus();
  }, []);
  const formFields = [...fields[kind], ...commonFields].map((field) => {
    const value = editor.row?.payload[field.name];
    const initial = Array.isArray(value) ? value.map(String).join('\n') : value;
    return { ...field, value: typeof initial === 'string' ? initial : '' };
  });
  return (
    <div
      class="bd-editor panel"
      ref={form}
      tabIndex={-1}
      role="region"
      aria-label={title}
      style={{ marginBlockEnd: 12 }}
    >
      <FormSection
        title={title}
        fields={formFields}
        error={problem}
        submitLabel="保存至暂存台账"
        onSubmit={(values) => save(values, editor)}
      />
      <button
        class="secondary"
        type="button"
        disabled={saving}
        onClick={close}
        style={{ marginBlockStart: 12 }}
      >
        关闭表单
      </button>
    </div>
  );
}

function useLedgerPage(context: SessionContext, kind: Kind) {
  const [active, setActive] = useState(
    appRouteFromHash(globalThis.location.hash) === 'business-data',
  );
  const [page, setPage] = useState<Page | null>(null);
  const [cursors, setCursors] = useState<string[]>([]);
  const [reload, setReload] = useState(0);
  const [problem, setProblem] = useState('');
  useEffect(() => {
    const onRoute = () => {
      setActive(appRouteFromHash(globalThis.location.hash) === 'business-data');
    };
    globalThis.addEventListener('hashchange', onRoute);
    return () => {
      globalThis.removeEventListener('hashchange', onRoute);
    };
  }, []);
  useEffect(() => {
    if (!active) return;
    const abort = new AbortController();
    const params = new URLSearchParams({ kind });
    const cursor = cursors.at(-1);
    if (cursor) params.set('cursor', cursor);
    void json<Page>(ledgerApi + '/records?' + params.toString(), context, { signal: abort.signal })
      .then((result) => {
        if (!abort.signal.aborted) setPage(result);
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) setProblem(describeError(error));
      });
    return () => {
      abort.abort();
    };
  }, [active, context, kind, cursors, reload]);

  function refresh() {
    setPage(null);
    setProblem('');
    setReload((value) => value + 1);
  }

  return { page, cursors, setCursors, problem, refresh };
}

function Workspace({ context }: { context: SessionContext }) {
  const [kind, setKind] = useState<Kind>('supplier');
  const { page, cursors, setCursors, problem, refresh } = useLedgerPage(context, kind);
  const [feedback, setFeedback] = useState('');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const editorTrigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const trigger = editorTrigger.current;
    if (editor || !trigger) return;
    editorTrigger.current = null;
    (trigger.isConnected ? trigger : addButton.current)?.focus();
  }, [editor]);
  const permissions = context.session.permissions;
  const canMaintain = permissions.includes(
    isFinance(kind) ? 'business-data:finance-draft' : 'business-data:maintain',
  );
  function saved(result: SaveResult) {
    setFeedback(
      `暂存完成，新增 ${String(result.inserted)} 条，已有 ${String(result.replayed)} 条。`,
    );
    setCursors([]);
    refresh();
  }

  async function save(values: Readonly<Record<string, string>>, current: Editor) {
    const row = current.row;
    const source = row
      ? { fileHash: row.file_hash, sheet: row.source_sheet, rowKey: row.source_row_key }
      : { fileHash: '0'.repeat(64), sheet: '手工登记', rowKey: current.rowKey };
    const record = toRecord(kind, values, source, row);
    setSaving(true);
    setSaveError('');
    try {
      if (row) {
        await json(ledgerApi + '/records/' + row.id, context, {
          method: 'PUT',
          body: JSON.stringify({ expectedVersion: row.version, record }),
        });
        setFeedback('已保存修订。');
        refresh();
      } else {
        const body = JSON.stringify({ records: [record] });
        const result = await json<SaveResult>(ledgerApi + '/batches', context, {
          method: 'POST',
          body,
        });
        saved(result);
      }
      setEditor(null);
    } catch (error) {
      setSaveError(describeError(error));
    } finally {
      setSaving(false);
    }
  }

  function changeKind(event: Event) {
    const target = event.currentTarget;
    if (!(target instanceof HTMLSelectElement)) return;
    setKind(target.value as Kind);
    setCursors([]);
    editorTrigger.current = null;
    setEditor(null);
    setFeedback('');
    refresh();
  }
  function openEditor(trigger: HTMLButtonElement, row?: LedgerRow) {
    editorTrigger.current = trigger;
    setSaveError('');
    const rowKey = row?.id ?? globalThis.crypto.randomUUID();
    setEditor(row ? { row, rowKey } : { rowKey });
  }
  function closeEditor() {
    setEditor(null);
  }
  function previous() {
    setCursors(cursors.slice(0, -1));
    refresh();
  }
  function next() {
    if (!page?.nextCursor) return;
    setCursors([...cursors, page.nextCursor]);
    refresh();
  }
  const options = (Object.keys(kinds) as Kind[]).map((value) => (
    <option key={value} value={value}>
      {kinds[value]}
    </option>
  ));
  const edit = canMaintain ? openEditor : undefined;
  const rows = page?.items.map((row) => (
    <RecordCard key={row.id} kind={kind} row={row} edit={edit} editing={editor !== null} />
  ));

  const typeSelect = (
    <select value={kind} disabled={saving} onChange={changeKind} style={{ fontSize: '1rem' }}>
      {options}
    </select>
  );
  const add = (
    <button
      class="primary"
      type="button"
      ref={addButton}
      disabled={editor !== null}
      onClick={(event) => {
        openEditor(event.currentTarget);
      }}
    >
      新增{kinds[kind]}
    </button>
  );
  const retry = (
    <button type="button" onClick={refresh}>
      重试
    </button>
  );
  const previousPage = (
    <button type="button" disabled={!cursors.length || saving} onClick={previous}>
      上一页
    </button>
  );
  const nextPage = (
    <button type="button" disabled={!page?.nextCursor || saving} onClick={next}>
      下一页
    </button>
  );

  return (
    <div class="bd-workspace">
      <div class="bd-toolbar" style={{ marginBlockEnd: 12 }}>
        <label>台账类型 {typeSelect}</label>
        {canMaintain && add}
      </div>
      {editor && (
        <LedgerEditor
          key={editor.rowKey}
          kind={kind}
          editor={editor}
          problem={saveError}
          saving={saving}
          save={save}
          close={closeEditor}
        />
      )}
      {permissions.includes('business-data:maintain') && (
        <ImportPanel context={context} onSaved={saved} />
      )}
      {kind === 'sale' && (
        <p class="muted">销售表是主来源。合并金额在「销售金额组」按组登记，空白字段保留待确认。</p>
      )}
      {kind === 'dispatch' && (
        <p class="muted">发货记录用于与销售流水核对。原表付款备注仅供查阅。</p>
      )}
      {isFinance(kind) && <p class="muted">资料缺失时状态为待确认。登记草稿后仍需核对凭证。</p>}
      {feedback && <p role="status">{feedback}</p>}
      {problem && (
        <div role="alert">
          {problem} {retry}
        </div>
      )}
      {!page && !problem && <p role="status">正在加载台账…</p>}
      {page?.items.length === 0 && (
        <p class="muted">{isFinance(kind) ? '尚无可核对的记录，资料待确认。' : '暂无记录。'}</p>
      )}
      {page && (
        <ul
          class="bd-records"
          role="list"
          aria-label={kinds[kind]}
          style={{ display: 'grid', gap: 12 }}
        >
          {rows}
        </ul>
      )}
      {page && (cursors.length > 0 || page.nextCursor) && (
        <div class="bd-pagination">
          {previousPage}
          <span>第 {cursors.length + 1} 页</span>
          {nextPage}
        </div>
      )}
    </div>
  );
}

export function mountBusinessData(workspace: HTMLElement, context: SessionContext) {
  const node = document.createElement('section');
  node.dataset.routeView = 'business-data';
  node.className = 'business-data-view';
  workspace.append(node);
  render(<Workspace context={context} />, node);
  context.owner.onDispose(() => {
    render(null, node);
  });
}
