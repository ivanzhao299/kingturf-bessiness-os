import { signal, type Signal } from '@preact/signals';
import type { QuoteConsolePorts, QuoteRow, QuoteSnapshot } from './quote-ports';
import { normalizePricingDecimal, multiplyPricingDecimals, quoteEconomics } from '../decimal';
import type { QuoteDraft } from '../quote-draft';
import { quoteCostSelection, standardQuoteLinesOf } from './quote-cost';
import { fieldEconomics } from './quote-economics';
import { fieldQuoteRows } from './field-quote-data';
import { failureMessage } from '../../shared/api-error-message';
import { syncSelected } from './selected-sync';
import { useQuoteConsoleLifecycle } from './quote-console-lifecycle';
import { createQuoteApprovalActions } from './quote-console-approval-actions';
import type { QuoteFormKind, QuoteStatusFilter } from './quote-console-types';
import { quoteRecordOf as recordOf } from './quote-console-value';
import { QuoteView } from './quote-console-view';
import './quote-approval-queue.css';

// U3-COM-3（ADR-0014 分域重写）：报价控制台——原 vanilla quote workbench 能力面
// 等价迁移（新建含政策预校验、修订、批准、签发、打印；列表/筛选/客户端分页）。
// COM-UX：毛利列附毛利率仪表条，详情抽屉以水平版本时间线承载版本历史（节点可切换版本）。
export type QuotePageState = Readonly<{
  snapshot: QuoteSnapshot;
  draft: QuoteDraft | null;
  draftSequence: number;
  shownCount: number;
  statusFilter: QuoteStatusFilter;
  search: string;
  loadError: string;
  submitError: string;
  // TD-WF-014①：最近一次写操作的成功提示。
  notice: string;
  loading: boolean;
  selected: QuoteRow | null;
  activeForm: QuoteFormKind | null;
  permissions: ReadonlySet<string>;
  ports: QuoteConsolePorts;
  approvalTasks: readonly QuoteRow[];
  approvalTaskTotal: number;
  approvalTaskNextCursor: string | null;
  approvalTaskQuery: string;
  approvalTaskError: string;
  approvalTaskLoading: boolean;
  open: (quote: QuoteRow | null) => void;
  openForm: (kind: QuoteFormKind) => void;
  closeCreate: () => void;
  clearSubmitError: () => void;
  setStatusFilter: (next: QuoteStatusFilter) => void;
  setSearch: (next: string) => void;
  showMore: () => void;
  runRefresh: () => Promise<void>;
  runCreate: (values: Readonly<Record<string, string>>) => Promise<void>;
  runRevise: (quote: QuoteRow, values: Readonly<Record<string, string>>) => Promise<void>;
  runCommand: (
    quote: QuoteRow,
    kind: 'approve' | 'issue',
    values: Readonly<Record<string, string>>,
  ) => Promise<void>;
  setApprovalTaskQuery: (query: string) => void;
  loadApprovalTasks: (more?: boolean, focusId?: string) => Promise<void>;
  openApprovalTask: (task: QuoteRow) => void;
}>;

// vanilla quote-create/quote-cards 同源的行输入与经济量推导。
const LINE_INPUTS: readonly (readonly [string, string, string, string])[] = [
  ['人造草坪系统', 'turfQuantity', 'M2', 'turfPrice'],
  ['铺装施工服务', 'installationQuantity', 'M2', 'installationPrice'],
  ['项目技术服务', 'serviceQuantity', 'EA', 'servicePrice'],
];

