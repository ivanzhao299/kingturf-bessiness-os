import { DetailDrawer, FormSection, type FormSectionField } from '@kingturf/ui';
import { useState } from 'preact/hooks';
import { failureMessage } from '../../shared/api-error-message';
import { recordValue, textValue } from '../../shared/business-format';
import type { CostMatrixConsolePorts } from './cost-matrix-ports';

type Values = Readonly<Record<string, string>>;
type CostPayload = Readonly<Record<string, unknown>>;

const select = (name: string, label: string, options: readonly (readonly [string, string])[]) => ({
  name,
  label,
  type: 'select' as const,
  required: true,
  options: [{ value: '', label: '请选择' }, ...options.map(([value, label]) => ({ value, label }))],
});
const number = (name: string, label: string, required = true): FormSectionField => ({
  name,
  label,
  type: 'number',
  min: 0,
  required,
});

const turfFields = [
  number('stitches', '针数'),
  select('stitchUnit', '针数单位', [
    ['PER_M', '针/米'],
    ['PER_10_CM', '针/10 cm'],
  ]),
  number('rows', '针排密度、针距或英寸针距分子'),
  select('rowUnit', '针排或针距单位', [
    ['PER_M', '排/米'],
    ['MM_PITCH', '针距 mm'],
    ['INCH_FRACTION', '英寸分数'],
  ]),
  number('gaugeDenominator', '英寸针距分母（英寸分数时必填）', false),
  number('height', '草高'),
  select('heightUnit', '草高单位', [
    ['MM', '毫米'],
    ['CM', '厘米'],
  ]),
  number('dtex', '草丝线密度（dtex）'),
  number('allowanceMm', '单簇余量（mm）'),
  number('wastePercent', '草丝原损耗（%）'),
  number('shrinkPercent', '草高方向收缩（%）'),
] as const;

const factorDefs = [
  ['PRIMARY_BACKING', '主底布', 'M2'],
  ['SECONDARY_BACKING', '二背', 'M2'],
  ['COATING', '背胶', 'KG'],
  ['PACKAGING', '包装', 'M2'],
  ['LABOR', '人工', 'M2'],
  ['ENERGY', '能耗', 'M2'],
  ['OTHER', '其他费用', 'M2'],
] as const;

const priceSourceFields: readonly FormSectionField[] = [
  { name: 'priceSource', label: '未税取价来源或单号', required: true },
  { name: 'priceDate', label: '取价生效日期', type: 'date', required: true },
  number('yarnPrice', '草丝未税单价（元/kg）'),
  ...factorDefs.flatMap(([key, label, unit]) => [
    number(`${key}Quantity`, `${label}单位耗用（${unit === 'KG' ? 'g/㎡' : '㎡/㎡'}）`, false),
    number(`${key}Price`, `${label}未税单价（元/${unit === 'KG' ? 'kg' : '㎡'}）`, false),
  ]),
];

function pricesFrom(values: Values) {
  const price = (amount: string, unit: string, source = values.priceSource ?? '') => ({
    amount,
    unit,
    source,
    currency: 'CNY',
    taxBasis: 'NET',
    effectiveDate: values.priceDate ?? '',
  });
  const factors = factorDefs.flatMap(([key, , unit]) => {
    const quantity = values[`${key}Quantity`] ?? '';
    const amount = values[`${key}Price`] ?? '';
    if (!quantity && !amount) return [];
    return [
      {
        key,
        quantity,
        unit,
        quantityUnit: unit === 'KG' ? 'G_PER_M2' : unit,
        price: price(amount, unit),
      },
    ];
  });
  return { price, turf: { yarn: price(values.yarnPrice ?? '', 'KG'), factors } };
}

