import { signal, type Signal } from '@preact/signals';
import type { OpsForm } from './ops-form';
import { finRecord, finRows, finText, type FinRow } from './fin-kit';
import { newQualityInspection } from './quality-forms';

const idOf = (row: FinRow) => finText(row, 'id', 'lotId');

type SourceState = {
  open: boolean;
  rolls: readonly FinRow[];
  returnCursor: string | null;
  returnQuery: string;
  plans: readonly FinRow[];
  rollCursor: string | null;
  planCursor: string | null;
  rollQuery: string;
  planQuery: string;
  selectedRollId: string;
  selectedPlanId: string;
  loading: boolean;
  error: string;
  purpose: 'INITIAL' | 'REINSPECTION';
};
type SourceKind = 'plans' | 'rolls' | 'reinspection-rolls' | 'returns';
type SourceOptions = {
  query?: string;
  cursor?: string | null;
  append?: boolean;
  itemVersionId?: string;
};
type SourceRequests = Record<SourceKind, number>;

async function loadSourcePage(
  read: ((path: string) => Promise<unknown>) | undefined,
  source: Signal<SourceState>,
  requests: SourceRequests,
  kind: SourceKind,
  options: SourceOptions = {},
) {
  if (!read) return;
  const request = ++requests[kind];
  source.value = { ...source.peek(), loading: true, error: '' };
  const query = options.query?.trim() ?? '';
  const params = new URLSearchParams({ kind, limit: '25' });
  if (query) params.set('query', query);
  if (options.cursor) params.set('cursor', options.cursor);
  if (options.itemVersionId) params.set('itemVersionId', options.itemVersionId);
  try {
    const response = finRecord(await read(`/api/v1/quality-inspection-sources?${params}`));
    if (request !== requests[kind]) return;
    const rows = finRows(response.items);
    applySourcePage(source, kind, rows, response.nextCursor, options, query);
  } catch (error) {
    if (request !== requests[kind]) return;
    source.value = {
      ...source.peek(),
      loading: false,
      error: error instanceof Error ? error.message : '来源加载失败，请重试。',
    };
  }
}

function applySourcePage(
  source: Signal<SourceState>,
  kind: SourceKind,
  rows: readonly FinRow[],
  cursorValue: unknown,
  options: SourceOptions,
  query: string,
) {
  const current = source.peek();
  const cursor = typeof cursorValue === 'string' ? cursorValue : null;
  if (kind === 'plans') {
    source.value = {
      ...current,
      plans: options.append ? [...current.plans, ...rows] : rows,
      planCursor: cursor,
      planQuery: query,
      selectedPlanId: options.append ? current.selectedPlanId : '',
      loading: false,
      error: '',
    };
    return;
  }
  const isReturn = (row: FinRow) => finText(row, 'sourceType') === 'SHIPMENT_RETURN';
  const returns = current.rolls.filter(isReturn);
  const rolls = current.rolls.filter((row) => !isReturn(row));
  const mergedRolls =
    kind === 'returns'
      ? [...rolls, ...(options.append ? returns : []), ...rows]
      : [...(options.append ? returns : []), ...(options.append ? rolls : []), ...rows];
  source.value = {
    ...current,
    rolls: mergedRolls,
    ...(kind === 'returns'
      ? { returnCursor: cursor, returnQuery: query }
      : { rollCursor: cursor, rollQuery: query }),
    selectedRollId: options.append ? current.selectedRollId : '',
    plans: options.append ? current.plans : [],
    planCursor: options.append ? current.planCursor : null,
    selectedPlanId: options.append ? current.selectedPlanId : '',
    loading: false,
    error: '',
  };
}

