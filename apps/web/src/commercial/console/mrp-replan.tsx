import { useState } from 'preact/hooks';
import { dateTimeLabelOf } from '../../crm/crm-ux';
import { failureMessage } from '../../shared/api-error-message';
import type { MrpViewState } from './mrp-console-actions';
import type { MrpReplanEntry, MrpRow } from './mrp-ports';
import { idOf, records, rowText, RUN_STATE_LABELS, textOf } from './mrp-state';

type Props = Readonly<{ state: MrpViewState; run: MrpRow }>;

export function MrpReplan({ state, run }: Props) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [items, setItems] = useState<readonly MrpReplanEntry[]>([]);
  const runId = idOf(run);
  const mayReplan =
    state.mayReplan &&
    run.status === 'COMPUTED' &&
    Array.isArray(run.proposals) &&
    records(run.proposals).every((proposal) => proposal.effectiveState === 'PROPOSED');
  if (runId === '' || !state.permissions.has('mrp:read')) return null;
  const load = async (): Promise<void> => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    setLoading(true);
    setError('');
    try {
      setItems(await state.ports.loadReplans(runId));
    } catch (cause: unknown) {
      setError(failureMessage(cause, '读取重编记录失败'));
    } finally {
      setLoading(false);
    }
  };
  const runLabel = (id: string | undefined): string => {
    if (!id) return '未授权查看';
    const row = state.snapshot.runs?.find((candidate) => idOf(candidate) === id);
    if (!row) return id;
    const status = RUN_STATE_LABELS[textOf(row.status)];
    return [rowText(state.ports.recordText, row, 'runNumber', 'run_number', id), status]
      .filter(Boolean)
      .join(' · ');
  };
  const openRun = (id: string | undefined): void => {
    if (id) state.setRun(id);
  };
  return (
    <section aria-label="计划重编" data-testid="kt-mrp-replan-history">
      <div class="po-row-actions">
        {mayReplan ? (
          <button
            type="button"
            class="secondary"
            data-testid="kt-mrp-replan-run"
            disabled={state.loading || state.refreshing}
            onClick={() => {
              state.openForm('replan', run);
            }}
          >
            重编未承诺批次
          </button>
        ) : null}
        <button
          type="button"
          class="secondary"
          data-testid="kt-mrp-replans-load"
          aria-expanded={open}
          aria-controls="kt-mrp-replan-records"
          disabled={loading}
          onClick={() => void load()}
        >
          {open ? '收起记录' : '查看重编记录'}
        </button>
      </div>
      <div id="kt-mrp-replan-records" hidden={!open} aria-busy={loading}>
        {loading ? <p role="status">重编记录加载中…</p> : null}
        {error ? (
          <p role="alert" class="console-error">
            {error}
          </p>
        ) : null}
        {!loading && !error && items.length === 0 ? (
          <p class="mrp-muted">此批次没有重编记录。</p>
        ) : null}
        {!loading && !error
          ? items.map((entry, index) => (
              <article key={entry.id ?? index} data-testid="kt-mrp-replan-entry">
                <p>{`${runLabel(entry.predecessorRunId)} → ${runLabel(entry.successorRunId)}`}</p>
                {entry.createdAt || entry.reason ? (
                  <p>
                    {[entry.createdAt ? dateTimeLabelOf(entry.createdAt) : '', entry.reason]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                ) : null}
                <span class="po-row-actions">
                  {entry.predecessorRunId && entry.predecessorRunId !== runId ? (
                    <button
                      type="button"
                      class="secondary"
                      data-testid="kt-mrp-replan-predecessor"
                      onClick={() => {
                        openRun(entry.predecessorRunId);
                      }}
                    >
                      查看旧批次建议
                    </button>
                  ) : null}
                  {entry.successorRunId && entry.successorRunId !== runId ? (
                    <button
                      type="button"
                      class="secondary"
                      data-testid="kt-mrp-replan-successor"
                      onClick={() => {
                        openRun(entry.successorRunId);
                      }}
                    >
                      查看新批次建议
                    </button>
                  ) : null}
                </span>
              </article>
            ))
          : null}
      </div>
    </section>
  );
}