function TurfTrial({ ports }: { ports: CostMatrixConsolePorts }) {
  const [result, setResult] = useState<CostPayload | null>(null);
  const [error, setError] = useState('');
  return (
    <>
      <FormSection
        title="草丝耗用与每平方米成本"
        description="各项取值按样单或已确认工艺录入。余量和收缩均须明确填写。"
        fields={[...turfFields, ...priceSourceFields]}
        submitLabel="试算每平方米成本"
        error={error}
        onSubmit={async (values) => {
          setError('');
          setResult(null);
          try {
            const turf = Object.fromEntries(
              turfFields.map((field) => [field.name, values[field.name] ?? '']),
            );
            const calculated = await ports.submit('/api/v1/turf-cost-preview', {
              turf,
              prices: pricesFrom(values).turf,
            });
            if (!calculated?.costPerM2) throw new Error('试算结果不可见，请核对成本读权限');
            setResult(calculated);
          } catch (cause) {
            setError(failureMessage(cause, '草坪成本试算失败'));
          }
        }}
      />
      {result ? (
        <div class="console-summary" data-testid="kt-turf-preview-result">
          <p>
            簇密度 {String(result.tuftsPerM2)} 簇/㎡ · 单簇 {String(result.tuftLengthMm)} mm
          </p>
          <p>
            理论 {String(result.theoreticalGPerM2)} · 原损耗 {String(result.wasteGPerM2)} · 收缩增量{' '}
            {String(result.shrinkGPerM2)} g/㎡
          </p>
          <p>总耗丝 {String(result.yarnKgPerM2)} kg/㎡</p>
          <strong>未税成本 {String(result.costPerM2)} 元/㎡</strong>
        </div>
      ) : null}
    </>
  );
}

type Accessory = Readonly<{ key: string; description: string; unitCode: string; quantity: string }>;
const accessoryRows = (scope: CostPayload): Accessory[] =>
  (Array.isArray(scope.lines) ? scope.lines : []).map(recordValue).flatMap((row) =>
    typeof row.key === 'string' &&
    typeof row.description === 'string' &&
    typeof row.unitCode === 'string' &&
    typeof row.quantity === 'string'
      ? [
          {
            key: row.key,
            description: row.description,
            unitCode: row.unitCode,
            quantity: row.quantity,
          },
        ]
      : [],
  );

function fieldPrices(values: Values, accessories: readonly Accessory[]) {
  const { price, turf } = pricesFrom(values);
  const items = Object.fromEntries(
    accessories.map((line) => [
      line.key,
      price(
        values[`price-${line.key}`] ?? '',
        line.unitCode === 'KG' ? (values[`unit-${line.key}`] ?? '') : line.unitCode,
        values[`source-${line.key}`]?.trim() ? values[`source-${line.key}`] : values.priceSource,
      ),
    ]),
  );
  return { turf, items };
}

function PriceProject({
  ports,
  selection,
  scope,
}: {
  ports: CostMatrixConsolePorts;
  selection: Values;
  scope: CostPayload;
}) {
  const [error, setError] = useState('');
  const [result, setResult] = useState<CostPayload | null>(null);
  const lines = accessoryRows(scope);
  const accessories = lines.filter((line) => line.key !== 'TURF');
  const priceFields = accessories.flatMap((line) => [
    number(`price-${line.key}`, `${line.description} 未税单价`),
    ...(line.unitCode === 'KG'
      ? [
          select(`unit-${line.key}`, `${line.description} 来源计价单位`, [
            ['KG', '元/kg'],
            ['TON', '元/吨'],
          ]),
        ]
      : []),
    { name: `source-${line.key}`, label: `${line.description} 取价来源（可沿用上方）` },
  ]);
  return (
    <>
      <div class="console-summary" data-testid="kt-field-scope">
        <p>
          净面积 {String(scope.netArea)}㎡ · 草坪计价面积 {String(scope.turfArea)}㎡
        </p>
        <ul>
          {lines.map((line) => (
            <li key={line.key}>
              {line.description} · {line.quantity} {line.unitCode}
            </li>
          ))}
        </ul>
      </div>
      {result ? (
        <>
          <p data-testid="kt-field-cost-result">项目未税成本 CNY {String(result.total)}</p>
          <button
            type="button"
            class="secondary"
            onClick={() => {
              void Promise.resolve(ports.navigateToQuotes(String(result.id), true)).catch(
                (cause: unknown) => {
                  setError(failureMessage(cause, '报价资料刷新失败'));
                },
              );
            }}
          >
            前往场地报价
          </button>
          {error ? <p role="alert">{error}</p> : null}
        </>
      ) : (
        <FormSection
          title="录入项目成本单价"
          fields={[...priceSourceFields, ...priceFields]}
          error={error}
          submitLabel="生成项目整单成本"
          onSubmit={async (values) => {
            setError('');
            try {
              const decision = await ports.submit('/api/v1/field-cost-decisions', {
                ...selection,
                projectPrices: fieldPrices(values, accessories),
              });
              if (typeof decision?.id !== 'string')
                throw new Error('成本决策不可见，请刷新成本台账');
              setResult(decision);
            } catch (cause) {
              setError(failureMessage(cause, '项目整单核算失败'));
            }
          }}
        />
      )}
    </>
  );
}

