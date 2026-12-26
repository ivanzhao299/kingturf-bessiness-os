import { useLayoutEffect, useRef } from 'preact/hooks';
import { recordOf } from '../../crm/crm-ux';
import { failureMessage } from '../../shared/api-error-message';
import type { CustomerBundle } from './customer-console-state';
import type { CustomerConsolePorts, CustomerRow } from './customer-ports';

// 页面切换只隐藏工作区。回到可见的客户抽屉时重新核验，不在后台轮询。
export function useCustomerDrawerRefresh(
  customer: CustomerRow | null,
  revalidate: (row: CustomerRow) => void,
) {
  const anchor = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!customer || typeof window === 'undefined' || typeof window.addEventListener !== 'function')
      return;
    const remove = () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('hashchange', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
    const onFocus = () => {
      if (!anchor.current?.isConnected) {
        remove();
        return;
      }
      if (!anchor.current.closest('[hidden]') && document.visibilityState !== 'hidden')
        revalidate(customer);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') onFocus();
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('hashchange', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return remove;
  }, [customer, revalidate]);
  return anchor;
}

// TD-CRM-006：信用概要加载（宿主未注入端口时不请求）。失败不吞——原因显示在信用概要卡内并提供
// 重试，不写入抽屉的提交错误位，不影响 360 其它分区。
export function loadCredit(
  bundle: CustomerBundle,
  ports: CustomerConsolePorts,
  row: CustomerRow,
): void {
  if (ports.loadCredit === undefined) return;
  bundle.creditError.value = '';
  const sequence = bundle.detailSequence.current;
  const id = ports.textValue(row.id ?? row.customerNumber, '');
  ports
    .loadCredit(id)
    .then((summary) => {
      if (bundle.selected.value === row && sequence === bundle.detailSequence.current)
        bundle.credit.value = summary;
    })
    .catch((error: unknown) => {
      if (bundle.selected.value !== row || sequence !== bundle.detailSequence.current) return;
      bundle.credit.value = undefined;
      bundle.creditError.value = failureMessage(error, '信用概要加载失败');
    });
}

// 清除失权详情并使此前请求失效，避免旧响应恢复已清除的视图。
export function invalidateCustomerDetail(
  bundle: CustomerBundle,
  row: CustomerRow,
  transient = false,
): void {
  if (bundle.selected.value !== row) return;
  bundle.detailSequence.current += 1;
  bundle.view360.value = null;
  bundle.credit.value = undefined;
  bundle.creditError.value = '';
  bundle.contactsVisible.value = false;
  bundle.notice.value = '';
  if (transient) {
    bundle.submitError.value = '暂时无法核验客户资料，请检查网络后重试。';
    return;
  }
  bundle.contactForm.value = false;
  bundle.activityForm.value = false;
  bundle.submitError.value = '客户资料已变化或无法核验，请重新打开客户详情。';
}

export async function loadDetail(
  bundle: CustomerBundle,
  ports: CustomerConsolePorts,
  row: CustomerRow,
  savedForm?: 'activityForm' | 'contactForm',
): Promise<void> {
  const sequence = ++bundle.detailSequence.current;
  const id = ports.textValue(row.id ?? row.customerNumber, '');
  bundle.credit.value = undefined;
  bundle.creditError.value = '';
  try {
    const view = await ports.load360(id);
    if (bundle.selected.value !== row || sequence !== bundle.detailSequence.current) return;
    if (!view || recordOf(view.customer).id !== id) {
      invalidateCustomerDetail(bundle, row);
      return;
    }
    bundle.view360.value = view;
    if (savedForm) bundle[savedForm].value = false;
    if (savedForm || (!bundle.contactForm.value && !bundle.activityForm.value))
      bundle.submitError.value = '';
    if (Object.keys(recordOf(view.credit)).length === 0) loadCredit(bundle, ports, row);
  } catch (error) {
    if (bundle.selected.value !== row || sequence !== bundle.detailSequence.current) return;
    const status = recordOf(error).status;
    // 网络异常时清空已加载资料，但不丢弃尚未提交的手工输入。
    invalidateCustomerDetail(
      bundle,
      row,
      !savedForm && status !== 401 && status !== 403 && status !== 404,
    );
  }
}

export function createDetailRevalidator(bundle: CustomerBundle, ports: CustomerConsolePorts) {
  let refreshing: number | undefined;
  return (row: CustomerRow): void => {
    if (bundle.selected.value !== row || refreshing === bundle.detailSequence.current) return;
    // 保留未保存的表单，重新读取期间暂时隐藏旧的 360 和快捷入口。
    bundle.view360.value = null;
    bundle.contactsVisible.value = false;
    bundle.notice.value = '';
    const request = loadDetail(bundle, ports, row);
    const sequence = bundle.detailSequence.current;
    refreshing = sequence;
    void request.finally(() => {
      if (refreshing === sequence) refreshing = undefined;
    });
  };
}
