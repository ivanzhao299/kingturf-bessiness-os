import { el } from '../dom';
import { openForm } from '../shared/forms';
import type { ProductionCostViewContext } from './production-cost-view';

const MATERIAL_OPTIONS_PATH = '/api/v1/production-cost-policy-material-options';
const PAGE_SIZE = 50;
type PolicyPickerContext = Pick<ProductionCostViewContext, 'workspace' | 'status' | 'controller'>;
type MaterialOption = Readonly<{
  id: string;
  sku: string;
  name: string;
  itemType: string;
  version: number;
  baseUnitCode: string;
}>;
type MaterialPage = Readonly<{
  items: readonly MaterialOption[];
  nextCursor: string | null;
  hasMore: boolean;
}>;

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
const parseMaterialPage = (value: unknown): MaterialPage => {
  const page = record(value);
  if (!page || !Array.isArray(page.items) || typeof page.hasMore !== 'boolean')
    throw new Error('物料选项响应格式无效，请重试');
  const items = page.items.map((raw): MaterialOption => {
    const item = record(raw);
    if (
      !item ||
      typeof item.id !== 'string' ||
      typeof item.sku !== 'string' ||
      typeof item.name !== 'string' ||
      typeof item.itemType !== 'string' ||
      typeof item.version !== 'number' ||
      typeof item.baseUnitCode !== 'string'
    )
      throw new Error('物料选项缺少成本政策所需字段，请重试');
    return {
      id: item.id,
      sku: item.sku,
      name: item.name,
      itemType: item.itemType,
      version: item.version,
      baseUnitCode: item.baseUnitCode,
    };
  });
  const nextCursor = typeof page.nextCursor === 'string' ? page.nextCursor : null;
  if (page.hasMore && nextCursor === null) throw new Error('物料选项还有后续页，请重试加载');
  return { items, nextCursor, hasMore: page.hasMore };
};

const optionLabel = (item: MaterialOption): string =>
  `${item.sku} · ${item.name} · v${String(item.version)} · ${item.baseUnitCode}`;

function policyFields(
  policies: readonly Record<string, unknown>[],
  materials: readonly MaterialOption[],
) {
  const latestVersion = policies.reduce(
    (max, policy) => Math.max(max, Number(policy.version ?? 0)),
    0,
  );
  return [
    {
      name: 'version',
      label: '政策版本',
      type: 'number' as const,
      required: true,
      value: String(latestVersion + 1),
    },
    {
      name: 'currency',
      label: '币种',
      type: 'select' as const,
      required: true,
      value: 'CNY',
      options: [{ value: 'CNY', label: '人民币' }],
    },
    { name: 'laborRatePerHour', label: '人工小时费率', type: 'number' as const, required: true },
    { name: 'machineRatePerHour', label: '机器小时费率', type: 'number' as const, required: true },
    {
      name: 'overheadRatePerMachineHour',
      label: '制造费用/机器小时',
      type: 'number' as const,
      required: true,
    },
    { name: 'effectiveFrom', label: '生效日期', type: 'date' as const, required: true },
    { name: 'sourceReference', label: '政策来源编号', required: true },
    ...materials.map((item) => ({
      name: `materialRate_${item.id}`,
      label: `${optionLabel(item)} 材料单位成本`,
      type: 'number' as const,
      required: true,
      hint: `按 ${item.baseUnitCode} 计价`,
    })),
  ];
}

function openCostPolicyForm(
  context: PolicyPickerContext,
  policies: readonly Record<string, unknown>[],
  materials: readonly MaterialOption[],
  onSaved: () => Promise<void>,
): void {
  const { workspace, status, controller } = context;
  openForm(
    workspace,
    '建立制造成本政策',
    '仅要求已选择物料的费率。核算时系统会按工单冻结的 BOM 校验全部组件费率。',
    policyFields(policies, materials),
    '发布成本政策',
    async (values) => {
      await controller.submit('/api/v1/production-cost-policies', {
        version: Number(values.version),
        currency: values.currency,
        laborRatePerHour: values.laborRatePerHour,
        machineRatePerHour: values.machineRatePerHour,
        overheadRatePerMachineHour: values.overheadRatePerMachineHour,
        effectiveFrom: values.effectiveFrom,
        sourceReference: values.sourceReference,
        materialRates: materials.map((item) => ({
          itemVersionId: item.id,
          unitCost: values[`materialRate_${item.id}`],
          sourceReference: `${String(values.sourceReference)}-${item.sku}`,
        })),
      });
      await onSaved();
      status.textContent = controller.message;
    },
  );
}

