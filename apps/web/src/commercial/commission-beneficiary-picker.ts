import { el } from '../dom';
import type { FinanceRiskViewContext } from './finance-risk-view-ports';

const OPTIONS_PATH = '/api/v1/commission-beneficiary-options';
const PAGE_SIZE = 50;
export type CommissionBeneficiary = Readonly<{
  id: string;
  employeeNumber: string;
  displayName: string;
}>;
type Page = Readonly<{
  items: readonly CommissionBeneficiary[];
  nextCursor: string | null;
  hasMore: boolean;
}>;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const parsePage = (value: unknown): Page => {
  const page = asRecord(value);
  if (!page || !Array.isArray(page.items) || typeof page.hasMore !== 'boolean')
    throw new Error('佣金受益人候选响应格式无效，请重试');
  const items = page.items.map((raw): CommissionBeneficiary => {
    const item = asRecord(raw);
    if (
      !item ||
      typeof item.id !== 'string' ||
      typeof item.employeeNumber !== 'string' ||
      typeof item.displayName !== 'string'
    )
      throw new Error('佣金受益人候选字段无效，请重试');
    return { id: item.id, employeeNumber: item.employeeNumber, displayName: item.displayName };
  });
  const nextCursor = typeof page.nextCursor === 'string' ? page.nextCursor : null;
  if (page.hasMore && !nextCursor) throw new Error('候选还有后续页，请重试加载');
  return { items, nextCursor, hasMore: page.hasMore };
};

export function openCommissionBeneficiaryPicker(
  context: FinanceRiskViewContext,
  onSelect: (beneficiary: CommissionBeneficiary) => void,
): void {
  const { workspace, controller } = context;
  const dialog = el('dialog', 'form-dialog commission-beneficiary-picker');
  const form = el('form', 'entity-form');
  form.setAttribute('method', 'dialog');
  const heading = el('div', 'dialog-heading');
  heading.append(
    el('p', 'eyebrow', '佣金计提'),
    el('h2', '', '选择佣金受益人'),
    el('p', 'muted', '仅显示本公司的在职员工，可按姓名或员工编号搜索。'),
  );
  const searchLabel = el('label', 'form-field full-width');
  searchLabel.append(el('span', '', '姓名或员工编号'));
  const search = el('input');
  search.type = 'search';
  search.setAttribute('data-testid', 'kt-commission-beneficiary-search');
  searchLabel.append(search);
  const searchButton = el('button', 'secondary', '搜索');
  searchButton.type = 'button';
  searchButton.setAttribute('data-testid', 'kt-commission-beneficiary-search-submit');
  const results = el('ul', 'commission-beneficiary-results');
  const status = el('p', 'form-progress');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const error = el('p', 'form-error');
  error.setAttribute('role', 'alert');
  error.tabIndex = -1;
  const actions = el('div', 'dialog-actions');
  const previous = el('button', 'secondary', '上一页');
  previous.type = 'button';
  previous.setAttribute('data-testid', 'kt-commission-beneficiary-previous');
  previous.disabled = true;
  const next = el('button', 'secondary', '下一页');
  next.type = 'button';
  next.setAttribute('data-testid', 'kt-commission-beneficiary-next');
  next.disabled = true;
  const cancel = el('button', 'secondary', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', () => {
    dialog.close();
  });
  actions.append(previous, next, cancel);
  form.append(heading, searchLabel, searchButton, results, status, error, actions);
  dialog.append(form);
  dialog.addEventListener('close', () => {
    dialog.remove();
  });
  workspace.append(dialog);
  dialog.showModal();

  let query = '';
  let cursor: string | undefined;
  const previousCursors: (string | undefined)[] = [];
  let currentPage: Page | null = null;
  const loadPage = async (): Promise<void> => {
    error.textContent = '';
    status.textContent = '正在读取受益人候选';
    searchButton.disabled = true;
    search.disabled = true;
    previous.disabled = true;
    next.disabled = true;
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (query) params.set('query', query);
      if (cursor) params.set('cursor', cursor);
      const get = controller.api?.get;
      if (!get) throw new Error('受益人候选读取不可用，请稍后重试');
      currentPage = parsePage(await get(`${OPTIONS_PATH}?${params.toString()}`));
      results.replaceChildren();
      for (const item of currentPage.items) {
        const row = el('li', 'commission-beneficiary-option');
        row.append(el('span', '', `${item.displayName} · ${item.employeeNumber}`));
        const select = el('button', 'secondary', '选择');
        select.type = 'button';
        select.setAttribute('data-testid', `kt-commission-beneficiary-select-${item.id}`);
        select.addEventListener('click', () => {
          dialog.close();
          onSelect(item);
        });
        row.append(select);
        results.append(row);
      }
      status.textContent = currentPage.items.length
        ? currentPage.hasMore
          ? `本页 ${String(currentPage.items.length)} 位，可继续翻页`
          : '已到末页'
        : '没有匹配的在职员工';
      previous.disabled = previousCursors.length === 0;
      next.disabled = !currentPage.hasMore;
      if (currentPage.hasMore) next.dataset.nextCursor = currentPage.nextCursor ?? '';
      else delete next.dataset.nextCursor;
    } catch (failure: unknown) {
      currentPage = null;
      results.replaceChildren();
      status.textContent = '';
      error.textContent = failure instanceof Error ? failure.message : '受益人读取失败，请重试';
      error.focus();
    } finally {
      searchButton.disabled = false;
      search.disabled = false;
    }
  };
  searchButton.addEventListener('click', () => {
    query = search.value.trim();
    cursor = undefined;
    previousCursors.length = 0;
    void loadPage();
  });
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      searchButton.click();
    }
  });
  previous.addEventListener('click', () => {
    if (!previousCursors.length) return;
    cursor = previousCursors.pop();
    void loadPage();
  });
  next.addEventListener('click', () => {
    const nextCursor = next.dataset.nextCursor;
    if (!currentPage?.hasMore || !nextCursor) return;
    previousCursors.push(cursor);
    cursor = nextCursor;
    void loadPage();
  });
  void loadPage();
}
