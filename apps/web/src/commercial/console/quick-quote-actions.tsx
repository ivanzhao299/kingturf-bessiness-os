import { useRef, useState } from 'preact/hooks';
import { failureMessage } from '../../shared/api-error-message';
import { textValue } from '../../shared/business-format';
import { draftFor, quoteOpportunities, type QuoteLauncher } from '../quote-draft';
import type { Opportunity } from '../types';
import type { CustomerConsolePorts, CustomerRow } from './customer-ports';

export function CustomerQuoteAction({
  customer,
  view,
  start,
  readCustomer,
  invalidate,
  close,
}: Readonly<{
  customer: CustomerRow;
  view: CustomerRow;
  start: QuoteLauncher['open'];
  readCustomer: CustomerConsolePorts['load360'];
  invalidate: () => void;
  close: () => void;
}>) {
  const [selectedId, select] = useState('');
  const [loading, setLoading] = useState(false);
  const pending = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  const customerId = textValue(customer.id, '');
  const opportunities = quoteOpportunities(view, customerId);
  if (!opportunities.length && Array.isArray(view.opportunities) && view.opportunities.length > 0)
    return <p class="console-hint">无法核对客户与商机关联，请刷新或核对可见范围。</p>;
  if (!opportunities.length)
    return <p class="console-hint">暂无可见的关联商机，请先关联商机再起草报价。</p>;
  const selected =
    opportunities.length === 1
      ? opportunities[0]
      : opportunities.find((row) => row.id === selectedId);
  const open = async () => {
    if (!selected || pending.current) return;
    pending.current = true;
    setLoading(true);
    try {
      const fresh = await readCustomer(customerId);
      if (!button.current?.isConnected || button.current.closest('[hidden]')) return;
      const linked = fresh
        ? quoteOpportunities(fresh, customerId).find((row) => row.id === selected.id)
        : undefined;
      if (!fresh || !linked) {
        invalidate();
        return;
      }
      start(draftFor(customerId, fresh, linked));
      close();
    } catch {
      if (button.current?.isConnected && !button.current.closest('[hidden]')) invalidate();
    } finally {
      pending.current = false;
      setLoading(false);
    }
  };
  return (
    <div class="console-actions">
      {opportunities.length > 1 ? (
        <select
          aria-label="报价商机"
          style={{ maxWidth: '100%' }}
          value={selectedId}
          disabled={loading}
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
        ref={button}
        disabled={!selected || loading}
        onClick={() => {
          void open();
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
