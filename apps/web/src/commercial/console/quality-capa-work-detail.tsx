import { finRecord, finRows, finText, type FinRow } from './fin-kit';

export function CapaWorkDetail({
  row,
  label,
}: Readonly<{ row: FinRow; label: (value: string) => string }>) {
  const ncr = finRecord(row.ncr);
  const capa = finRecord(ncr.capa);
  const actions = finRows(capa.actions);
  const verifications = finRows(capa.verifications);
  return (
    <>
      <section aria-label="整改来源" data-testid="kt-qi-capa-source">
        <h2>不合格来源</h2>
        <dl>
          <dt>不合格单号</dt>
          <dd>{finText(row, 'ncrNumber', 'ncr_number') || '—'}</dd>
          <dt>问题类别</dt>
          <dd>{finText(ncr, 'defectType', 'defect_type') || '—'}</dd>
          <dt>根因</dt>
          <dd>
            {finText(finRecord(ncr.rootCause ?? ncr.root_cause), 'summary', 'conclusion') || '—'}
          </dd>
          <dt>处置方式</dt>
          <dd>{finText(ncr, 'disposition') || '—'}</dd>
        </dl>
      </section>
      <section aria-label="整改计划" data-testid="kt-qi-capa-plan">
        <h2>整改计划</h2>
        <dl>
          <dt>整改单号</dt>
          <dd>{finText(capa, 'capaNumber', 'capa_number') || '待建立'}</dd>
          <dt>状态</dt>
          <dd>{label(finText(row, 'state')) || '—'}</dd>
          <dt>目标日期</dt>
          <dd>
            {finText(capa, 'targetAt', 'target_at') || finText(row, 'targetAt', 'target_at') || '—'}
          </dd>
          <dt>根因快照</dt>
          <dd>
            {finText(finRecord(capa.rootCauseSnapshot ?? capa.root_cause_snapshot), 'conclusion') ||
              '—'}
          </dd>
        </dl>
      </section>
      <section aria-label="整改行动" data-testid="kt-qi-capa-actions">
        <h2>整改行动</h2>
        {actions.length === 0 ? (
          <p>尚未登记整改行动</p>
        ) : (
          <ul>
            {actions.map((action) => (
              <li key={finText(action, 'id')}>
                {finText(action, 'description')} · {finText(action, 'dueAt', 'due_at') || '—'}
                {finRecord(action.completion).id ? ' · 已完成' : ' · 待完成'}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-label="效果验证" data-testid="kt-qi-capa-verifications">
        <h2>效果验证</h2>
        {verifications.length === 0 ? (
          <p>尚未验证整改效果</p>
        ) : (
          <ul>
            {verifications.map((verification) => (
              <li key={finText(verification, 'id')}>
                {finText(verification, 'result')} · {finText(verification, 'standard')}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