function ProjectCost({ ports }: { ports: CostMatrixConsolePorts }) {
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{ selection: Values; scope: CostPayload } | null>(null);
  const options = ports.fieldCostSources?.();
  const solutions = options?.solutions.filter(
    (row) => row.status === 'FINAL' && recordValue(row.specification).fieldProject,
  );
  const models = options?.models.filter(
    (row) => row.status === 'PUBLISHED' && row.currency === 'CNY',
  );
  if (!solutions?.length || !models?.length)
    return <p class="console-hint">需要可见的已定稿场地方案及已发布的 CNY 成本模型。</p>;
  return preview ? (
    <PriceProject ports={ports} {...preview} />
  ) : (
    <FormSection
      title="选择成本依据"
      fields={[
        select(
          'technicalSolutionRevisionId',
          '已定稿场地方案',
          solutions.map((row) => [
            String(row.id),
            `${textValue(row.code, '方案')} · 第 ${textValue(row.revision, '—')} 版`,
          ]),
        ),
        select(
          'modelVersionId',
          '已发布 CNY 成本模型',
          models.map((row) => [
            String(row.id),
            `${textValue(row.code, '模型')} · 第 ${textValue(row.version, '—')} 版`,
          ]),
        ),
      ]}
      submitLabel="核对场地用量"
      error={error}
      onSubmit={async (selection) => {
        setError('');
        try {
          const solution = solutions.find(
            (row) => row.id === selection.technicalSolutionRevisionId,
          );
          const scope = await ports.submit('/api/v1/field-project-previews', {
            fieldProject: recordValue(solution?.specification).fieldProject,
          });
          if (scope?.basis !== 'PROJECT_TOTAL' || !accessoryRows(scope).length)
            throw new Error('场地用量不可见');
          setPreview({ selection, scope });
        } catch (cause) {
          setError(failureMessage(cause, '核对场地用量失败'));
        }
      }}
    />
  );
}

export function TurfFieldCostTools({ ports }: { ports: CostMatrixConsolePorts }) {
  const [mode, setMode] = useState<'turf' | 'field' | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  if (!ports.permissions.has('cost:evaluate') || !ports.permissions.has('cost:read')) return null;
  const openProject = async () => {
    setLoading(true);
    setError('');
    try {
      await ports.refreshFieldCostSources?.();
      setMode('field');
    } catch (cause) {
      setError(failureMessage(cause, '无法刷新场地成本依据'));
    } finally {
      setLoading(false);
    }
  };
  return (
    <>
      <div class="console-actions">
        <button
          type="button"
          class="secondary"
          onClick={() => {
            setMode('turf');
          }}
        >
          草坪成本试算
        </button>
        {ports.fieldQuotePilot && ports.refreshFieldCostSources ? (
          <button
            type="button"
            class="secondary"
            disabled={loading}
            onClick={() => {
              void openProject();
            }}
          >
            项目整单成本
          </button>
        ) : null}
        {error ? <p role="alert">{error}</p> : null}
      </div>
      {mode ? (
        <DetailDrawer
          title={mode === 'turf' ? '草坪成本试算' : '项目整单成本'}
          onClose={() => {
            setMode(null);
          }}
        >
          {mode === 'turf' ? <TurfTrial ports={ports} /> : <ProjectCost ports={ports} />}
        </DetailDrawer>
      ) : null}
    </>
  );
}
