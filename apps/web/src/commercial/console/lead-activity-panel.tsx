import { useEffect, useRef, useState } from 'preact/hooks';
import { FormSection } from '@kingturf/ui';
import type { ActivityDisplayRow, CrmApi } from '../../crm/types';
import { dateTimeLabelOf } from '../../crm/crm-ux';
import { requestId } from '../../http';
import { failureMessage } from '../../shared/api-error-message';

type Props = Readonly<{
  leadId: string;
  activities: Pick<CrmApi, 'listLeadActivities' | 'createLeadActivity'>;
  refreshLead: () => Promise<void>;
  refreshVersion?: number;
}>;

export function LeadActivityPanel({ leadId, activities, refreshLead, refreshVersion }: Props) {
  const { listLeadActivities, createLeadActivity } = activities;
  const [rows, setRows] = useState<readonly ActivityDisplayRow[]>();
  const [loadError, setLoadError] = useState('');
  const [writeError, setWriteError] = useState('');
  const [notice, setNotice] = useState('');
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const attempt = useRef<{ summary: string; key: string; occurredAt: string } | undefined>(
    undefined,
  );

  useEffect(() => {
    if (!listLeadActivities) return;
    let current = true;
    void listLeadActivities(leadId).then(
      (loaded) => {
        if (!current) return;
        setRows(loaded);
        setLoadError('');
      },
      (error: unknown) => {
        if (current) setLoadError(failureMessage(error, '线索活动加载失败'));
      },
    );
    return () => {
      current = false;
    };
  }, [leadId, listLeadActivities, revision, refreshVersion]);

  if (!listLeadActivities && !createLeadActivity) return null;
  const submit = async (values: Readonly<Record<string, string>>) => {
    if (!createLeadActivity) return;
    const summary = (values.summary ?? '').trim();
    setWriteError('');
    setNotice('');
    if (summary === '' || summary.length > 500) {
      setWriteError('请输入 1 至 500 字的活动内容');
      return;
    }
    if (attempt.current?.summary !== summary)
      attempt.current = { summary, key: requestId(), occurredAt: new Date().toISOString() };
    const { key, occurredAt } = attempt.current;
    try {
      await createLeadActivity(leadId, { type: 'NOTE', occurredAt, summary }, key);
      attempt.current = undefined;
      setOpen(false);
      setNotice('已记录线索活动');
      setRevision((value) => value + 1);
      await refreshLead();
    } catch (error: unknown) {
      setWriteError(failureMessage(error, '线索活动记录失败'));
    }
  };

  return (
    <section aria-label="线索活动" class="console-section" data-testid="kt-lead-activity">
      <h3>线索活动</h3>
      {loadError ? <p role="alert">{loadError}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {rows?.length === 0 ? <p>暂无活动</p> : null}
      {rows?.length ? (
        <ul>
          {rows.map((row) => (
            <li key={row.id}>
              <span>{row.summary ?? row.type ?? '活动'}</span>
              {row.occurredAt ? (
                <time dateTime={row.occurredAt}> · {dateTimeLabelOf(row.occurredAt)}</time>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {createLeadActivity && !open ? (
        <button
          type="button"
          class="secondary"
          onClick={() => {
            setOpen(true);
          }}
        >
          记录线索活动
        </button>
      ) : null}
      {open ? (
        <FormSection
          title="记录线索活动"
          fields={[{ name: 'summary', label: '活动内容', type: 'textarea', required: true }]}
          submitLabel="保存活动"
          error={writeError}
          onSubmit={submit}
        />
      ) : null}
    </section>
  );
}
