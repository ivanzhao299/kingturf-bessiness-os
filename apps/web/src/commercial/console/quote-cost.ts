import { formValue, recordValue } from '../../shared/business-format';
import { formatBusinessDateTime } from '../../shared/business-date';
import type { QuoteDraft } from '../quote-draft';
import type { QuoteRow, QuoteSnapshot } from './quote-ports';
import { scopeOf } from './field-quote-data';

const hasFrozenStandardQuote = (cost: QuoteRow) => {
  const canonical = recordValue(cost.canonicalInput);
  const context = recordValue(canonical.context);
  const standardQuote = recordValue(cost.standardQuote ?? context.standardQuote);
  return standardQuote.basis === 'ORDER_TOTAL' && Array.isArray(standardQuote.lines);
};

const isUnpinnedMatrixCost = (cost: QuoteRow) => {
  const context = recordValue(recordValue(cost.canonicalInput).context);
  return context.sourceType === 'SPECIFICATION_MATRIX' && !hasFrozenStandardQuote(cost);
};

const visibleCosts = (snapshot: QuoteSnapshot, draft: QuoteDraft | null, field: boolean) =>
  snapshot.costs.filter(
    (cost) =>
      typeof cost.id === 'string' &&
      cost.id.trim() !== '' &&
      cost.costBasis !== 'PER_M2' &&
      cost.costBasis !== 'UNKNOWN' &&
      !isUnpinnedMatrixCost(cost) &&
      (scopeOf(cost).basis === 'PROJECT_TOTAL') === field &&
      (!draft || cost.opportunityId === draft.opportunityId),
  );

export function standardQuoteLinesOf(cost: QuoteRow | undefined) {
  const canonical = recordValue(cost?.canonicalInput);
  const context = recordValue(canonical.context);
  const standardQuote = recordValue(cost?.standardQuote ?? context.standardQuote);
  if (standardQuote.basis !== 'ORDER_TOTAL' || !Array.isArray(standardQuote.lines)) return [];
  return standardQuote.lines
    .filter(
      (line): line is Record<string, unknown> =>
        typeof line === 'object' && line !== null && !Array.isArray(line),
    )
    .map((line) => ({
      description: formValue(line.description),
      quantity: formValue(line.quantity),
      unitCode: formValue(line.unitCode),
    }))
    .filter((line) => line.description !== '' && line.quantity !== '' && line.unitCode !== '');
}

function costLabel(cost: QuoteRow, solution: QuoteRow | undefined) {
  const code = formValue(solution?.code).trim();
  const revision = formValue(solution?.revision).trim();
  const currency = formValue(cost.currency).trim();
  const amount = formValue(cost.total).trim();
  const evaluatedAt = formValue(cost.evaluatedAt);
  const time = Number.isFinite(Date.parse(evaluatedAt))
    ? formatBusinessDateTime(new Date(evaluatedAt))
    : '';
  const label = [
    [code && `方案 ${code}`, revision && `第 ${revision} 版`].filter(Boolean).join(' · '),
    [currency, amount].filter(Boolean).join(' '),
    time && `核算于 ${time}`,
  ]
    .filter(Boolean)
    .join('｜');
  return {
    value: formValue(cost.id),
    label,
    complete: Boolean(code && revision && currency && amount && time),
  };
}

export function quoteCostOptions(snapshot: QuoteSnapshot, draft: QuoteDraft | null, field = false) {
  const solutions = new Map(snapshot.solutions.map((row) => [row.id, row]));
  const labels = visibleCosts(snapshot, draft, field).map((cost) =>
    costLabel(cost, solutions.get(cost.technicalSolutionRevisionId)),
  );
  // 不同时间戳可能格式化成同一分钟，按用户看到的文字判重。
  const counts = new Map<string, number>();
  for (const { label } of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return labels.map(({ value, label, complete }) => ({
    value,
    label: complete && counts.get(label) === 1 ? label : [label, value].filter(Boolean).join('｜'),
  }));
}

export function quoteCostSelection(
  snapshot: QuoteSnapshot,
  draft: QuoteDraft | null,
  id: string,
  field = false,
) {
  const cost = visibleCosts(snapshot, draft, field).find((row) => row.id === id);
  if (!cost) throw new Error('成本决策已不可用，请重新选择');
  const solutionId = formValue(cost.technicalSolutionRevisionId);
  const solution = snapshot.solutions.find((row) => row.id === solutionId);
  const ctrVersionId = formValue(solution?.ctrVersionId);
  const ctr = snapshot.ctrs.find((row) => row.id === ctrVersionId && row.status === 'APPROVED');
  if (!solutionId || !solution || !ctrVersionId || !ctr)
    throw new Error('当前报价资料缺少关联方案／已批准需求，请刷新或核对可见范围');
  if (
    !cost.opportunityId ||
    [solution, ctr].some((row) => row.opportunityId && row.opportunityId !== cost.opportunityId)
  )
    throw new Error('成本与方案或需求的商机不一致，请刷新后重新选择');
  if (
    !formValue(cost.currency).trim() ||
    !formValue(cost.total).trim() ||
    !Number.isFinite(Number(cost.total))
  )
    throw new Error('成本币种或金额不可用，请刷新或核对可见范围');
  return { cost, solutionId, ctrVersionId };
}
