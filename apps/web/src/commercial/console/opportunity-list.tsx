import { signal, type Signal } from '@preact/signals';
import type { OpportunityPipelineSummary } from '../readiness';
import type { Opportunity } from '../types';
import type { QuoteLauncher } from '../quote-draft';
import { dropTarget, stageLabel } from './opportunity-list-pipeline';
import { failureMessage } from '../../shared/api-error-message';
import { OpportunityView } from './opportunity-list-view';

// U3-COM-1（ADR-0014 分域重写）：商机列表页 Preact 控制台——原 vanilla pipeline-board
// 的能力面等价迁移（看板概要/新建/阶段推进/逾期标记），端口层收敛为最小 Props 面
//（页面不依赖 SalesViewController，行为测试注入 double）。
// COM-UX：默认呈现按阶段分列的管道视图（卡片按钮/把手拖拽切换阶段），原主列表保留为
// 可切换的列表视图；两条路径的阶段推进都走同一 transition 端口与依据必填语义。
export type OpportunityCreator = Readonly<{ id: string; name?: string | null }>;

export type OpportunityListPorts = Readonly<{
  quoteLauncher?: QuoteLauncher;
  permissions: ReadonlySet<string>;
  initialOpportunities: readonly Opportunity[];
  initialNextCursor?: string | null;
  initialTotal?: number;
  initialSummary?: OpportunityPipelineSummary;
  loadPage?: (
    query: string,
    cursor?: string,
  ) => Promise<
    Readonly<{
      items: readonly Opportunity[];
      nextCursor: string | null;
      total: number;
      summary: OpportunityPipelineSummary;
    }>
  >;
  customers: readonly OpportunityCreator[];
  /** 逾期判定的「今天」（YYYY-MM-DD）；测试注入固定值保证确定性。 */
  today: string;
  displayMoney: (currency: unknown, value: unknown) => string;
  pipelineSummary: (
    opportunities: readonly Opportunity[],
    today?: string,
  ) => OpportunityPipelineSummary;
  createOpportunity: (payload: Record<string, unknown>) => Promise<readonly Opportunity[]>;
  transitionOpportunity: (
    opportunity: Opportunity,
    status: string,
    reason: string,
  ) => Promise<readonly Opportunity[]>;
  linkLegacyCustomer?: (
    opportunity: Opportunity,
    customerId: string,
    reason: string,
  ) => Promise<readonly Opportunity[]>;
  refresh: () => Promise<readonly Opportunity[]>;
}>;

export type PendingMove = Readonly<{ opportunity: Opportunity; target: string }>;

export type OpportunityViewMode = 'pipeline' | 'list';

export type OpportunityPageState = Readonly<{
  quoteLauncher: QuoteLauncher | undefined;
  items: readonly Opportunity[];
  query: string;
  nextCursor: string | null;
  total: number;
  summary: OpportunityPipelineSummary;
  loading: boolean;
  loadError: string;
  selected: Opportunity | null;
  creating: boolean;
  /** 新建表单的提交错误（TD-WF-005）：显示在该表单的提示区，不进 loadError。 */
  createError: string;
  /** 详情抽屉里「推进商机阶段」表单的提交错误（WFD）：显示在该表单的提示区，不进 loadError。 */
  drawerError: string;
  customerLinkError: string;
  canLinkCustomer: boolean;
  /** TD-WF-014①（WFD 补齐）：最近一次写操作的成功提示（同时是读屏播报的内容）。 */
  notice: string;
  permissions: ReadonlySet<string>;
  today: string;
  customers: readonly OpportunityCreator[];
  displayMoney: (currency: unknown, value: unknown) => string;
  view: OpportunityViewMode;
  setView: (next: OpportunityViewMode) => void;
  pendingMove: PendingMove | null;
  moveError: string;
  focusTarget: string;
  /** 正在拖拽的商机 id 与其下方的目标列（空串 = 无）。 */
  dragging: string;
  over: string;
  armDrag: (id: string) => void;
  beginDrag: (opportunity: Opportunity) => boolean;
  endDrag: () => void;
  acceptsDrop: (columnKey: string) => boolean;
  hoverColumn: (columnKey: string) => void;
  leaveColumn: () => void;
  dropOn: (columnKey: string) => void;
  requestMove: (opportunity: Opportunity, target: string) => void;
  cancelMove: () => void;
  confirmMove: (reason: string) => Promise<void>;
  restoreFocus: (id: string) => void;
  clearFocusTarget: () => void;
  open: (opportunity: Opportunity | null) => void;
  openCreate: () => void;
  closeCreate: () => void;
  runTransition: (opportunity: Opportunity, status: string, reason: string) => Promise<void>;
  runCustomerLink: (opportunity: Opportunity, customerId: string, reason: string) => Promise<void>;
  runCreate: (payload: Record<string, unknown>) => Promise<void>;
  runRefresh: () => Promise<void>;
  setQuery: (query: string) => void;
  loadMore: () => Promise<void>;
}>;