const quoteLinesFrom = (
  values: Readonly<Record<string, string>>,
  quick: boolean,
  pinnedLines: ReturnType<typeof standardQuoteLinesOf> = [],
) =>
  pinnedLines.length
    ? pinnedLines.map(({ description, quantity, unitCode }) => {
        const keys = LINE_INPUTS.find((item) => item[0] === description);
        const priceKey = keys?.[3];
        const quantityKey = keys?.[1];
        if (!priceKey || !quantityKey) throw new Error('成本范围包含未知的报价行，请重新核算');
        if (
          normalizePricingDecimal(values[quantityKey] ?? '') !== normalizePricingDecimal(quantity)
        )
          throw new Error('报价数量须与所选整单成本范围一致，请重新选择成本或重新核算');
        const unitPrice = normalizePricingDecimal(values[priceKey] ?? '');
        if (!values[priceKey] || unitPrice.startsWith('-'))
          throw new Error(`请填写${description}的非负销售单价`);
        return {
          description,
          quantity: normalizePricingDecimal(quantity),
          unitCode,
          unitPrice,
          total: multiplyPricingDecimals(quantity, unitPrice),
        };
      })
    : LINE_INPUTS.flatMap(([description, quantityKey, unitCode, priceKey], index) => {
        const rawQuantity = values[quantityKey] ?? '';
        const rawPrice = values[priceKey] ?? '';
        if (quick && index !== 0 && !rawQuantity && !rawPrice) return [];
        const quantity = normalizePricingDecimal(rawQuantity);
        const unitPrice = normalizePricingDecimal(rawPrice);
        if (
          quick &&
          (!rawQuantity ||
            !rawPrice ||
            quantity === '0' ||
            quantity.startsWith('-') ||
            unitPrice.startsWith('-'))
        )
          throw new Error(`请填写${description}的正数数量和非负单价`);
        return [
          {
            description,
            quantity,
            unitCode,
            unitPrice,
            total: multiplyPricingDecimals(quantity, unitPrice),
          },
        ];
      });

const revisableLines = (ports: QuoteConsolePorts, quote: QuoteRow) =>
  (Array.isArray(quote.lines) ? quote.lines : []).map((line) => {
    const item = recordOf(line);
    const quantity = normalizePricingDecimal(ports.textValue(item.quantity, '0'));
    const unitPrice = normalizePricingDecimal(ports.textValue(item.unit_price, '0'));
    return {
      description: ports.textValue(item.description, '报价行'),
      quantity,
      unitCode: ports.textValue(item.unit_code, ''),
      unitPrice,
      total: multiplyPricingDecimals(quantity, unitPrice),
    };
  });

// G5 拆分：动作工厂独立于状态工厂（每函数 ≤200 行）。
type QuoteSignalBundle = Readonly<{
  snapshot: Signal<QuoteSnapshot>;
  draft: Signal<QuoteDraft | null>;
  loadError: Signal<string>;
  submitError: Signal<string>;
  // TD-WF-014①：最近一次写操作的成功提示。
  notice: Signal<string>;
  loading: Signal<boolean>;
  selected: Signal<QuoteRow | null>;
  activeForm: Signal<QuoteFormKind | null>;
}>;

type QuoteActions = Readonly<{
  runRefresh: () => Promise<void>;
  runCreate: (values: Readonly<Record<string, string>>) => Promise<void>;
  runRevise: (quote: QuoteRow, values: Readonly<Record<string, string>>) => Promise<void>;
  runCommand: (
    quote: QuoteRow,
    kind: 'approve' | 'issue',
    values: Readonly<Record<string, string>>,
  ) => Promise<void>;
}>;

// TD-WF-008：列表换新的之后，抽屉里开着的那条也换成刷新后的行（已不在列表里则关闭抽屉）——此前批准、
// 签发后抽屉顶部还是旧状态，「批准报价」按钮也还在。
const applySnapshot = (
  ports: QuoteConsolePorts,
  bundle: QuoteSignalBundle,
  next: QuoteSnapshot,
): void => {
  bundle.snapshot.value = next;
  bundle.loadError.value = '';
  syncSelected({
    selected: bundle.selected,
    rows: next.quotes,
    idOf: (row) => ports.textValue(row.id ?? row.quoteId, ''),
  });
};
const closeForm = (bundle: QuoteSignalBundle): void => {
  bundle.draft.value = null;
  bundle.activeForm.value = null;
  bundle.submitError.value = '';
};
const fail = (error: unknown, bundle: QuoteSignalBundle, fallback: string): void => {
  const message = failureMessage(error, fallback);
  if (bundle.activeForm.value === null) bundle.loadError.value = message;
  else bundle.submitError.value = message;
};

