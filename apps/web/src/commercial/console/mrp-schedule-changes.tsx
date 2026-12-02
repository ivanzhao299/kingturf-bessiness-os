import { FormSection, StatusBadge } from '@kingturf/ui';
import { useRef, useState } from 'preact/hooks';
import { failureMessage } from '../../shared/api-error-message';
import { askConfirm } from './console-confirm';
import { ConsoleNotice } from './console-notice';
import type { MrpViewState } from './mrp-console-actions';
import type { MrpRow, MrpScheduleChange, MrpScheduleChanges, MrpScheduleLine } from './mrp-ports';
import { dayOf, idOf } from './mrp-state';

type Props = Readonly<{ state: MrpViewState; run: MrpRow }>;
const scheduleStatus = {
  PENDING: { tone: 'warning', label: '待审批' },
  APPROVED: { tone: 'success', label: '已批准' },
  SUPERSEDED: { tone: 'neutral', label: '已失效' },
} as const;
type ApproveableChange = MrpScheduleChange &
  Required<
    Pick<
      MrpScheduleChange,
      'id' | 'orderNumber' | 'lineNumber' | 'fromRequiredAt' | 'requestedRequiredAt' | 'reason'
    >
  >;
const lineLabel = (line: MrpScheduleLine | MrpScheduleChange): string =>
  [line.orderNumber, line.lineNumber === undefined ? '' : `第 ${String(line.lineNumber)} 行`]
    .filter(Boolean)
    .join(' · ');
const canApprove = (change: MrpScheduleChange): change is ApproveableChange =>
  change.mayApprove === true &&
  change.status === 'PENDING' &&
  Boolean(
    change.id &&
    change.orderNumber &&
    change.fromRequiredAt &&
    change.requestedRequiredAt &&
    change.reason,
  ) &&
  change.lineNumber !== undefined;

function ScheduleHistory({
  changes,
  runId,
  saving,
  onApprove,
  onSelectRun,
}: Readonly<{
  changes: readonly MrpScheduleChange[];
  runId: string;
  saving: boolean;
  onApprove: (change: MrpScheduleChange) => void;
  onSelectRun: (runId: string) => void;
}>) {
  if (changes.length === 0) return <p class="mrp-muted">此批次没有改期申请。</p>;
  return changes.map((change, index) => {
    const successorId = change.successorRunId;
    const status = change.status ? scheduleStatus[change.status] : null;
    return (
      <article key={change.id ?? index} data-testid="kt-mrp-schedule-entry">
        <p>
          {lineLabel(change) || '订单行未授权查看'}{' '}
          {status ? <StatusBadge tone={status.tone}>{status.label}</StatusBadge> : null}
        </p>
        {change.fromRequiredAt || change.requestedRequiredAt ? (
          <p>{`${change.fromRequiredAt ?? '—'} → ${change.requestedRequiredAt ?? '—'}`}</p>
        ) : null}
        {change.reason ? <p>{change.reason}</p> : null}
        {canApprove(change) ? (
          <button
            type="button"
            class="secondary"
            disabled={saving}
            onClick={() => {
              onApprove(change);
            }}
          >
            批准改期
          </button>
        ) : null}
        {successorId && successorId !== runId ? (
          <button
            type="button"
            class="secondary"
            onClick={() => {
              onSelectRun(successorId);
            }}
          >
            查看改期后的批次
          </button>
        ) : null}
      </article>
    );
  });
}