type OpportunityMutationSignals = Readonly<{
  loading: Signal<boolean>;
  drawerError: Signal<string>;
  moveError: Signal<string>;
  pendingMove: Signal<PendingMove | null>;
  focusTarget: Signal<string>;
  selected: Signal<Opportunity | null>;
  customerLinkError: Signal<string>;
  createError: Signal<string>;
  creating: Signal<boolean>;
  notice: Signal<string>;
  items: Signal<readonly Opportunity[]>;
}>;

const createOpportunityMutationActions = (
  ports: OpportunityListPorts,
  state: OpportunityMutationSignals,
  applyItems: (next: readonly Opportunity[]) => void,
  runRefresh: () => Promise<void>,
  messageOf: typeof failureMessage,
) => {
  const runTransition = async (
    opportunity: Opportunity,
    status: string,
    reason: string,
  ): Promise<void> => {
    state.loading.value = true;
    state.drawerError.value = '';
    state.moveError.value = '';
    try {
      applyItems(await ports.transitionOpportunity(opportunity, status, reason));
      if (ports.loadPage) await runRefresh();
      state.selected.value = null;
      state.moveError.value = '';
      state.notice.value = `已将「${opportunity.name ?? opportunity.id}」移动到「${stageLabel(status)}」`;
      if (state.pendingMove.value?.opportunity.id === opportunity.id) {
        state.pendingMove.value = null;
        state.focusTarget.value = opportunity.id;
      }
    } catch (error: unknown) {
      if (state.pendingMove.value?.opportunity.id === opportunity.id)
        state.moveError.value = messageOf(error, '商机阶段推进失败');
      else state.drawerError.value = messageOf(error, '商机阶段推进失败');
    } finally {
      state.loading.value = false;
    }
  };

  const runCustomerLink = async (
    opportunity: Opportunity,
    customerId: string,
    reason: string,
  ): Promise<void> => {
    if (!ports.linkLegacyCustomer) return;
    state.loading.value = true;
    state.customerLinkError.value = '';
    try {
      applyItems(await ports.linkLegacyCustomer(opportunity, customerId, reason));
      if (ports.loadPage) await runRefresh();
      state.selected.value = state.items.value.find((item) => item.id === opportunity.id) ?? null;
      state.notice.value = '已补充客户关联并记录审计回执';
    } catch (error: unknown) {
      state.customerLinkError.value = messageOf(error, '补关联客户失败');
    } finally {
      state.loading.value = false;
    }
  };

  const runCreate = async (payload: Record<string, unknown>): Promise<void> => {
    state.loading.value = true;
    state.createError.value = '';
    try {
      applyItems(await ports.createOpportunity(payload));
      if (ports.loadPage) await runRefresh();
      state.creating.value = false;
      state.notice.value =
        typeof payload.name === 'string' ? `已创建商机「${payload.name}」` : '已创建商机';
    } catch (error: unknown) {
      state.createError.value = messageOf(error, '商机创建失败');
    } finally {
      state.loading.value = false;
    }
  };

  return { runTransition, runCustomerLink, runCreate } as const;
};