const runQuoteCommand = async (
  ports: QuoteConsolePorts,
  bundle: QuoteSignalBundle,
  quote: QuoteRow,
  kind: 'approve' | 'issue',
  values: Readonly<Record<string, string>>,
): Promise<void> => {
  if (bundle.loading.value) return;
  bundle.loading.value = true;
  bundle.submitError.value = '';
  try {
    await ports.command(
      ports.textValue(quote.id, ''),
      kind,
      kind === 'approve' ? { decision: 'APPROVED', reason: values.reason ?? '' } : undefined,
    );
    applySnapshot(ports, bundle, await ports.refresh());
    closeForm(bundle);
    bundle.notice.value = `${kind === 'approve' ? '已批准' : '已签发'}报价 ${ports.textValue(quote.quoteNumber, '')}`;
  } catch (error: unknown) {
    bundle.submitError.value = failureMessage(
      error,
      kind === 'approve' ? '报价批准失败' : '报价签发失败',
    );
  } finally {
    bundle.loading.value = false;
  }
};

const quoteActions = (ports: QuoteConsolePorts, bundle: QuoteSignalBundle): QuoteActions => {
  const runRefresh = async (): Promise<void> => {
    bundle.loading.value = true;
    bundle.submitError.value = '';
    try {
      applySnapshot(ports, bundle, await ports.refresh());
    } catch (error: unknown) {
      fail(error, bundle, '报价加载失败');
    } finally {
      bundle.loading.value = false;
    }
  };

  const runCreate = async (values: Readonly<Record<string, string>>): Promise<void> => {
    bundle.loading.value = true;
    bundle.submitError.value = '';
    try {
      const snapshot = ports.currentSnapshot?.() ?? bundle.snapshot.value;
      bundle.snapshot.value = snapshot;
      const draft = bundle.draft.value;
      const selected = snapshot.costs.find((item) => item.id === values.costDecisionId);
      const opportunityId = ports.textValue(selected?.opportunityId, '');
      if (!selected || (draft && draft.opportunityId !== opportunityId))
        throw new Error('成本决策已不可用，请重新选择');
      const preparationCtrs = ports.loadQuotePreparationCtrs
        ? await ports.loadQuotePreparationCtrs(opportunityId)
        : snapshot.ctrs;
      const isField = values.fieldProject === 'true';
      const { cost, solutionId, ctrVersionId } = quoteCostSelection(
        { ...snapshot, ctrs: preparationCtrs },
        draft,
        values.costDecisionId ?? '',
        isField,
      );
      const pinnedStandardLines = standardQuoteLinesOf(cost);
      if (
        pinnedStandardLines.length > 0 &&
        !pinnedStandardLines.some((line) => line.description === '人造草坪系统')
      )
        throw new Error('整单成本决策缺少冻结的草坪计价范围，请重新核算');
      if (draft && !snapshot.policies.some((policy) => policy.id === values.policyVersionId))
        throw new Error('销售政策已不可用，请重新选择');
      const field = isField
        ? await fieldEconomics(
            ports,
            fieldQuoteRows(cost).map((row) => ({
              ...row,
              unitPrice: values[`price-${row.key}`] ?? '',
            })),
            values.discountPercent?.trim() ?? '',
            ports.textValue(cost.total, ''),
          )
        : undefined;
      const lines = field?.lines ?? quoteLinesFrom(values, draft !== null, pinnedStandardLines);
      const economics =
        field ??
        quoteEconomics(lines, values.discountPercent ?? '', ports.textValue(cost.total, '0'));
      const policyEvaluation = recordOf(
        await ports.submit('/api/v1/quotes/policy-evaluation', {
          policyVersionId: values.policyVersionId ?? '',
          costDecisionId: values.costDecisionId ?? '',
          discount: economics.discount,
          lines: lines.map(({ description, quantity, unitCode, unitPrice }) => ({
            description,
            quantity,
            unitCode,
            unitPrice,
          })),
        }),
      );
      if (policyEvaluation.passed !== true || typeof policyEvaluation.id !== 'string') {
        const rawReasons = Array.isArray(policyEvaluation.reasons) ? policyEvaluation.reasons : [];
        const reasons = (rawReasons as unknown[])
          .map((item) => ports.textValue(item, ''))
          .filter(Boolean);
        throw new Error(`销售政策未通过${reasons.length > 0 ? `：${reasons.join('；')}` : ''}`);
      }
      await ports.submit('/api/v1/quotes', {
        ...(isField ? { fieldProject: true } : {}),
        quoteNumber: values.quoteNumber ?? '',
        opportunityId,
        ctrVersionId,
        technicalSolutionRevisionId: solutionId,
        costDecisionId: values.costDecisionId ?? '',
        policyVersionId: values.policyVersionId ?? '',
        policyEvaluationId: policyEvaluation.id,
        currency: ports.textValue(cost.currency, 'CNY'),
        subtotal: economics.subtotal,
        discount: economics.discount,
        total: economics.total,
        costTotal: field?.costTotal ?? ports.textValue(cost.total, '0'),
        margin: economics.margin,
        marginBasisPoints: economics.marginBasisPoints,
        validUntil: new Date(`${values.validUntil ?? ''}T23:59:59.000Z`).toISOString(),
        lines,
      });
      ports.clearPreferredCostDecisionId();
      closeForm(bundle);
      bundle.notice.value = `已创建报价 ${values.quoteNumber ?? ''}`;
      try {
        applySnapshot(ports, bundle, await ports.refresh());
      } catch {
        bundle.loadError.value = '报价已创建，列表刷新失败。请点击刷新查看，无需重复提交。';
      }
    } catch (error: unknown) {
      fail(error, bundle, '报价创建失败');
    } finally {
      bundle.loading.value = false;
    }
  };

  const runRevise = async (
    quote: QuoteRow,
    values: Readonly<Record<string, string>>,
  ): Promise<void> => {
    bundle.loading.value = true;
    bundle.submitError.value = '';
    try {
      const lines = revisableLines(ports, quote);
      if (quote.costBasis === 'PER_M2' || quote.costBasis === 'UNKNOWN')
        throw new Error('旧每平方米成本不能修订报价，请重新核算整单成本');
      const isField = quote.fieldProject === true;
      const costTotal = ports.textValue(quote.costTotal, '0');
      const economics = isField
        ? await fieldEconomics(ports, lines, values.discountPercent?.trim() ?? '', costTotal, true)
        : quoteEconomics(lines, values.discountPercent ?? '', costTotal);
      const policyEvaluation = recordOf(
        await ports.submit('/api/v1/quotes/policy-evaluation', {
          policyVersionId: ports.textValue(quote.policyVersionId, ''),
          costDecisionId: ports.textValue(quote.costDecisionId, ''),
          discount: economics.discount,
          lines: lines.map(({ description, quantity, unitCode, unitPrice }) => ({
            description,
            quantity,
            unitCode,
            unitPrice,
          })),
        }),
      );
      if (policyEvaluation.passed !== true || typeof policyEvaluation.id !== 'string')
        throw new Error('修订后的报价未通过销售政策');
      await ports.submit(
        `/api/v1/quotes/${ports.textValue(quote.quoteId, '')}`,
        {
          ...(isField ? { fieldProject: true } : {}),
          quoteNumber: ports.textValue(quote.quoteNumber, ''),
          opportunityId: ports.textValue(quote.opportunityId, ''),
          ctrVersionId: ports.textValue(quote.ctrVersionId, ''),
          technicalSolutionRevisionId: ports.textValue(quote.technicalSolutionRevisionId, ''),
          costDecisionId: ports.textValue(quote.costDecisionId, ''),
          policyVersionId: ports.textValue(quote.policyVersionId, ''),
          policyEvaluationId: policyEvaluation.id,
          currency: ports.textValue(quote.currency, 'CNY'),
          subtotal: economics.subtotal,
          discount: economics.discount,
          total: economics.total,
          costTotal: ports.textValue(quote.costTotal, '0'),
          margin: economics.margin,
          marginBasisPoints: economics.marginBasisPoints,
          validUntil: new Date(`${values.validUntil ?? ''}T23:59:59.000Z`).toISOString(),
          lines,
        },
        'PUT',
      );
      applySnapshot(ports, bundle, await ports.refresh());
      closeForm(bundle);
      bundle.notice.value = `已创建报价修订 ${ports.textValue(quote.quoteNumber, '')}`;
    } catch (error: unknown) {
      fail(error, bundle, '报价修订保存失败');
    } finally {
      bundle.loading.value = false;
    }
  };

  const runCommand = (
    quote: QuoteRow,
    kind: 'approve' | 'issue',
    values: Readonly<Record<string, string>>,
  ): Promise<void> => runQuoteCommand(ports, bundle, quote, kind, values);

  return { runRefresh, runCreate, runRevise, runCommand };
};

