import { useRef, useState } from 'preact/hooks';
import { json } from '../http';
import type { SessionContext } from '../session';
import { displayCny, kinds, type Kind } from './fields';

export const ledgerApi = '/api/v1/business-data';
export const describeError = (error: unknown) =>
  error instanceof Error ? error.message : '基础台账请求失败';

type Preview = {
  counts: Record<Kind, number>;
  salesTotal: string | null;
  missingCustomer: number;
  missingSalesAmount: number;
};
export type SaveResult = { inserted: number; replayed: number };
type Batch = { body: string; preview: Preview; filename: string };

export function ImportPanel({
  context,
  onSaved,
}: {
  context: SessionContext;
  onSaved: (result: SaveResult) => void;
}) {
  const [batch, setBatch] = useState<Batch | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const input = useRef<HTMLInputElement>(null);

  async function inspect(file: File) {
    setBusy(true);
    setBatch(null);
    setProblem('');
    try {
      if (file.size > 4_000_000) throw new Error('请选择 4 MB 以内的台账导入包');
      const body = await file.text();
      const preview = await json<Preview>(ledgerApi + '/batches/preview', context, {
        method: 'POST',
        body,
      });
      setBatch({ body, preview, filename: file.name });
    } catch (error) {
      setProblem(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  async function save(current: Batch) {
    setBusy(true);
    setProblem('');
    try {
      const result = await json<SaveResult>(ledgerApi + '/batches', context, {
        method: 'POST',
        body: current.body,
      });
      setBatch(null);
      if (input.current) input.current.value = '';
      onSaved(result);
    } catch (error) {
      setProblem(describeError(error));
    } finally {
      setBusy(false);
    }
  }

  function selectFile(event: Event) {
    const input = event.currentTarget;
    if (!(input instanceof HTMLInputElement)) return;
    const file = input.files?.[0];
    if (file) void inspect(file);
  }

  return (
    <details class="panel bd-import">
      <summary style={{ alignContent: 'center', cursor: 'pointer' }}>导入历史资料</summary>
      <label>
        选择台账导入包
        <input
          ref={input}
          aria-label="选择台账导入包"
          type="file"
          accept=".json,application/json"
          disabled={busy}
          onChange={selectFile}
        />
      </label>
      {busy && <p role="status">正在处理导入包…</p>}
      {problem && <p role="alert">{problem}</p>}
      {batch && <PreviewCard batch={batch} busy={busy} onConfirm={() => void save(batch)} />}
    </details>
  );
}

function PreviewCard({
  batch,
  busy,
  onConfirm,
}: {
  batch: Batch;
  busy: boolean;
  onConfirm: () => void;
}) {
  const { counts, salesTotal, missingCustomer, missingSalesAmount } = batch.preview;
  const metrics = (Object.keys(kinds) as Kind[]).map((kind) => (
    <div key={kind}>
      <dt>{kinds[kind]}</dt>
      <dd>{counts[kind]} 条</dd>
    </div>
  ));
  return (
    <section class="bd-preview" aria-label="导入预览">
      <h3>导入预览</h3>
      <p>{batch.filename}</p>
      <dl>{metrics}</dl>
      <p>销售金额组小计（人民币）：{displayCny(salesTotal)}</p>
      <p>
        销售缺客户 {missingCustomer} 行，缺金额组 {missingSalesAmount}{' '}
        行。回款、期初余额和应收仍待确认。
      </p>
      <button type="button" class="primary" disabled={busy} onClick={onConfirm}>
        确认导入暂存台账
      </button>
    </section>
  );
}
