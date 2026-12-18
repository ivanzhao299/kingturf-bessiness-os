import type { QuoteDraft } from './quote-draft';

// 页面可能已挂载，也可能等首次路由读取结束后才挂载。每次跳转只交付一次。
function relatedRecords<Route extends string, Value>() {
  type Receiver = (value: Value) => void;
  type Destination = Readonly<{ host: HTMLElement; receive: Receiver }>;
  const pending = new WeakMap<HTMLElement, { route: Route; value: Value }>();
  const destinations = new WeakMap<HTMLElement, Map<Route, Destination>>();

  function flush(workspace: HTMLElement, route: string): void {
    const request = pending.get(workspace);
    if (request?.route !== route) return;
    const target = destinations.get(workspace)?.get(request.route);
    if (!target?.host.isConnected) return;
    if (target.host.closest('[hidden], [inert], [data-commercial-data-state="unloaded"]')) return;
    pending.delete(workspace);
    target.receive(request.value);
  }

  return {
    reveal: (workspace: HTMLElement, route: Route, value: Value): void => {
      pending.set(workspace, { route, value });
    },
    register: (
      workspace: HTMLElement,
      host: HTMLElement,
      route: Route,
      receive: Receiver,
    ): void => {
      const map = destinations.get(workspace) ?? new Map<Route, Destination>();
      map.set(route, { host, receive });
      destinations.set(workspace, map);
      if (globalThis.location.hash === `#/${route}`) flush(workspace, route);
    },
    cancel(workspace: HTMLElement): void {
      pending.delete(workspace);
    },
    flush,
  };
}

type RelatedRoute = 'sales-orders' | 'production-orders' | 'quality-inspection';
const records = relatedRecords<RelatedRoute, string>();
export const revealRelatedRecord = records.reveal;
export const registerRelatedRecord = records.register;
export const quoteDrafts = relatedRecords<'quotes', QuoteDraft>();

export function flushRelatedRecord(workspace: HTMLElement, route: string): void {
  records.flush(workspace, route);
  quoteDrafts.flush(workspace, route);
}
