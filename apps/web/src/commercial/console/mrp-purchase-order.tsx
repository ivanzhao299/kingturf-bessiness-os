import { useEffect, useState } from 'preact/hooks';
import { DetailDrawer } from '@kingturf/ui';
import { failureMessage } from '../../shared/api-error-message';
import { PurchaseOrderCreateDrawer, purchaseOrderPayload } from './po-create';
import type { PurchaseProposalSource } from './po-ports';
import type { MrpChoice, MrpRow } from './mrp-ports';
import type { MrpViewState } from './mrp-console-actions';
import { idOf } from './mrp-state';

type Props = Readonly<{ state: MrpViewState; origin: MrpRow; close: () => void }>;

// TD-MFG-013：来源取自已授权读取的建议行，固定在闭包中；不从表单或 URL 重新取引用。
export function MrpPurchaseOrderDrawer({ state, origin, close }: Props) {
  const proposalId = idOf(origin);
  const [suppliers, setSuppliers] = useState<readonly MrpChoice[]>([]);
  const [error, setError] = useState('');
  const [source, setSource] = useState<PurchaseProposalSource | null>();
  const [sourceError, setSourceError] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let live = true;
    void state.ports.loadPurchaseSuppliers?.().then(
      (choices) => {
        if (live) setSuppliers(choices);
      },
      (failure: unknown) => {
        if (live) setError(failureMessage(failure, '供应商候选加载失败，可填写供应商编号'));
      },
    );
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    let live = true;
    setSource(undefined);
    setSourceError('');
    void state.ports.loadPurchaseProposalSource(proposalId).then(
      (result) => {
        if (live) setSource(result);
      },
      (failure: unknown) => {
        if (live) setSourceError(failureMessage(failure, '暂时无法查询采购建议的可转数量'));
      },
    );
    return () => {
      live = false;
    };
  }, [proposalId, attempt]);
  if (!source)
    return (
      <DetailDrawer title="创建采购订单" onClose={close}>
        {sourceError ? <p role="alert">{sourceError}</p> : null}
        {source === null ? <p role="status">该建议目前没有可转数量。</p> : null}
        {source === undefined && !sourceError ? <p role="status">正在查询建议可转数量…</p> : null}
        {sourceError || source === null ? (
          <button
            type="button"
            class="secondary"
            onClick={() => {
              retry((current) => current + 1);
            }}
          >
            重新查询
          </button>
        ) : null}
      </DetailDrawer>
    );
  return (
    <PurchaseOrderCreateDrawer
      ports={{ supplierChoices: suppliers, itemVersionChoices: state.ports.itemVersionChoices }}
      origin={source}
      error={error}
      close={close}
      submit={async (values) => {
        setError('');
        try {
          await state.ports.submit(
            '/api/v1/purchase-orders',
            purchaseOrderPayload({ ...values, mrpProposalId: proposalId }),
          );
        } catch (failure: unknown) {
          setError(failureMessage(failure, '创建采购订单失败'));
          return;
        }
        close();
        await state.runRefresh();
      }}
    />
  );
}