export function createQualityInspectionPicker(
  read: ((path: string) => Promise<unknown>) | undefined,
) {
  const inspectionSource = signal<SourceState>({
    open: false,
    rolls: [] as readonly FinRow[],
    returnCursor: null as string | null,
    returnQuery: '',
    plans: [] as readonly FinRow[],
    rollCursor: null as string | null,
    planCursor: null as string | null,
    rollQuery: '',
    planQuery: '',
    selectedRollId: '',
    selectedPlanId: '',
    loading: false,
    error: '',
    purpose: 'INITIAL',
  });
  const sourceRequest: SourceRequests = { plans: 0, rolls: 0, 'reinspection-rolls': 0, returns: 0 };
  const loadInspectionSources = (kind: SourceKind, options: SourceOptions = {}) =>
    loadSourcePage(read, inspectionSource, sourceRequest, kind, options);
  const selectInspectionPlan = (selectedPlanId: string) => {
    inspectionSource.value = { ...inspectionSource.peek(), selectedPlanId };
  };
  const openInspectionPicker = async (purpose: 'INITIAL' | 'REINSPECTION' = 'INITIAL') => {
    inspectionSource.value = {
      ...inspectionSource.peek(),
      open: true,
      rolls: [],
      plans: [],
      rollCursor: null,
      returnCursor: null,
      returnQuery: '',
      planCursor: null,
      rollQuery: '',
      planQuery: '',
      selectedRollId: '',
      selectedPlanId: '',
      purpose,
    };
    await Promise.all([
      loadInspectionSources(purpose === 'REINSPECTION' ? 'reinspection-rolls' : 'rolls'),
      ...(purpose === 'INITIAL' ? [loadInspectionSources('returns', { append: true })] : []),
    ]);
  };
  const selectInspectionRoll = async (rollId: string) => {
    const roll = inspectionSource
      .peek()
      .rolls.find((row) => finText(row, 'rollId', 'id') === rollId);
    inspectionSource.value = {
      ...inspectionSource.peek(),
      selectedRollId: rollId,
      plans: [],
      planCursor: null,
      selectedPlanId: '',
    };
    const itemVersionId = roll ? finText(roll, 'itemVersionId', 'item_version_id') : '';
    if (itemVersionId) await loadInspectionSources('plans', { itemVersionId });
  };
  const searchInspectionRolls = (query: string) => {
    inspectionSource.value = { ...inspectionSource.peek(), rollQuery: query };
    void Promise.all([
      loadInspectionSources('rolls', { query }),
      loadInspectionSources('returns', { query, append: true }),
    ]);
  };
  const searchInspectionPlans = (query: string) => {
    const roll = inspectionSource
      .peek()
      .rolls.find((row) => finText(row, 'rollId', 'id') === inspectionSource.peek().selectedRollId);
    const itemVersionId = roll ? finText(roll, 'itemVersionId', 'item_version_id') : '';
    inspectionSource.value = { ...inspectionSource.peek(), planQuery: query };
    if (itemVersionId) void loadInspectionSources('plans', { query, itemVersionId });
  };
  const loadMoreInspectionRolls = () => {
    const { rollCursor, rollQuery, returnCursor, returnQuery } = inspectionSource.peek();
    if (rollCursor)
      void loadInspectionSources('rolls', { query: rollQuery, cursor: rollCursor, append: true });
    if (returnCursor)
      void loadInspectionSources('returns', {
        query: returnQuery,
        cursor: returnCursor,
        append: true,
      });
  };
  const loadMoreInspectionPlans = () => {
    const current = inspectionSource.peek();
    const roll = current.rolls.find(
      (row) => finText(row, 'rollId', 'id') === current.selectedRollId,
    );
    const itemVersionId = roll ? finText(roll, 'itemVersionId', 'item_version_id') : '';
    if (current.planCursor && itemVersionId)
      void loadInspectionSources('plans', {
        query: current.planQuery,
        cursor: current.planCursor,
        append: true,
        itemVersionId,
      });
  };
  const openInspectionForm = (openForm: (form: OpsForm) => void) => {
    const current = inspectionSource.peek();
    const roll = current.rolls.find(
      (row) => finText(row, 'rollId', 'id') === current.selectedRollId,
    );
    const plan = current.plans.find((row) => idOf(row) === current.selectedPlanId);
    if (!roll || !plan) return;
    openForm(
      newQualityInspection(
        [{ value: idOf(plan), label: `${finText(plan, 'code')} · ${finText(plan, 'name')}` }],
        [
          {
            value: finText(roll, 'rollId', 'id'),
            lotId: finText(roll, 'lotId', 'lot_id'),
            sourceType: finText(roll, 'sourceType') || 'PRODUCTION_ROLL',
            label: `${finText(roll, 'rollNumber', 'roll_number')} · ${finText(roll, 'lotNumber', 'lot_number')}`,
          },
        ],
        current.purpose,
      ),
    );
    inspectionSource.value = { ...current, open: false };
  };
  return {
    inspectionSource,
    loadInspectionSources,
    openInspectionPicker,
    selectInspectionRoll,
    selectInspectionPlan,
    searchInspectionRolls,
    searchInspectionPlans,
    loadMoreInspectionRolls,
    loadMoreInspectionPlans,
    openInspectionForm,
  };
}
