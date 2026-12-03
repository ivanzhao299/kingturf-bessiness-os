// FIN-1：过账应收抽屉。发票是默认单据类型；贷项通知作为独立类型走同一受控销售订单关联路径。
// 失败原因显示在表单自己的提示区（FormSection 的 error）。
import { DetailDrawer, FormSection } from '@kingturf/ui';
import type { ArViewState } from './ar-state';

export const ArCreateDrawer = ({ state }: Readonly<{ state: ArViewState }>) => (
  <DetailDrawer title="过账应收单据" onClose={state.closeForm}>
    <FormSection
      title="过账应收单据"
      description="应收单据固定关联已释放订单；贷项通知用于抵减应收，不会创建收款核销。"
      fields={[
        {
          name: 'salesOrderId',
          label: '销售订单',
          type: 'select',
          required: true,
          options: state.ports.salesOrderChoices,
        },
        {
          name: 'documentType',
          label: '单据类型',
          type: 'select',
          required: true,
          options: [
            { value: 'INVOICE', label: '发票' },
            { value: 'CREDIT_NOTE', label: '贷项通知' },
          ],
        },
        { name: 'documentNumber', label: '应收单据编号', required: true },
        { name: 'amount', label: '单据金额', type: 'number', required: true },
        { name: 'dueAt', label: '到期日', type: 'date', required: true },
      ]}
      submitLabel="确认过账"
      error={state.submitError}
      onSubmit={(values) => state.runCreate(values)}
    />
  </DetailDrawer>
);
