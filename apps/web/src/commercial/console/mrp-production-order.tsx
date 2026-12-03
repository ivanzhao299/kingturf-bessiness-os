import { useEffect, useState } from 'preact/hooks';
import { DetailDrawer, FormSection, type FormSectionField } from '@kingturf/ui';
import { failureMessage } from '../../shared/api-error-message';
import type { MrpRow, MrpRoutingChoice } from './mrp-ports';
import type { MrpViewState } from './mrp-console-actions';
import { idOf, textOf } from './mrp-state';

type Props = Readonly<{ state: MrpViewState; origin: MrpRow; close: () => void }>;

export function MrpProductionOrderDrawer({ state, origin, close }: Props) {
  const [routings, setRoutings] = useState<readonly MrpRoutingChoice[]>([]);
  const [error, setError] = useState('');
  const itemVersionId = textOf(origin.item_version_id);
  useEffect(() => {
    let live = true;
    void state.ports.loadProductionRoutings?.().then(
      (choices) => {
        if (live) setRoutings(choices.filter((choice) => choice.itemVersionId === itemVersionId));
      },
      (failure: unknown) => {
        if (live) setError(failureMessage(failure, '工艺路线加载失败'));
      },
    );
    return () => {
      live = false;
    };
  }, [itemVersionId]);
  const fields: readonly FormSectionField[] = [
    { name: 'orderNumber', label: '工单编号', required: true },
    {
      name: 'routingVersionId',
      label: '已发布工艺版本',
      type: 'select',
      required: true,
      options: routings,
      ...(routings.length === 0
        ? { hint: '当前没有可选的匹配工艺，先发布该物料的工艺路线。' }
        : {}),
    },
    {
      name: 'plannedQuantity',
      label: '计划数量',
      type: 'number',
      required: true,
      value: textOf(origin.quantity),
      step: 0.000001,
      min: 0.000001,
    },
    {
      name: 'plannedStartAt',
      label: '计划开始',
      type: 'date',
      required: true,
      value: textOf(origin.start_at).slice(0, 10),
    },
    {
      name: 'plannedDueAt',
      label: '计划完成',
      type: 'date',
      required: true,
      value: textOf(origin.due_at).slice(0, 10),
    },
  ];
  return (
    <DetailDrawer title="按 MRP 建立生产工单" onClose={close}>
      <div class="console-summary" data-testid="kt-mrp-production-source">
        <p>
          <span class="console-label">计划建议</span>
          {idOf(origin)}
          <span class="console-label">物料</span>
          {textOf(origin.sku)}
          <span class="console-label">销售需求行分配</span>
          {textOf(origin.quantity)}
        </p>
      </div>
      <FormSection
        title="新建关联工单"
        description="来源建议固定为当前已释放的生产计划；数量超出建议余量时服务端会拒绝。销售订单行分配由服务端按来源余量写入。"
        fields={fields}
        submitLabel="建立工单"
        error={error}
        onSubmit={async (values) => {
          setError('');
          try {
            await state.ports.submit('/api/v1/production-orders', {
              orderNumber: values.orderNumber?.trim() ?? '',
              itemVersionId,
              routingVersionId: values.routingVersionId ?? '',
              mrpProposalId: idOf(origin),
              plannedQuantity: values.plannedQuantity ?? '',
              plannedStartAt: values.plannedStartAt ?? '',
              plannedDueAt: values.plannedDueAt ?? '',
              sourceReference: values.orderNumber?.trim() ?? '',
            });
          } catch (failure: unknown) {
            setError(failureMessage(failure, '生产工单创建失败'));
            return;
          }
          close();
          await state.runRefresh();
        }}
      />
    </DetailDrawer>
  );
}
