import { useRef, useState } from 'preact/hooks';
import { failureMessage } from '../../shared/api-error-message';
import { recordValue, textValue } from '../../shared/business-format';
import { draftFor, quoteOpportunities, type QuoteLauncher } from '../quote-draft';
import type { Opportunity } from '../types';
import type { CustomerRow } from './customer-ports';

export function CustomerQuoteAction({
  customer,
  view,
  start,
  close,
}: Readonly<{
  customer: CustomerRow;
  view: CustomerRow;
  start: QuoteLauncher['open'];
  close: () => void;
}>) {
  const [selectedId, select] = useState('');
  const customerId = textValue(customer.id, '');
  const current = recordValue(view.customer);
  const opportunities = quoteOpportunities(view, customerId);
  if (!opportunities.length && Array.isArray(view.opportunities) && view.opportunities.length > 0)
    return <p class="console-hint">无法核对客户与商机关联，请刷新或核对可见范围。</p>;
  if (!opportunities.length)
    return <p class="console-hint">暂无可见的关联商机，请先关联商机再起草报价。</p>;
  const selected =
    opportunities.length === 1
      ? opportunities[0]
      : opportunities.find((row) => row.id === selectedId);
  return (
    <div class="console-actions">
      {opportunities.length > 1 ? (
        <select
          aria-label="报价商机"
          style={{ maxWidth: '100%' }}
          value={selectedId}
          onInput={(event) => {
            select(event.currentTarget.value);
          }}
        >
          <option value="">请选择报价商机</option>
          {opportunities.map((row) => (
            <option key={String(row.id)} value={String(row.id)}>
              {textValue(row.name, String(row.id))}
              {opportunities.some((other) => other !== row && other.name === row.name)
                ? ` · ${String(row.id)}`
                : ''}
            </option>
          ))}
        </select>
      ) : null}
      <button
        type="button"
        class="primary compact"
        data-testid="kt-customer-quote"
        disabled={!selected}
        onClick={() => {
          if (!selected) return;
          start(draftFor(customerId, { ...view, customer: { ...customer, ...current } }, selected));
          close();
        }}
      >
        起草报价
      </button>
    </div>
  );
}

export function OpportunityQuoteAction({
  opportunity,
  launcher,
  close,
}: Readonly<{
  opportunity: Opportunity;
  launcher: QuoteLauncher;
  close: () => void;
}>) {
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const customerId = opportunity.customerId;
  if (!customerId || !opportunity.id)
    return <p class="console-hint">请先核对商机与关联客户，再起草报价。</p>;
  const open = async () => {
    setLoading(true);
    setError('');
    try {
      const view = await launcher.readCustomer(customerId);
      // 等待期间关闭抽屉、切换商机或跳到其他页面时，旧请求不能再发起导航。
      if (!button.current?.isConnected || button.current.closest('[hidden]')) return;
      launcher.open(draftFor(customerId, view, opportunity));
      close();
    } catch (failure) {
      setError(failureMessage(failure, '客户资料读取失败，请重试'));
    } finally {
      setLoading(false);
    }
  };
  return (
    <div class="console-actions">
      <button
        ref={button}
        type="button"
        class="primary compact"
        data-testid="kt-opportunity-quote"
        disabled={loading}
        onClick={() => {
          void open();
        }}
      >
        {loading ? '正在读取客户资料…' : '起草报价'}
      </button>
      {error ? (
        <p class="console-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