export function QuoteConsolePage(ports: QuoteConsolePorts) {
  const bundle: QuoteSignalBundle = {
    snapshot: signal<QuoteSnapshot>(ports.initialSnapshot),
    draft: signal<QuoteDraft | null>(null),
    loadError: signal(''),
    submitError: signal(''),
    notice: signal(''),
    loading: signal(false),
    selected: signal<QuoteRow | null>(null),
    activeForm: signal<QuoteFormKind | null>(null),
  };
  const shownCount = signal(20);
  const statusFilter = signal<QuoteStatusFilter>('ALL');
  const search = signal('');
  const approvalTasks = signal<readonly QuoteRow[]>([]);
  const approvalTaskTotal = signal(0);
  const approvalTaskNextCursor = signal<string | null>(null);
  const approvalTaskQuery = signal('');
  const approvalTaskError = signal('');
  const approvalTaskLoading = signal(false);
  const actions = quoteActions(ports, bundle);

  const { openApprovalTask, loadApprovalTasks } = createQuoteApprovalActions(ports, {
    selected: bundle.selected,
    activeForm: bundle.activeForm,
    submitError: bundle.submitError,
    notice: bundle.notice,
    tasks: approvalTasks,
    total: approvalTaskTotal,
    nextCursor: approvalTaskNextCursor,
    query: approvalTaskQuery,
    error: approvalTaskError,
    loading: approvalTaskLoading,
  });

  let draftSequence = 0;
  ports.onDraft?.((draft) => {
    if (!ports.permissions.has('quote:create') || bundle.loading.value) return;
    bundle.selected.value = null;
    bundle.snapshot.value = ports.currentSnapshot?.() ?? bundle.snapshot.value;
    draftSequence += 1;
    bundle.draft.value = draft;
    bundle.submitError.value = '';
    bundle.notice.value = '';
    bundle.activeForm.value = 'create';
  });

  const state = (): QuotePageState => ({
    snapshot: bundle.snapshot.value,
    draft: bundle.draft.value,
    draftSequence,
    shownCount: shownCount.value,
    statusFilter: statusFilter.value,
    search: search.value,
    loadError: bundle.loadError.value,
    submitError: bundle.submitError.value,
    notice: bundle.notice.value,
    loading: bundle.loading.value,
    selected: bundle.selected.value,
    activeForm: bundle.activeForm.value,
    permissions: ports.permissions,
    ports,
    approvalTasks: approvalTasks.value,
    approvalTaskTotal: approvalTaskTotal.value,
    approvalTaskNextCursor: approvalTaskNextCursor.value,
    approvalTaskQuery: approvalTaskQuery.value,
    approvalTaskError: approvalTaskError.value,
    approvalTaskLoading: approvalTaskLoading.value,
    // 开始下一个动作时清掉上一次的成功提示（与 submitError 同一处）。
    open: (quote) => {
      bundle.selected.value = quote;
      closeForm(bundle);
      bundle.notice.value = '';
    },
    openForm: (kind) => {
      if (kind === 'create') {
        bundle.draft.value = null;
        bundle.snapshot.value = ports.currentSnapshot?.() ?? bundle.snapshot.value;
      }
      bundle.activeForm.value = kind;
      bundle.submitError.value = '';
      bundle.notice.value = '';
    },
    clearSubmitError: () => {
      bundle.submitError.value = '';
    },
    closeCreate: () => {
      closeForm(bundle);
      bundle.notice.value = '';
    },
    setStatusFilter: (next) => {
      statusFilter.value = next;
    },
    setSearch: (next) => {
      search.value = next;
    },
    showMore: () => {
      shownCount.value = shownCount.value + 20;
    },
    ...actions,
    runRefresh: async () => {
      await actions.runRefresh();
      await loadApprovalTasks();
    },
    runCommand: async (quote, kind, values) => {
      await actions.runCommand(quote, kind, values);
      if (kind === 'approve') await loadApprovalTasks();
    },
    setApprovalTaskQuery: (query) => {
      approvalTaskQuery.value = query;
    },
    loadApprovalTasks,
    openApprovalTask: (task) => {
      void openApprovalTask(task);
    },
  });

  const Page = () => {
    useQuoteConsoleLifecycle(
      ports.permissions.has('quote:approve'),
      loadApprovalTasks,
      actions.runRefresh,
    );
    return QuoteView(state());
  };
  return Page;
}