const loadMoreOpportunities = async (
  ports: OpportunityListPorts,
  state: Readonly<{
    items: Signal<readonly Opportunity[]>;
    query: Signal<string>;
    nextCursor: Signal<string | null>;
    total: Signal<number>;
    summary: Signal<OpportunityPipelineSummary | null>;
    loading: Signal<boolean>;
    loadError: Signal<string>;
  }>,
  sequenceRef: { current: number },
  fail: (error: unknown, fallback: string) => void,
): Promise<void> => {
  if (!ports.loadPage || !state.nextCursor.value || state.loading.value) return;
  const sequence = sequenceRef.current;
  state.loading.value = true;
  try {
    const page = await ports.loadPage(state.query.value, state.nextCursor.value);
    if (sequence !== sequenceRef.current) return;
    state.items.value = [...state.items.value, ...page.items];
    state.nextCursor.value = page.nextCursor;
    state.total.value = page.total;
    state.summary.value = page.summary;
    state.loadError.value = '';
  } catch (error: unknown) {
    if (sequence === sequenceRef.current) fail(error, '商机列表加载失败');
  } finally {
    if (sequence === sequenceRef.current) state.loading.value = false;
  }
};

export function OpportunityListPage(ports: OpportunityListPorts) {
  const items = signal<readonly Opportunity[]>([...ports.initialOpportunities]);
  const query = signal('');
  const nextCursor = signal(ports.initialNextCursor ?? null);
  const total = signal(ports.initialTotal ?? ports.initialOpportunities.length);
  const serverSummary = signal<OpportunityPipelineSummary | null>(ports.initialSummary ?? null);
  const loading = signal(false);
  const loadError = signal('');
  const selected = signal<Opportunity | null>(null);
  const creating = signal(false);
  const createError = signal('');
  // WFD：详情抽屉里推进表单的提交错误。
  const drawerError = signal('');
  const customerLinkError = signal('');
  const view = signal<OpportunityViewMode>('pipeline');
  const pendingMove = signal<PendingMove | null>(null);
  const moveError = signal('');
  const notice = signal('');
  const focusTarget = signal('');
  const dragging = signal('');
  const over = signal('');
  // 把手按下才允许拖动（非响应式标记：只在事件间传递，不触发渲染）。
  const dragArm = { id: '' };

  // 失败文案统一经 failureMessage：接口的常见英文消息转成中文，其余原样（TD-WF-006）。
  const messageOf = failureMessage;
  const applyItems = (next: readonly Opportunity[]): void => {
    items.value = next;
    loadError.value = '';
  };
  let searchTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  const pageSequence = { current: 0 };
  const fail = (error: unknown, fallback: string): void => {
    loadError.value = messageOf(error, fallback);
  };
  const mayManage = (): boolean => ports.permissions.has('opportunity:lifecycle');
  const draggedItem = (): Opportunity | undefined =>
    items.value.find((item) => item.id === dragging.value);

  const runRefresh = async (): Promise<void> => {
    const sequence = ++pageSequence.current;
    loading.value = true;
    try {
      if (ports.loadPage) {
        const page = await ports.loadPage(query.value);
        if (sequence !== pageSequence.current) return;
        applyItems(page.items);
        nextCursor.value = page.nextCursor;
        total.value = page.total;
        serverSummary.value = page.summary;
      } else {
        applyItems(await ports.refresh());
        nextCursor.value = null;
        total.value = items.value.length;
      }
    } catch (error: unknown) {
      if (sequence === pageSequence.current) fail(error, '商机列表加载失败');
    } finally {
      if (sequence === pageSequence.current) loading.value = false;
    }
  };
  const { runTransition, runCustomerLink, runCreate } = createOpportunityMutationActions(
    ports,
    {
      loading,
      drawerError,
      moveError,
      pendingMove,
      focusTarget,
      selected,
      customerLinkError,
      createError,
      creating,
      notice,
      items,
    },
    applyItems,
    runRefresh,
    messageOf,
  );
  const loadMore = (): Promise<void> =>
    loadMoreOpportunities(
      ports,
      { items, query, nextCursor, total, summary: serverSummary, loading, loadError },
      pageSequence,
      fail,
    );

  const endDrag = (): void => {
    dragging.value = '';
    over.value = '';
    dragArm.id = '';
  };
  const confirmMove = async (reason: string): Promise<void> => {
    const move = pendingMove.value;
    if (move) await runTransition(move.opportunity, move.target, reason);
  };
  const requestMove = (opportunity: Opportunity, target: string): void => {
    pendingMove.value = { opportunity, target };
    moveError.value = '';
    notice.value = '';
  };

  const state = (): OpportunityPageState => ({
    quoteLauncher: ports.quoteLauncher,
    items: items.value,
    query: query.value,
    nextCursor: nextCursor.value,
    total: total.value,
    summary: serverSummary.value ?? ports.pipelineSummary(items.value, ports.today),
    loading: loading.value,
    loadError: loadError.value,
    selected: selected.value,
    creating: creating.value,
    createError: createError.value,
    drawerError: drawerError.value,
    customerLinkError: customerLinkError.value,
    canLinkCustomer: ports.linkLegacyCustomer !== undefined,
    notice: notice.value,
    permissions: ports.permissions,
    today: ports.today,
    customers: ports.customers,
    displayMoney: ports.displayMoney,
    view: view.value,
    setView: (next) => {
      view.value = next;
    },
    pendingMove: pendingMove.value,
    moveError: moveError.value,
    focusTarget: focusTarget.value,
    dragging: dragging.value,
    over: over.value,
    armDrag: (id) => {
      dragArm.id = id;
    },
    beginDrag: (opportunity) => {
      if (dragArm.id !== opportunity.id || !mayManage()) return false;
      dragging.value = opportunity.id;
      return true;
    },
    endDrag,
    // 事件处理读实时 signal 而非渲染快照：dragover/drop 不依赖上一帧是否已重绘。
    acceptsDrop: (columnKey) => dropTarget(draggedItem()?.status, columnKey) !== null,
    hoverColumn: (columnKey) => {
      if (over.value !== columnKey) over.value = columnKey;
    },
    leaveColumn: () => {
      over.value = '';
    },
    dropOn: (columnKey) => {
      const dragged = draggedItem();
      const target = dropTarget(dragged?.status, columnKey);
      endDrag();
      if (dragged && target !== null && mayManage()) requestMove(dragged, target);
    },
    requestMove,
    cancelMove: () => {
      pendingMove.value = null;
      moveError.value = '';
    },
    confirmMove,
    restoreFocus: (id) => {
      focusTarget.value = id;
    },
    clearFocusTarget: () => {
      focusTarget.value = '';
    },
    // 开始下一个动作时清掉上一次的成功提示（与 createError / drawerError 同一处）。
    open: (opportunity) => {
      selected.value = opportunity;
      drawerError.value = '';
      notice.value = '';
    },
    openCreate: () => {
      creating.value = true;
      createError.value = '';
      notice.value = '';
    },
    closeCreate: () => {
      creating.value = false;
      createError.value = '';
      notice.value = '';
    },
    runTransition,
    runCustomerLink,
    runCreate,
    runRefresh,
    setQuery: (next) => {
      query.value = next;
      if (ports.loadPage) {
        pageSequence.current += 1;
        globalThis.clearTimeout(searchTimer);
        searchTimer = globalThis.setTimeout(() => void runRefresh(), 250);
      }
    },
    loadMore,
  });

  const Page = () => OpportunityView(state());
  return Page;
}