export function MrpScheduleChangesPanel({ state, run }: Props) {
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<MrpScheduleChanges | null>(null);
  const [lineId, setLineId] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const writeInProgress = useRef(false);
  const commandKeys = useRef(new Map<string, string>());
  const runId = idOf(run);
  if (!runId || !state.permissions.has('mrp:read')) return null;
  const mayRequest = state.permissions.has('mrp:schedule-request');
  const prefix = `/api/v1/mrp-runs/${encodeURIComponent(runId)}/schedule-changes`;
  const windowStart = dayOf(run.as_of);
  const windowEnd = dayOf(run.horizon_end);
  const eligibleLines = details?.eligibleLines.filter((line) => line.id) ?? [];
  const currentLine = eligibleLines.find((line) => line.id === lineId);

  const load = async (): Promise<void> => {
    setLoading(true);
    setLoadError('');
    try {
      setDetails(await state.ports.loadScheduleChanges(runId));
    } catch (error: unknown) {
      setLoadError(failureMessage(error, '读取计划改期失败'));
    } finally {
      setLoading(false);
    }
  };

  const write = async (
    path: string,
    values: Record<string, string>,
    message: string,
  ): Promise<boolean> => {
    if (writeInProgress.current) return false;
    writeInProgress.current = true;
    setSaving(true);
    setActionError('');
    setNotice('');
    const command = JSON.stringify([path, values]);
    const key = commandKeys.current.get(command) ?? `MRP-SCHEDULE-${crypto.randomUUID()}`;
    commandKeys.current.set(command, key);
    try {
      try {
        await state.ports.submit(path, values, 'POST', key);
      } catch (error: unknown) {
        setActionError(failureMessage(error, '计划改期提交失败，请核对最新批次和申请状态'));
        return false;
      }
      commandKeys.current.delete(command);
      setNotice(message);
      try {
        await state.runRefresh();
      } catch {
        setNotice(`${message}。批次列表刷新失败，可手动刷新。`);
      }
      await load();
      return true;
    } finally {
      setSaving(false);
      writeInProgress.current = false;
    }
  };

  const requestChange = async (values: Readonly<Record<string, string>>): Promise<void> => {
    const requestedRequiredAt = values.requestedRequiredAt?.trim() ?? '';
    const reason = values.reason?.trim() ?? '';
    if (!currentLine?.originalRequiredAt || !currentLine.currentRequiredAt || !lineId) return;
    if (requestedRequiredAt > currentLine.originalRequiredAt) {
      setActionError('计划需求日不能晚于原订单交期');
      return;
    }
    if (requestedRequiredAt === currentLine.currentRequiredAt) {
      setActionError('新计划需求日必须与当前日期不同');
      return;
    }
    if (
      windowStart !== '' &&
      windowEnd !== '' &&
      (requestedRequiredAt < windowStart || requestedRequiredAt > windowEnd)
    ) {
      setActionError(`新计划需求日须在 ${windowStart} 至 ${windowEnd} 之间`);
      return;
    }
    const saved = await write(
      prefix,
      { salesOrderLineId: lineId, requestedRequiredAt, reason },
      '计划改期已提交，等待计划审批员处理',
    );
    if (saved) setLineId('');
  };

  const approveChange = (change: MrpScheduleChange): void => {
    if (!canApprove(change) || writeInProgress.current) return;
    askConfirm(state.confirm, {
      title: '批准内部计划改期',
      message: `将 ${lineLabel(change)} 的计划需求日从 ${change.fromRequiredAt} 调整到 ${change.requestedRequiredAt}。原批次及待审批建议将取消并留档，新批次的建议仍需审批。改期原因是「${change.reason}」。`,
      confirmLabel: '确认批准改期',
      destructive: true,
      run: async () => {
        await write(
          `${prefix}/${encodeURIComponent(change.id)}/approve`,
          {},
          '已批准计划改期。可以从记录查看新批次。',
        );
      },
    });
  };

  return (
    <section aria-label="内部计划改期" data-testid="kt-mrp-schedule-changes">
      <button
        type="button"
        class="secondary"
        data-testid="kt-mrp-schedule-load"
        aria-expanded={open}
        aria-controls="kt-mrp-schedule-panel"
        disabled={loading || saving}
        onClick={() => {
          setOpen(!open);
          if (!open) void load();
        }}
      >
        {open ? '收起计划改期' : '内部计划改期'}
      </button>
      {open ? (
        <div id="kt-mrp-schedule-panel" aria-busy={loading || saving}>
          {loading ? <p role="status">正在读取计划改期…</p> : null}
          {loadError ? <p role="alert">{loadError}</p> : null}
          <ConsoleNotice message={notice} />
          {actionError && !currentLine ? <p role="alert">{actionError}</p> : null}
          {!loading && !loadError && details ? (
            <ScheduleHistory
              changes={details.items}
              runId={runId}
              saving={saving}
              onApprove={approveChange}
              onSelectRun={state.setRun}
            />
          ) : null}
          {mayRequest && !loadError && eligibleLines.length > 0 ? (
            <>
              <label class="mrp-field">
                <span>选择订单行</span>
                <select
                  disabled={saving || loading}
                  value={lineId}
                  onChange={(event) => {
                    setActionError('');
                    setLineId(event.currentTarget.value);
                  }}
                >
                  <option value="">请选择订单行</option>
                  {eligibleLines.map((line) => (
                    <option key={line.id} value={line.id}>
                      {`${lineLabel(line)}${line.itemSku ? ` · ${line.itemSku}` : ''}`}
                    </option>
                  ))}
                </select>
              </label>
              {currentLine?.originalRequiredAt && currentLine.currentRequiredAt ? (
                <FormSection
                  key={lineId}
                  title="申请内部计划改期"
                  description={`当前计划日 ${currentLine.currentRequiredAt}。原订单交期 ${currentLine.originalRequiredAt}，基本量 ${String(currentLine.baseQuantity ?? '—')} ${currentLine.baseUnitCode ?? ''}。新计划日期不得晚于原订单交期。`}
                  fields={[
                    {
                      name: 'requestedRequiredAt',
                      label: '新计划需求日',
                      type: 'date',
                      required: true,
                    },
                    {
                      name: 'reason',
                      label: '改期原因',
                      type: 'textarea',
                      required: true,
                      maxLength: 1000,
                    },
                  ]}
                  submitLabel="提交改期申请"
                  error={actionError}
                  onSubmit={requestChange}
                />
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