function openMaterialPicker(
  context: PolicyPickerContext,
  policies: readonly Record<string, unknown>[],
  onSaved: () => Promise<void>,
): void {
  const { workspace, controller } = context;
  const dialog = el('dialog', 'form-dialog cost-policy-material-picker');
  const form = el('form', 'entity-form');
  form.setAttribute('method', 'dialog');
  const heading = el('div', 'dialog-heading');
  heading.append(
    el('p', 'eyebrow', '成本政策'),
    el('h2', '', '选择计价物料'),
    el('p', 'muted', '搜索或翻页添加原材料与已发布 BOM 组件，再为所选版本录入费率。'),
  );
  form.append(heading);
  const searchLabel = el('label', 'form-field full-width');
  searchLabel.append(el('span', '', '按 SKU 或物料名称查找'));
  const search = el('input');
  search.type = 'search';
  search.setAttribute('data-testid', 'kt-cost-policy-material-search');
  searchLabel.append(search);
  const searchButton = el('button', 'secondary', '搜索');
  searchButton.type = 'button';
  searchButton.setAttribute('data-testid', 'kt-cost-policy-material-search-submit');
  const selectedHeading = el('h3', 'form-section-heading', '已选计价项');
  const selectedList = el('ul', 'cost-policy-selected-materials');
  const results = el('ul', 'cost-policy-material-results');
  const message = el('p', 'form-progress');
  message.setAttribute('role', 'status');
  message.setAttribute('aria-live', 'polite');
  const error = el('p', 'form-error');
  error.setAttribute('role', 'alert');
  error.tabIndex = -1;
  const actions = el('div', 'dialog-actions');
  const previous = el('button', 'secondary', '上一页');
  previous.type = 'button';
  previous.setAttribute('data-testid', 'kt-cost-policy-material-previous');
  previous.disabled = true;
  const next = el('button', 'secondary', '下一页');
  next.type = 'button';
  next.setAttribute('data-testid', 'kt-cost-policy-material-next');
  next.disabled = true;
  const cancel = el('button', 'secondary', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', () => {
    dialog.close();
  });
  const continueButton = el('button', 'primary', '继续填写政策');
  continueButton.type = 'button';
  continueButton.setAttribute('data-testid', 'kt-cost-policy-material-continue');
  continueButton.disabled = true;
  actions.append(previous, next, cancel, continueButton);
  form.append(
    searchLabel,
    searchButton,
    selectedHeading,
    selectedList,
    results,
    message,
    error,
    actions,
  );
  dialog.append(form);
  dialog.addEventListener('close', () => {
    dialog.remove();
  });
  workspace.append(dialog);
  dialog.showModal();

  const selected = new Map<string, MaterialOption>();
  let query = '';
  let cursor: string | undefined;
  const priorCursors: (string | undefined)[] = [];
  let currentPage: MaterialPage | null = null;
  const renderSelected = () => {
    selectedList.replaceChildren();
    for (const item of selected.values()) {
      const row = el('li', 'cost-policy-selected-material');
      row.append(el('span', '', optionLabel(item)));
      const remove = el('button', 'secondary', '移除');
      remove.type = 'button';
      remove.setAttribute('aria-label', `移除 ${item.sku}`);
      remove.addEventListener('click', () => {
        selected.delete(item.id);
        renderSelected();
      });
      row.append(remove);
      selectedList.append(row);
    }
    for (const button of results.querySelectorAll<HTMLButtonElement>('[data-material-id]')) {
      const materialId = button.dataset.materialId;
      const isSelected = materialId !== undefined && selected.has(materialId);
      button.disabled = isSelected;
      button.textContent = isSelected ? '已添加' : '添加';
    }
    continueButton.disabled = selected.size === 0;
  };
  const loadPage = async () => {
    error.textContent = '';
    message.textContent = '正在读取可用物料';
    searchButton.disabled = true;
    previous.disabled = true;
    next.disabled = true;
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (query) params.set('query', query);
      if (cursor) params.set('cursor', cursor);
      const get = controller.api?.get;
      if (!get) throw new Error('物料选项读取不可用，请稍后重试');
      currentPage = parseMaterialPage(await get(`${MATERIAL_OPTIONS_PATH}?${params.toString()}`));
      results.replaceChildren();
      for (const item of currentPage.items) {
        const row = el('li', 'cost-policy-material-option');
        row.append(el('span', '', optionLabel(item)));
        const add = el('button', 'secondary', selected.has(item.id) ? '已添加' : '添加');
        add.type = 'button';
        add.disabled = selected.has(item.id);
        add.dataset.materialId = item.id;
        add.setAttribute('data-testid', `kt-cost-policy-material-add-${item.id}`);
        add.addEventListener('click', () => {
          selected.set(item.id, item);
          add.textContent = '已添加';
          add.disabled = true;
          renderSelected();
        });
        row.append(add);
        results.append(row);
      }
      message.textContent = currentPage.items.length
        ? currentPage.hasMore
          ? `本页 ${String(currentPage.items.length)} 项，可继续翻页`
          : `当前查询共显示 ${String(currentPage.items.length)} 项，已到末页`
        : '没有匹配的可用物料';
      previous.disabled = priorCursors.length === 0;
      next.disabled = !currentPage.hasMore;
      if (currentPage.hasMore) next.dataset.nextCursor = currentPage.nextCursor ?? '';
      else delete next.dataset.nextCursor;
    } catch (failure: unknown) {
      currentPage = null;
      results.replaceChildren();
      message.textContent = '';
      error.textContent = failure instanceof Error ? failure.message : '物料读取失败，请重试';
      error.focus();
    } finally {
      searchButton.disabled = false;
    }
  };
  searchButton.addEventListener('click', () => {
    query = search.value.trim();
    cursor = undefined;
    priorCursors.length = 0;
    void loadPage();
  });
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      searchButton.click();
    }
  });
  previous.addEventListener('click', () => {
    if (priorCursors.length === 0) return;
    cursor = priorCursors.pop();
    void loadPage();
  });
  next.addEventListener('click', () => {
    const nextCursor = next.dataset.nextCursor;
    if (!currentPage?.hasMore || !nextCursor) return;
    priorCursors.push(cursor);
    cursor = nextCursor;
    void loadPage();
  });
  continueButton.addEventListener('click', () => {
    if (!selected.size) return;
    const materials = [...selected.values()];
    dialog.close();
    openCostPolicyForm(context, policies, materials, onSaved);
  });
  renderSelected();
  void loadPage();
}

export function createProductionCostPolicyButton(
  context: PolicyPickerContext,
  policies: readonly Record<string, unknown>[],
  onSaved: () => Promise<void>,
): HTMLElement {
  const createPolicy = el('button', 'primary', '＋ 新建成本政策');
  createPolicy.setAttribute('data-testid', 'kt-cost-policy-create');
  createPolicy.addEventListener('click', () => {
    openMaterialPicker(context, policies, onSaved);
  });
  return createPolicy;
}
