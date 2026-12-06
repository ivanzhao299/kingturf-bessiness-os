import { useEffect } from 'preact/hooks';

export const quoteApprovalFocusId = (hash: string): string | undefined =>
  new URLSearchParams(hash.split('?')[1] ?? '').get('approval') ?? undefined;

/** Keep route-level refresh and source-task deep-link handling outside the quote page factory. */
export function useQuoteConsoleLifecycle(
  hasApprovalPermission: boolean,
  loadApprovalTasks: (more?: boolean, focusId?: string) => Promise<void>,
  runRefresh: () => Promise<void>,
): void {
  useEffect(() => {
    const browser = (
      globalThis as {
        window?: {
          location?: { hash?: string };
          addEventListener?: (type: string, listener: () => void) => void;
          removeEventListener?: (type: string, listener: () => void) => void;
        };
      }
    ).window;
    const hash = browser?.location?.hash ?? '';
    const focus = quoteApprovalFocusId(hash);
    if (hasApprovalPermission) void loadApprovalTasks(false, focus ?? undefined);
    if (typeof browser?.addEventListener !== 'function') return;
    const refreshOnQuoteRoute = () => {
      if ((browser.location?.hash ?? '').replace(/^#\/?/u, '').startsWith('quotes')) {
        void runRefresh();
        if (hasApprovalPermission)
          void loadApprovalTasks(false, quoteApprovalFocusId(browser.location?.hash ?? ''));
      }
    };
    browser.addEventListener('hashchange', refreshOnQuoteRoute);
    return () => {
      browser.removeEventListener?.('hashchange', refreshOnQuoteRoute);
    };
  }, []);
}
